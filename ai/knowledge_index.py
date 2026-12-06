"""Dual-Qdrant KnowledgeIndex (artifacts/knowledge-index) + FlashRank ONNX reranker."""

from __future__ import annotations

import hashlib
import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from threading import Lock
from typing import Any, Literal, Protocol

import onnxruntime as ort
from flashrank import Ranker, RerankRequest
from flashrank.Config import model_file_map
from qdrant_client import QdrantClient, models

from ai.chunker import KnowledgeChunk

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_FLASHRANK_CACHE = ROOT / "artifacts" / "text-models" / "flashrank"
DEFAULT_FLASHRANK_MODEL = "ms-marco-MiniLM-L-12-v2"
RetrievalMode = Literal[
    "bm25_only",
    "dense_only",
    "hybrid_rrf",
    "hybrid_flashrank",
    "full_versioned_verified",
]


@dataclass(frozen=True, slots=True)
class ScoredChunk:
    """Retrieved knowledge chunk with retrieval and rerank scores."""

    chunk: KnowledgeChunk
    score: float
    rrf_score: float = 0.0
    rerank_score: float | None = None
    retrieval_stage: str = "full_versioned_verified"


class EmbeddingAdapter(Protocol):
    """Minimal embedding contract satisfied by StoreEngine and test doubles."""

    def embed_documents(
        self, texts: Sequence[str], *, batch_size: int = 16
    ) -> tuple[list[list[float]], list[models.SparseVector]]: ...

    def embed_query(self, query: str) -> tuple[list[float], models.SparseVector]: ...


class RerankAdapter(Protocol):
    """Cross-encoder reranking contract satisfied by FlashRankReranker and test doubles."""

    def rerank(self, query: str, chunks: list[ScoredChunk]) -> list[ScoredChunk]: ...


class FlashRankReranker:
    """Lazy-loaded offline FlashRank ONNX pointwise cross-encoder."""

    def __init__(
        self,
        cache_dir: Path | str = DEFAULT_FLASHRANK_CACHE,
        model_name: str = DEFAULT_FLASHRANK_MODEL,
        max_length: int = 256,
        num_threads: int = 2,
        allow_download: bool = False,
    ) -> None:
        self.cache_dir = Path(cache_dir)
        self.model_name = model_name
        self.max_length = max_length
        self.num_threads = max(1, int(num_threads))
        self.allow_download = allow_download
        self._lock = Lock()
        self._ranker: Ranker | None = None

    def _get_ranker(self) -> Ranker:
        with self._lock:
            if self._ranker is None:
                model_dir = self.cache_dir / self.model_name
                if not model_dir.is_dir() and not self.allow_download:
                    raise FileNotFoundError(
                        f"Offline FlashRank model directory missing: {model_dir}"
                    )
                self.cache_dir.mkdir(parents=True, exist_ok=True)
                ranker = Ranker(
                    model_name=self.model_name,
                    cache_dir=str(self.cache_dir),
                    max_length=self.max_length,
                    log_level="WARNING",
                )
                model_file = model_file_map.get(self.model_name)
                if model_file and (model_dir / model_file).is_file() and hasattr(ranker, "session"):
                    opts = ort.SessionOptions()
                    opts.intra_op_num_threads = self.num_threads
                    opts.inter_op_num_threads = 1
                    ranker.session = ort.InferenceSession(
                        str(model_dir / model_file),
                        sess_options=opts,
                        providers=["CPUExecutionProvider"],
                    )
                self._ranker = ranker
        return self._ranker

    def rerank(self, query: str, chunks: list[ScoredChunk]) -> list[ScoredChunk]:
        if not chunks:
            return []
        passages = [{"id": str(idx), "text": item.chunk.text} for idx, item in enumerate(chunks)]
        ranker = self._get_ranker()
        with self._lock:
            results = ranker.rerank(RerankRequest(query=query, passages=passages))
        reranked: list[ScoredChunk] = []
        for entry in results:
            idx = int(entry["id"])
            orig = chunks[idx]
            ce_score = float(entry["score"])
            reranked.append(
                ScoredChunk(
                    chunk=orig.chunk,
                    score=ce_score,
                    rrf_score=orig.rrf_score,
                    rerank_score=ce_score,
                    retrieval_stage=orig.retrieval_stage,
                )
            )
        reranked.sort(key=lambda s: s.score, reverse=True)
        return reranked


def _chunk_to_payload(chunk: KnowledgeChunk) -> dict[str, Any]:
    return {
        "chunk_id": chunk.chunk_id,
        "doc_kind": chunk.doc_kind,
        "policy_version": chunk.policy_version,
        "source": chunk.source,
        "heading_path": chunk.heading_path,
        "text": chunk.text,
        "collection": chunk.collection,
        "product_id": chunk.product_id,
        "slug": chunk.slug,
        "kind": chunk.kind,
    }


def _payload_to_chunk(payload: dict[str, Any]) -> KnowledgeChunk:
    return KnowledgeChunk(
        chunk_id=str(payload["chunk_id"]),
        doc_kind=payload["doc_kind"],
        policy_version=payload["policy_version"],
        source=str(payload["source"]),
        heading_path=str(payload["heading_path"]),
        text=str(payload["text"]),
        collection=str(payload.get("collection", "")),
        product_id=(int(payload["product_id"]) if payload.get("product_id") is not None else None),
        slug=str(payload.get("slug", "")),
        kind=str(payload.get("kind", "")),
    )


class KnowledgeIndex:
    """Isolated Qdrant hybrid index (dense 384-d + BM25 RRF k=60) + FlashRank ONNX."""

    def __init__(
        self,
        index_dir: Path | None,
        cache_dir: Path | None = None,
        embedder: EmbeddingAdapter | None = None,
        *,
        in_memory: bool = False,
        reranker: RerankAdapter | None = None,
        dimension: int = 384,
    ) -> None:
        self.index_dir = index_dir
        self.cache_dir = Path(cache_dir) if cache_dir is not None else DEFAULT_FLASHRANK_CACHE
        self.embedder = embedder
        self.reranker: RerankAdapter = (
            reranker
            if reranker is not None
            else FlashRankReranker(cache_dir=self.cache_dir, model_name=DEFAULT_FLASHRANK_MODEL)
        )
        self.dimension = dimension
        self.collection_name = "sightcart_knowledge"
        self._chunks_by_id: dict[str, KnowledgeChunk] = {}

        if in_memory or index_dir is None:
            self.client = QdrantClient(":memory:")
        else:
            index_dir.mkdir(parents=True, exist_ok=True)
            self.client = QdrantClient(path=str(index_dir), force_disable_check_same_thread=True)

    def close(self) -> None:
        self.client.close()

    def ensure_indexed(self, chunks: Sequence[KnowledgeChunk]) -> int:
        """Idempotently index KnowledgeChunks into Qdrant without holding StoreEngine.lock on I/O."""
        if not chunks:
            return 0
        if self.embedder is None:
            raise RuntimeError("KnowledgeIndex requires an embedder to index documents.")

        hasher = hashlib.sha256(f"knowledge-v1:{self.dimension}".encode())
        for c in chunks:
            hasher.update(c.chunk_id.encode("utf-8"))
        self.collection_name = f"knowledge_{hasher.hexdigest()[:12]}"
        self._chunks_by_id = {c.chunk_id: c for c in chunks}

        if not self.client.collection_exists(self.collection_name):
            self.client.create_collection(
                self.collection_name,
                vectors_config={
                    "dense": models.VectorParams(
                        size=self.dimension,
                        distance=models.Distance.COSINE,
                    )
                },
                sparse_vectors_config={
                    "bm25": models.SparseVectorParams(modifier=models.Modifier.IDF)
                },
            )
            if type(getattr(self.client, "_client", None)).__name__ != "QdrantLocal":
                for field_name, schema in (
                    ("doc_kind", models.PayloadSchemaType.KEYWORD),
                    ("policy_version", models.PayloadSchemaType.KEYWORD),
                    ("collection", models.PayloadSchemaType.KEYWORD),
                    ("product_id", models.PayloadSchemaType.INTEGER),
                ):
                    self.client.create_payload_index(
                        self.collection_name,
                        field_name=field_name,
                        field_schema=schema,
                    )

        if self.client.count(self.collection_name, exact=True).count == len(chunks):
            return len(chunks)

        texts = [c.text for c in chunks]
        dense_vecs, sparse_vecs = self.embedder.embed_documents(texts, batch_size=16)

        points: list[models.PointStruct] = []
        for chunk, dense, sparse in zip(chunks, dense_vecs, sparse_vecs, strict=True):
            point_id = str(uuid.uuid5(uuid.NAMESPACE_URL, chunk.chunk_id))
            points.append(
                models.PointStruct(
                    id=point_id,
                    vector={"dense": dense, "bm25": sparse},
                    payload=_chunk_to_payload(chunk),
                )
            )

        self.client.upsert(self.collection_name, points, wait=True)
        return len(points)

    def _to_scored(self, pts: Sequence[models.ScoredPoint], stage: str) -> list[ScoredChunk]:
        out: list[ScoredChunk] = []
        for pt in pts:
            payload = pt.payload or {}
            cid = str(payload.get("chunk_id", ""))
            chunk = self._chunks_by_id.get(cid) if cid in self._chunks_by_id else _payload_to_chunk(payload)
            score = float(pt.score)
            out.append(
                ScoredChunk(
                    chunk=chunk,
                    score=score,
                    rrf_score=score,
                    rerank_score=None,
                    retrieval_stage=stage,
                )
            )
        return out

    def _query_branch(
        self,
        dense_q: list[float],
        sparse_q: models.SparseVector,
        *,
        where: models.Filter | None,
        mode: RetrievalMode,
        limit: int,
        prefetch_limit: int,
    ) -> list[ScoredChunk]:
        if mode == "bm25_only":
            if not sparse_q.indices:
                return []
            res = self.client.query_points(
                self.collection_name,
                query=sparse_q,
                using="bm25",
                query_filter=where,
                limit=limit,
                with_payload=True,
            )
            return self._to_scored(res.points, mode)

        if mode == "dense_only":
            res = self.client.query_points(
                self.collection_name,
                query=dense_q,
                using="dense",
                query_filter=where,
                limit=limit,
                with_payload=True,
            )
            return self._to_scored(res.points, mode)

        prefetch = [
            models.Prefetch(query=dense_q, using="dense", limit=prefetch_limit, filter=where)
        ]
        if sparse_q.indices:
            prefetch.append(
                models.Prefetch(query=sparse_q, using="bm25", limit=prefetch_limit, filter=where)
            )

        res = self.client.query_points(
            self.collection_name,
            prefetch=prefetch,
            query=models.RrfQuery(rrf=models.Rrf(k=60)),
            query_filter=where,
            limit=prefetch_limit,
            with_payload=True,
        )
        return self._to_scored(res.points, mode)

    @staticmethod
    def _merge_dedup(groups: Sequence[Sequence[ScoredChunk]]) -> list[ScoredChunk]:
        best: dict[str, ScoredChunk] = {}
        for group in groups:
            for item in group:
                cid = item.chunk.chunk_id
                prev = best.get(cid)
                if prev is None or item.rrf_score > prev.rrf_score:
                    best[cid] = item
        merged = list(best.values())
        merged.sort(key=lambda s: s.rrf_score, reverse=True)
        return merged

    def retrieve(
        self,
        query: str,
        *,
        intent: str = "general_policy",
        target_version: str | None = None,
        product_id: int | None = None,
        mode: RetrievalMode = "full_versioned_verified",
        use_version_filter: bool | None = None,
        limit: int = 5,
        prefetch_limit: int = 15,
    ) -> list[ScoredChunk]:
        """Retrieve and optionally FlashRank-rerank chunks with strict version isolation."""
        if self.embedder is None:
            raise RuntimeError("KnowledgeIndex requires an embedder to query.")
        if not self.client.collection_exists(self.collection_name):
            return []

        apply_filter = (
            use_version_filter
            if use_version_filter is not None
            else (mode == "full_versioned_verified")
        )

        # Acquire StoreEngine.lock ONLY during embedding, then release before Qdrant/FlashRank.
        dense_q, sparse_q = self.embedder.embed_query(query)

        if apply_filter and intent in ("compare_versions", "policy_comparison"):
            f_v1 = models.Filter(
                must=[models.FieldCondition(key="policy_version", match=models.MatchValue(value="v1.0"))]
            )
            f_v2 = models.Filter(
                must=[models.FieldCondition(key="policy_version", match=models.MatchValue(value="v2.0"))]
            )
            f_diff = models.Filter(
                must=[models.FieldCondition(key="policy_version", match=models.MatchValue(value="diff"))]
            )
            v1_hits = self._query_branch(
                dense_q, sparse_q, where=f_v1, mode=mode, limit=10, prefetch_limit=10
            )
            v2_hits = self._query_branch(
                dense_q, sparse_q, where=f_v2, mode=mode, limit=10, prefetch_limit=10
            )
            diff_hits = self._query_branch(
                dense_q, sparse_q, where=f_diff, mode=mode, limit=5, prefetch_limit=5
            )
            # Interleave v1.0, v2.0, and diff before truncation so no branch crowds out the other.
            interleaved: list[ScoredChunk] = []
            seen_ids: set[str] = set()
            max_len = max(len(v1_hits), len(v2_hits), len(diff_hits), 0)
            for idx in range(max_len):
                for group in (v1_hits, v2_hits, diff_hits):
                    if idx < len(group):
                        cand = group[idx]
                        if cand.chunk.chunk_id not in seen_ids:
                            seen_ids.add(cand.chunk.chunk_id)
                            interleaved.append(cand)
            union = interleaved[: max(prefetch_limit, 15)]
            if mode in ("bm25_only", "dense_only", "hybrid_rrf"):
                return self._balance_comparison_top(union, limit, has_v1=bool(v1_hits), has_v2=bool(v2_hits))
            reranked = self.reranker.rerank(query, union)
            return self._balance_comparison_top(
                reranked, limit, has_v1=bool(v1_hits), has_v2=bool(v2_hits)
            )

        candidates: list[ScoredChunk]
        if apply_filter:
            if intent == "order_policy":
                ver = target_version or "v2.0"
                where = models.Filter(
                    must=[
                        models.FieldCondition(
                            key="policy_version", match=models.MatchValue(value=ver)
                        )
                    ]
                )
                candidates = self._query_branch(
                    dense_q,
                    sparse_q,
                    where=where,
                    mode=mode,
                    limit=prefetch_limit,
                    prefetch_limit=prefetch_limit,
                )
            elif intent == "sku_care_compat":
                groups: list[list[ScoredChunk]] = []
                if product_id is not None:
                    f_sku = models.Filter(
                        must=[
                            models.FieldCondition(
                                key="product_id", match=models.MatchValue(value=int(product_id))
                            )
                        ]
                    )
                    groups.append(
                        self._query_branch(
                            dense_q, sparse_q, where=f_sku, mode=mode, limit=4, prefetch_limit=4
                        )
                    )
                f_active = models.Filter(
                    must=[
                        models.FieldCondition(
                            key="policy_version", match=models.MatchAny(any=["active", "v2.0"])
                        )
                    ]
                )
                groups.append(
                    self._query_branch(
                        dense_q,
                        sparse_q,
                        where=f_active,
                        mode=mode,
                        limit=prefetch_limit,
                        prefetch_limit=prefetch_limit,
                    )
                )
                candidates = self._merge_dedup(groups)
            else:
                if target_version in ("v1.0", "v2.0", "diff"):
                    where = models.Filter(
                        must=[
                            models.FieldCondition(
                                key="policy_version", match=models.MatchValue(value=target_version)
                            )
                        ]
                    )
                else:
                    where = models.Filter(
                        must=[
                            models.FieldCondition(
                                key="policy_version", match=models.MatchAny(any=["v2.0", "active"])
                            )
                        ]
                    )
                candidates = self._query_branch(
                    dense_q,
                    sparse_q,
                    where=where,
                    mode=mode,
                    limit=prefetch_limit,
                    prefetch_limit=prefetch_limit,
                )
        else:
            candidates = self._query_branch(
                dense_q,
                sparse_q,
                where=None,
                mode=mode,
                limit=prefetch_limit,
                prefetch_limit=prefetch_limit,
            )

        if mode in ("bm25_only", "dense_only", "hybrid_rrf"):
            return candidates[:limit]

        reranked = self.reranker.rerank(query, candidates[:prefetch_limit])
        return reranked[:limit]

    @staticmethod
    def _balance_comparison_top(
        items: list[ScoredChunk],
        limit: int,
        *,
        has_v1: bool,
        has_v2: bool,
    ) -> list[ScoredChunk]:
        if len(items) <= limit:
            return items
        top = list(items[:limit])
        if has_v1 and not any(x.chunk.policy_version == "v1.0" for x in top):
            best_v1 = next((x for x in items if x.chunk.policy_version == "v1.0"), None)
            if best_v1 is not None and top:
                top[-1] = best_v1
        if has_v2 and not any(x.chunk.policy_version == "v2.0" for x in top):
            best_v2 = next((x for x in items if x.chunk.policy_version == "v2.0"), None)
            if best_v2 is not None and top:
                replace_idx = -2 if len(top) >= 2 and top[-1].chunk.policy_version == "v1.0" else -1
                top[replace_idx] = best_v2
        return top

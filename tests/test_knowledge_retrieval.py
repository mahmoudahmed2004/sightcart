"""Tests for dual-Qdrant KnowledgeIndex, version isolation, RRF(k=60), and FlashRank ONNX."""

from __future__ import annotations

import hashlib
from pathlib import Path
from threading import Lock

from qdrant_client import models

from ai.chunker import KnowledgeChunk
from ai.corpus import build_knowledge_corpus
from ai.knowledge_index import FlashRankReranker, KnowledgeIndex, ScoredChunk

ROOT = Path(__file__).resolve().parent.parent


class FakeEmbedder:
    """Fast deterministic 8-d embedder with an explicit Lock to verify lock-release hygiene."""

    def __init__(self) -> None:
        self.lock = Lock()

    @staticmethod
    def _vec(text: str) -> list[float]:
        digest = hashlib.sha256(text.encode("utf-8")).digest()
        raw = [((digest[i] / 255.0) * 2.0 - 1.0) for i in range(8)]
        norm = sum(x * x for x in raw) ** 0.5 or 1.0
        return [x / norm for x in raw]

    @staticmethod
    def _sparse(text: str) -> models.SparseVector:
        toks = sorted({t.strip(".,:;!?()[]`*_\"'").lower() for t in text.split() if len(t) > 1})
        indices = [int.from_bytes(hashlib.md5(tok.encode()).digest()[:4], "big") % 50000 for tok in toks]
        # Deduplicate indices preserving order
        seen: dict[int, float] = {}
        for idx in indices:
            seen[idx] = 1.0
        return models.SparseVector(indices=list(seen.keys()), values=list(seen.values()))

    def embed_documents(self, texts, *, batch_size: int = 16):
        with self.lock:
            return [self._vec(t) for t in texts], [self._sparse(t) for t in texts]

    def embed_query(self, query: str):
        with self.lock:
            return self._vec(query), self._sparse(query)


def test_version_filtered_retrieval_and_lock_hygiene():
    embedder = FakeEmbedder()
    corpus = build_knowledge_corpus(ROOT / "data" / "catalog.json", ROOT / "data" / "policies")

    observed_lock_states: list[bool] = []

    class LockSpyReranker:
        def rerank(self, query: str, chunks: list[ScoredChunk]) -> list[ScoredChunk]:
            observed_lock_states.append(embedder.lock.locked())
            return sorted(
                [
                    ScoredChunk(
                        chunk=c.chunk,
                        score=0.9 if "0%" in c.chunk.text else 0.4,
                        rrf_score=c.rrf_score,
                        rerank_score=0.9 if "0%" in c.chunk.text else 0.4,
                        retrieval_stage=c.retrieval_stage,
                    )
                    for c in chunks
                ],
                key=lambda s: s.score,
                reverse=True,
            )

    idx = KnowledgeIndex(
        index_dir=None,
        cache_dir=ROOT / "artifacts" / "text-models" / "flashrank",
        embedder=embedder,
        in_memory=True,
        reranker=LockSpyReranker(),
        dimension=8,
    )
    try:
        idx.ensure_indexed(corpus)

        orig_query_points = idx.client.query_points

        def wrapped_query_points(*args, **kwargs):
            observed_lock_states.append(embedder.lock.locked())
            return orig_query_points(*args, **kwargs)

        idx.client.query_points = wrapped_query_points  # type: ignore[method-assign]

        v1_hits = idx.retrieve(
            "What is the restocking fee for opened electronics headphones?",
            intent="order_policy",
            target_version="v1.0",
            limit=5,
        )
        assert len(v1_hits) > 0
        assert all(h.chunk.policy_version == "v1.0" for h in v1_hits)
        assert not any(h.chunk.policy_version in ("v2.0", "active") for h in v1_hits)

        # StoreEngine/Embedder lock must NEVER be held during Qdrant query or FlashRank reranking
        assert observed_lock_states and all(state is False for state in observed_lock_states)
    finally:
        idx.close()


def test_compare_versions_returns_both_v1_and_v2_coverage():
    embedder = FakeEmbedder()
    corpus = build_knowledge_corpus(ROOT / "data" / "catalog.json", ROOT / "data" / "policies")

    class PassthroughReranker:
        def rerank(self, query: str, chunks: list[ScoredChunk]) -> list[ScoredChunk]:
            return [
                ScoredChunk(
                    chunk=c.chunk,
                    score=0.8 - i * 0.01,
                    rrf_score=c.rrf_score,
                    rerank_score=0.8 - i * 0.01,
                    retrieval_stage=c.retrieval_stage,
                )
                for i, c in enumerate(chunks)
            ]

    idx = KnowledgeIndex(
        index_dir=None,
        cache_dir=ROOT / "artifacts" / "text-models" / "flashrank",
        embedder=embedder,
        in_memory=True,
        reranker=PassthroughReranker(),
        dimension=8,
    )
    try:
        idx.ensure_indexed(corpus)
        hits = idx.retrieve(
            "How did electronics returns change from v1.0 to v2.0?",
            intent="compare_versions",
            limit=5,
        )
        versions = {h.chunk.policy_version for h in hits}
        assert "v1.0" in versions
        assert "v2.0" in versions
    finally:
        idx.close()


def test_real_offline_flashrank_onnx_promotes_relevant_passage():
    reranker = FlashRankReranker(
        cache_dir=ROOT / "artifacts" / "text-models" / "flashrank",
        model_name="ms-marco-MiniLM-L-12-v2",
    )
    distractor = KnowledgeChunk(
        chunk_id="d_distractor",
        doc_kind="sku_doc",
        policy_version="active",
        source="sku/lamp.md",
        heading_path="Desk Lamp",
        text="Solid brass desk lamp with warm LED bulb and weighted base for reading.",
    )
    target = KnowledgeChunk(
        chunk_id="d_target",
        doc_kind="policy",
        policy_version="v2.0",
        source="policies/v2.0.md",
        heading_path="Electronics",
        text=(
            "Under policy v2.0, opened non-defective electronics cash returns incur a 10% "
            "restocking fee, which is waived to 0% when selecting a Smart Exchange."
        ),
    )
    ranked = reranker.rerank(
        "What is the opened electronics restocking fee under v2.0?",
        [
            ScoredChunk(chunk=distractor, score=0.5, rrf_score=0.5),
            ScoredChunk(chunk=target, score=0.4, rrf_score=0.4),
        ],
    )
    assert ranked[0].chunk.chunk_id == "d_target"
    assert ranked[0].score > ranked[1].score

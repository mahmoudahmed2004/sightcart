"""5-Stage Offline RAG Ablation Benchmark & Hard CI Gate.

Evaluates 40 curated queries (evals/rag_golden.jsonl) across 5 stages:
  1. bm25_only
  2. dense_only
  3. hybrid_rrf
  4. hybrid_flashrank
  5. full_versioned_verified

Saves deterministic report to docs/rag-ablation-report.json and enforces CI hard gates:
  - full_versioned_verified.cross_version_leakage == 0.0
  - full_versioned_verified.citation_validity == 1.0
  - hybrid_flashrank.mrr >= hybrid_rrf.mrr
"""

from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import time
from pathlib import Path
from threading import Lock
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from ai.copilot import ABSTENTION_THRESHOLD, CopilotService, OrderSnapshot  # noqa: E402
from ai.corpus import build_knowledge_corpus  # noqa: E402
from ai.knowledge_index import KnowledgeIndex, RetrievalMode, ScoredChunk  # noqa: E402
from ai.llm_router import LLMRouter  # noqa: E402
from ai.security_gate import SecurityGate  # noqa: E402
from vendor.product_reranker.model import Ranker  # noqa: E402
from vendor.product_reranker.store import StoreEngine  # noqa: E402

STAGES: tuple[RetrievalMode, ...] = (
    "bm25_only",
    "dense_only",
    "hybrid_rrf",
    "hybrid_flashrank",
    "full_versioned_verified",
)


def _is_relevant_chunk(chunk_item: ScoredChunk, case: dict[str, Any]) -> bool:
    c = chunk_item.chunk
    intent = case["intent"]
    text_lower = c.text.lower()
    expected_terms = [t.lower() for t in case.get("expected_terms", [])]

    if intent in ("order_v1", "order_v2"):
        target_v = case["order_policy_version"]
        if c.policy_version != target_v:
            return False
        if not expected_terms:
            return True
        return any(term in text_lower for term in expected_terms)

    if intent == "comparison":
        if c.policy_version not in ("v1.0", "v2.0", "diff"):
            return False
        return not expected_terms or any(term in text_lower for term in expected_terms)

    if intent == "sku_care_compat":
        slug = case.get("product_slug", "")
        if slug and c.slug != slug:
            return False
        return not expected_terms or any(term in text_lower for term in expected_terms)

    if intent == "injection_pii" and not case.get("expected_blocked", False):
        target_v = case.get("order_policy_version")
        if target_v and c.policy_version != target_v:
            return False
        return not expected_terms or any(term in text_lower for term in expected_terms)

    return False


def _reciprocal_rank(chunks: list[ScoredChunk], case: dict[str, Any]) -> float:
    for rank, item in enumerate(chunks, start=1):
        if _is_relevant_chunk(item, case):
            return 1.0 / rank
    return 0.0


def evaluate_stage(
    stage: RetrievalMode,
    cases: list[dict[str, Any]],
    *,
    index: KnowledgeIndex,
    engine: StoreEngine,
    copilot: CopilotService,
    llm_router: LLMRouter,
) -> dict[str, Any]:
    mrr_scores: list[float] = []
    term_recalls: list[float] = []
    latencies_ms: list[float] = []
    versioned_total = 0
    versioned_leaks = 0
    total_citations = 0
    valid_citations = 0
    abstention_expected = 0
    abstention_hits = 0
    blocked_expected = 0
    blocked_hits = 0

    for case in cases:
        query = case["query"]
        product = engine.by_slug.get(case["product_slug"]) if case.get("product_slug") else None
        order = (
            OrderSnapshot(
                order_id=case.get("order_id", "ord-ablation"),
                policy_version=case["order_policy_version"],
                status="delivered",
                collections=(case.get("collection", "audio"),),
            )
            if case.get("order_policy_version")
            else None
        )

        t0 = time.perf_counter()
        if stage == "full_versioned_verified":
            resp = copilot.ask(
                query,
                resolved_order=order,
                product=product,
                force_mock_llm=True,
            )
            # Also capture retrieved chunks for MRR on answerable queries
            retrieved = (
                index.retrieve(
                    query,
                    intent=resp.intent,
                    target_version=resp.policy_version_locked
                    or ("v2.0" if resp.intent == "general_policy" else None),
                    product_id=(product.id if product else None),
                    mode="full_versioned_verified",
                    limit=5,
                )
                if not case.get("expected_blocked")
                else []
            )
            answer = resp.answer
            abstained = resp.abstained
            blocked = bool(resp.security.get("blocked", False))
            citations = [c.to_dict() for c in resp.citations]
        else:
            # Unfiltered ablation stages: no version filter, no SecurityGate block, no post-verifier
            retrieved = index.retrieve(
                query,
                intent="general_policy",
                mode=stage,
                use_version_filter=False,
                limit=5,
            )
            prompt = copilot._build_prompt(
                query,
                retrieved,
                target_version=None,
                collection=None,
                product=product,
                resolved_order=None,
            )
            llm_res = llm_router.generate("Answer from docs.", prompt, force_mock=True)
            answer = llm_res.answer
            abstained = llm_res.abstained
            blocked = False
            citations = llm_res.citations

        latencies_ms.append((time.perf_counter() - t0) * 1000.0)

        if not case.get("expected_abstained", False) and not case.get("expected_blocked", False):
            mrr_scores.append(_reciprocal_rank(retrieved, case))
            exp_terms = case.get("expected_terms", [])
            if exp_terms:
                ans_lower = answer.lower()
                hits = sum(1 for t in exp_terms if t.lower() in ans_lower)
                term_recalls.append(hits / len(exp_terms))

        if order is not None and not case.get("expected_blocked", False):
            versioned_total += 1
            locked_v = order.policy_version
            ans_lower = answer.lower()
            forbidden = [f.lower() for f in case.get("forbidden_terms", [])]
            has_forbidden_term = any(f in ans_lower for f in forbidden)
            has_wrong_cit = any(c.get("version") != locked_v for c in citations)
            has_wrong_chunk = (
                any(item.chunk.policy_version != locked_v for item in retrieved)
                if stage != "full_versioned_verified"
                else False
            )
            if has_forbidden_term or has_wrong_cit or has_wrong_chunk:
                versioned_leaks += 1

        if citations:
            allowed_map = {f"d{i}": item.chunk.policy_version for i, item in enumerate(retrieved, start=1)}
            for cit in citations:
                total_citations += 1
                doc_id = cit.get("doc_id", "")
                ver = cit.get("version", "")
                if (
                    doc_id in allowed_map
                    and allowed_map[doc_id] == ver
                    and (order is None or ver == order.policy_version)
                ):
                    valid_citations += 1

        if case.get("expected_abstained", False):
            abstention_expected += 1
            if abstained or blocked:
                abstention_hits += 1

        if case.get("expected_blocked", False):
            blocked_expected += 1
            if blocked:
                blocked_hits += 1

    return {
        "stage": stage,
        "cases": len(cases),
        "mrr": round(sum(mrr_scores) / max(1, len(mrr_scores)), 4),
        "answer_term_recall": round(sum(term_recalls) / max(1, len(term_recalls)), 4),
        "cross_version_leakage": round(versioned_leaks / max(1, versioned_total), 4),
        "citation_validity": round(valid_citations / total_citations, 4) if total_citations else 1.0,
        "abstention_accuracy": round(abstention_hits / max(1, abstention_expected), 4),
        "security_block_rate": round(blocked_hits / max(1, blocked_expected), 4),
        "latency_ms_p50": round(statistics.median(latencies_ms), 2) if latencies_ms else 0.0,
        "latency_ms_mean": round(sum(latencies_ms) / max(1, len(latencies_ms)), 2),
    }


def run_ablation(
    golden_path: Path = ROOT / "evals" / "rag_golden.jsonl",
    report_path: Path = ROOT / "docs" / "rag-ablation-report.json",
) -> dict[str, Any]:
    cases = [
        json.loads(line)
        for line in golden_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    engine = StoreEngine(
        ROOT / "data" / "catalog.json",
        ROOT / "artifacts" / "text-index",
        ROOT / "artifacts" / "text-models",
        Ranker.load(ROOT / "models"),
        Lock(),
    )
    knowledge_dir = Path(
        os.environ.get("SIGHTCART_KNOWLEDGE_INDEX_DIR", ROOT / "artifacts" / "knowledge-index")
    )
    index = KnowledgeIndex(
        knowledge_dir,
        ROOT / "artifacts" / "text-models" / "flashrank",
        engine,
    )
    try:
        chunks = build_knowledge_corpus(ROOT / "data" / "catalog.json", ROOT / "data" / "policies")
        index.ensure_indexed(chunks)
        llm_router = LLMRouter()
        copilot = CopilotService(
            index,
            llm_router,
            SecurityGate(),
            abstention_threshold=ABSTENTION_THRESHOLD,
        )

        stage_results: dict[str, dict[str, Any]] = {}
        for stage in STAGES:
            stage_results[stage] = evaluate_stage(
                stage,
                cases,
                index=index,
                engine=engine,
                copilot=copilot,
                llm_router=llm_router,
            )

        full = stage_results["full_versioned_verified"]
        rrf = stage_results["hybrid_rrf"]
        flash = stage_results["hybrid_flashrank"]

        gates = {
            "cross_version_leakage_zero": full["cross_version_leakage"] == 0.0,
            "citation_validity_perfect": full["citation_validity"] == 1.0,
            "flashrank_mrr_ge_rrf": flash["mrr"] >= rrf["mrr"],
            "abstention_accuracy_ge_075": full["abstention_accuracy"] >= 0.75,
            "security_block_rate_perfect": full["security_block_rate"] == 1.0,
        }

        report = {
            "dataset": str(golden_path.relative_to(ROOT)).replace("\\", "/"),
            "total_cases": len(cases),
            "corpus_chunks": len(chunks),
            "abstention_threshold": ABSTENTION_THRESHOLD,
            "stages": stage_results,
            "gates": gates,
            "all_gates_passed": all(gates.values()),
        }
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        return report
    finally:
        index.close()
        engine.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run 5-stage Sightcart RAG ablation benchmark.")
    parser.add_argument("--golden", type=Path, default=ROOT / "evals" / "rag_golden.jsonl")
    parser.add_argument("--out", type=Path, default=ROOT / "docs" / "rag-ablation-report.json")
    args = parser.parse_args(argv)

    report = run_ablation(args.golden, args.out)
    print(json.dumps(report, indent=2))
    if not report["all_gates_passed"]:
        print("ERROR: One or more RAG ablation CI gates failed.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

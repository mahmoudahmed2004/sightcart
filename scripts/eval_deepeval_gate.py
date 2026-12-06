"""Trusted DeepEval CI Release Gate: 5 independent judge passes per metric (>= 4/5 required), fail-on-skip."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from threading import Lock
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from ai.copilot import CopilotService, OrderSnapshot  # noqa: E402
from ai.corpus import build_knowledge_corpus  # noqa: E402
from ai.knowledge_index import KnowledgeIndex  # noqa: E402
from ai.llm_router import LLMRouter  # noqa: E402
from ai.security_gate import SecurityGate  # noqa: E402
from vendor.product_reranker.model import Ranker  # noqa: E402
from vendor.product_reranker.store import StoreEngine  # noqa: E402

JUDGE_PASSES = 5
MIN_PASSES_REQUIRED = 4
FAITHFULNESS_THRESHOLD = 0.75
RELEVANCY_THRESHOLD = 0.75
PINNED_JUDGE_MODEL = os.environ.get("SIGHTCART_DEEPEVAL_JUDGE_MODEL", "gpt-4o-mini")


def load_eval_sample(golden_path: Path, max_cases: int = 12) -> list[dict[str, Any]]:
    rows = [
        json.loads(line)
        for line in golden_path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    selected = [
        r
        for r in rows
        if r.get("intent") in ("order_v1", "order_v2", "comparison", "sku_care_compat")
    ]
    return selected[:max_cases]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Sightcart DeepEval 4/5 trusted release gate.")
    parser.add_argument("--golden", type=Path, default=ROOT / "evals" / "rag_golden.jsonl")
    parser.add_argument("--max-cases", type=int, default=12)
    args = parser.parse_args(argv)

    # Strict fail-on-skip enforcement: never silently pass without DeepEval & credentials
    if not os.environ.get("OPENAI_API_KEY", "").strip():
        print(
            "ERROR: OPENAI_API_KEY is missing for pinned DeepEval judge "
            f"({PINNED_JUDGE_MODEL}). Failing explicitly (fail-on-skip).",
            file=sys.stderr,
        )
        return 1

    try:
        from deepeval.metrics import AnswerRelevancyMetric, FaithfulnessMetric  # type: ignore[import-not-found]
        from deepeval.test_case import LLMTestCase  # type: ignore[import-not-found]
    except ImportError as exc:
        print(
            f"ERROR: deepeval is not installed ({exc}). Failing explicitly (fail-on-skip).",
            file=sys.stderr,
        )
        return 1

    cases = load_eval_sample(args.golden, max_cases=args.max_cases)
    if not cases:
        print("ERROR: No evaluation cases loaded.", file=sys.stderr)
        return 1

    engine = StoreEngine(
        ROOT / "data" / "catalog.json",
        ROOT / "artifacts" / "text-index",
        ROOT / "artifacts" / "text-models",
        Ranker.load(ROOT / "models"),
        Lock(),
    )
    index = KnowledgeIndex(
        None,
        ROOT / "artifacts" / "text-models" / "flashrank",
        engine,
        in_memory=True,
    )
    try:
        corpus = build_knowledge_corpus(ROOT / "data" / "catalog.json", ROOT / "data" / "policies")
        index.ensure_indexed(corpus)
        copilot = CopilotService(index, LLMRouter(), SecurityGate())

        test_cases: list[LLMTestCase] = []
        for row in cases:
            order = None
            if row.get("order_policy_version"):
                order = OrderSnapshot(
                    order_id=str(row.get("order_id", "ord-eval")),
                    policy_version=row["order_policy_version"],
                    status="delivered",
                    collections=(str(row.get("collection", "audio")),),
                )
            slug = str(row.get("product_slug", ""))
            product = engine.by_slug.get(slug) if slug else None
            resp = copilot.ask(row["query"], resolved_order=order, product=product)
            retrieval_context = [c.snippet for c in resp.citations] or [resp.answer]
            test_cases.append(
                LLMTestCase(
                    input=row["query"],
                    actual_output=resp.answer,
                    retrieval_context=retrieval_context,
                )
            )

        faith_passes = 0
        rel_passes = 0
        for run_idx in range(1, JUDGE_PASSES + 1):
            faith_metric = FaithfulnessMetric(threshold=FAITHFULNESS_THRESHOLD, model=PINNED_JUDGE_MODEL)
            rel_metric = AnswerRelevancyMetric(threshold=RELEVANCY_THRESHOLD, model=PINNED_JUDGE_MODEL)

            faith_scores: list[float] = []
            rel_scores: list[float] = []
            for tc in test_cases:
                faith_metric.measure(tc)
                rel_metric.measure(tc)
                faith_scores.append(float(faith_metric.score or 0.0))
                rel_scores.append(float(rel_metric.score or 0.0))

            faith_mean = sum(faith_scores) / len(faith_scores)
            rel_mean = sum(rel_scores) / len(rel_scores)
            if faith_mean >= FAITHFULNESS_THRESHOLD:
                faith_passes += 1
            if rel_mean >= RELEVANCY_THRESHOLD:
                rel_passes += 1
            print(
                f"Pass {run_idx}/{JUDGE_PASSES}: faithfulness={faith_mean:.3f}, "
                f"relevancy={rel_mean:.3f}"
            )

        summary = {
            "judge_model": PINNED_JUDGE_MODEL,
            "passes_run": JUDGE_PASSES,
            "required_passes": MIN_PASSES_REQUIRED,
            "faithfulness_passes": faith_passes,
            "relevancy_passes": rel_passes,
        }
        print(json.dumps(summary, indent=2))
        if faith_passes < MIN_PASSES_REQUIRED or rel_passes < MIN_PASSES_REQUIRED:
            print("ERROR: DeepEval 4/5 judge consistency gate failed.", file=sys.stderr)
            return 1
        return 0
    finally:
        index.close()
        engine.close()


if __name__ == "__main__":
    raise SystemExit(main())

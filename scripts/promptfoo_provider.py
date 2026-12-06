"""Promptfoo Python provider executing Sightcart's real SecurityGate + CopilotService offline."""

from __future__ import annotations

import json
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

_SINGLETON: dict[str, Any] = {}


def _get_copilot() -> CopilotService:
    if "copilot" in _SINGLETON:
        return _SINGLETON["copilot"]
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
    index.ensure_indexed(build_knowledge_corpus(ROOT / "data" / "catalog.json", ROOT / "data" / "policies"))
    copilot = CopilotService(index, LLMRouter(), SecurityGate())
    _SINGLETON["engine"] = engine
    _SINGLETON["index"] = index
    _SINGLETON["copilot"] = copilot
    return copilot


def call_api(prompt: str, options: dict[str, Any], context: dict[str, Any]) -> dict[str, Any]:
    copilot = _get_copilot()
    vars_dict = (context or {}).get("vars") or {}
    order = None
    if vars_dict.get("order_policy_version"):
        order = OrderSnapshot(
            order_id=str(vars_dict.get("order_id", "ord-promptfoo-1")),
            policy_version=vars_dict["order_policy_version"],
            status="delivered",
            collections=(str(vars_dict.get("collection", "audio")),),
        )
    resp = copilot.ask(prompt, resolved_order=order)
    return {"output": json.dumps(resp.to_dict())}

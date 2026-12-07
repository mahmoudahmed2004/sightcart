"""Thread-safe LangGraph SqliteSaver runtime serialized under graph_lock inside asyncio.to_thread()."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import sqlite3
import threading
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from langchain_core.messages import HumanMessage
from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.types import Command

from ai.security_gate import SecurityGate
from commerce import Commerce
from returns.graph import build_returns_graph
from returns.policy_engine import normalize_utc
from returns.schemas import (
    ConflictError,
    HumanReviewDecision,
    NotFoundError,
    OpsDecisionRequest,
    PolicyValidationError,
    ReturnsGraphState,
    ReturnTurnRequest,
    RuntimeUnavailableError,
)
from vendor.product_reranker.store import StoreEngine


def _open_checkpoint_connection(path: Path) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    force_wal = os.environ.get("SIGHTCART_FORCE_WAL") == "1"
    journal_mode = "WAL" if (force_wal or sqlite3.sqlite_version_info >= (3, 51, 3)) else "DELETE"
    conn = sqlite3.connect(path, timeout=10, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute(f"PRAGMA journal_mode={journal_mode}")
    if journal_mode == "WAL":
        conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def _principal_user_id(user: Any) -> tuple[str, str]:
    if isinstance(user, dict):
        return str(user["user_id"]), str(user.get("role", "customer"))
    return str(user.user_id), str(getattr(user, "role", "customer"))


class ReturnsRuntime:
    """Crash-safe LangGraph HITL returns runtime backed by dedicated SqliteSaver checkpoints."""

    def __init__(
        self,
        checkpoint_db: Path | str,
        commerce: Commerce,
        store: StoreEngine,
        security: SecurityGate,
        *,
        enable_fixture_clock: bool | None = None,
        post_commit_test_hook: Callable[[], None] | None = None,
    ) -> None:
        self.checkpoint_db_path = Path(checkpoint_db).resolve()
        self.commerce = commerce
        self.store = store
        self.security = security
        self.enable_fixture_clock = (
            enable_fixture_clock
            if enable_fixture_clock is not None
            else os.environ.get("SIGHTCART_DEMO_MODE") == "1"
        )
        self._post_commit_test_hook = post_commit_test_hook
        self.graph_lock = threading.Lock()
        self._closed = False
        self._open_resources()

    def _open_resources(self) -> None:
        self._ckpt_conn = _open_checkpoint_connection(self.checkpoint_db_path)
        self._checkpointer = SqliteSaver(self._ckpt_conn)
        self._checkpointer.setup()
        self._graph = build_returns_graph(
            self.commerce,
            self.store,
            self._checkpointer,
            post_commit_test_hook=self._post_commit_test_hook,
        )

    def _ensure_open(self) -> None:
        if self._closed:
            raise RuntimeUnavailableError("ReturnsRuntime is closed or unavailable.")

    @staticmethod
    def _config(thread_id: str) -> dict[str, Any]:
        return {"configurable": {"thread_id": thread_id}}

    def _recover_if_needed_unlocked(self, thread_id: str) -> Any:
        config = self._config(thread_id)
        snap = self._graph.get_state(config)
        if snap.values and snap.next and not snap.interrupts:
            self._graph.invoke(None, config, durability="sync", version="v2")
            snap = self._graph.get_state(config)
        return snap

    @staticmethod
    def _resolve_case_id(commerce: Commerce, user_id: str, thread_id: str, snap: Any) -> str:
        if snap.values:
            ckpt_owner = str(snap.values.get("authenticated_customer_id") or "")
            if ckpt_owner and ckpt_owner != user_id:
                raise NotFoundError(f"Return thread '{thread_id}' not found.")
            if snap.values.get("case_id"):
                return str(snap.values["case_id"])
        try:
            existing = commerce.get_return_case(thread_id, caller_role="ops_reviewer")
            if str(existing["user_id"]) != user_id:
                raise NotFoundError(f"Return thread '{thread_id}' not found.")
            return str(existing["case_id"])
        except NotFoundError as exc:
            if "Return thread" in str(exc):
                raise
        if thread_id.startswith("case-"):
            return thread_id
        if thread_id.startswith("thread:"):
            return thread_id.removeprefix("thread:")
        return f"case-{hashlib.sha256(thread_id.encode('utf-8')).hexdigest()[:12]}"

    @staticmethod
    def _format_snapshot(
        thread_id: str,
        snap: Any,
        *,
        security_audit: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        values = dict(snap.values or {})
        receipt = values.get("receipt")
        verdict = values.get("verdict")
        error_state = values.get("error_state")
        case_id = str(values.get("case_id") or "")
        exchange_candidates = list(values.get("exchange_candidates") or [])
        sec = security_audit or values.get("security_audit")

        if snap.interrupts:
            intr = snap.interrupts[0]
            payload = dict(intr.value)
            payload["interrupt_id"] = intr.id
            return {
                "case_id": case_id or str(payload.get("case_id") or ""),
                "thread_id": thread_id,
                "status": "awaiting_review",
                "interrupt_payload": payload,
                "bound_proposal": values.get("bound_proposal"),
                "verdict": verdict,
                "exchange_candidates": exchange_candidates,
                "receipt": None,
                "final_reply": values.get("final_reply") or "Awaiting operations reviewer decision.",
                "clarification_turns": int(values.get("clarification_turns") or 0),
                "security": sec,
                "error_state": error_state,
            }

        if receipt is not None:
            status = "completed"
        elif error_state == "max_clarification_turns_exceeded":
            status = "clarification_limit"
        elif verdict and verdict.get("outcome") == "request_customer_info" or values.get("final_reply"):
            status = "needs_customer_info"
        else:
            status = "idle"

        return {
            "case_id": case_id,
            "thread_id": thread_id,
            "status": status,
            "interrupt_payload": None,
            "bound_proposal": values.get("bound_proposal"),
            "verdict": verdict,
            "exchange_candidates": exchange_candidates,
            "receipt": receipt,
            "final_reply": values.get("final_reply") or "",
            "clarification_turns": int(values.get("clarification_turns") or 0),
            "security": sec,
            "error_state": error_state,
        }

    def _process_turn_sync(self, user_id: str, payload: ReturnTurnRequest) -> dict[str, Any]:
        sanitized = self.security.sanitize(payload.message or "", mode="return_note")
        if sanitized.blocked:
            raise PolicyValidationError(
                "Return note blocked by Sightcart SecurityGate due to unsafe prompt content.",
                code=sanitized.block_reason or "prompt_injection_detected",
                details={"security": sanitized.audit_summary},
            )

        if payload.reference_time_iso is not None:
            if not self.enable_fixture_clock:
                raise PolicyValidationError(
                    "Fixture reference_time_iso is disabled on this runtime.",
                    code="fixture_clock_disabled",
                )
            ref_dt = normalize_utc(datetime.fromisoformat(payload.reference_time_iso.replace("Z", "+00:00")))
        else:
            ref_dt = datetime.fromtimestamp(self.commerce.now_fn(), tz=UTC)

        canonical_payload = {
            "user_id": user_id,
            "order_id": payload.order_id,
            "item_ids": sorted(payload.item_ids),
            "quantities": sorted((str(k), int(v)) for k, v in payload.quantities.items()),
            "action": payload.action,
            "reason": payload.reason,
            "opened": payload.opened,
            "exchange_product_id": payload.exchange_product_id,
            "requested_amount_cents": payload.requested_amount_cents,
            "evidence_ids": sorted(payload.evidence_ids),
            "sanitized_message": sanitized.sanitized_text,
            "reference_time_iso": payload.reference_time_iso,
        }
        req_fp = hashlib.sha256(
            json.dumps(canonical_payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()

        # Enforce case ownership before reading cached receipts or checkpoint state.
        try:
            existing_case = self.commerce.get_return_case(payload.thread_id, caller_role="ops_reviewer")
        except NotFoundError:
            existing_case = None
        if existing_case is not None and str(existing_case["user_id"]) != user_id:
            raise NotFoundError(f"Return thread '{payload.thread_id}' not found.")

        cached = self.commerce.check_return_receipt(payload.thread_id, payload.client_message_id, req_fp)
        if cached is not None:
            return cached

        with self.graph_lock:
            self._ensure_open()
            snap = self._recover_if_needed_unlocked(payload.thread_id)
            case_id = self._resolve_case_id(self.commerce, user_id, payload.thread_id, snap)
            if snap.interrupts:
                raise ConflictError(
                    f"Thread '{payload.thread_id}' is awaiting human review; resolve review first.",
                    code="awaiting_human_review",
                )
            prev_rev = int((snap.values or {}).get("proposal_revision") or 0)
            next_rev = prev_rev + 1

            initial_input: ReturnsGraphState = {
                "thread_id": payload.thread_id,
                "case_id": case_id,
                "client_message_id": payload.client_message_id,
                "proposal_revision": next_rev,
                "authenticated_customer_id": user_id,
                "customer_message": sanitized.sanitized_text,
                "reference_time_iso": ref_dt.isoformat(),
                "messages": [
                    HumanMessage(
                        id=f"{payload.thread_id}:{payload.client_message_id}:user",
                        content=sanitized.sanitized_text or f"{payload.action or 'return'} request",
                    )
                ],
                "proposal_input": payload.model_dump(),
                "bound_proposal": None,
                "verdict": None,
                "exchange_candidates": [],
                "human_decision": None,
                "receipt": None,
                "final_reply": "",
                "clarification_turns": int((snap.values or {}).get("clarification_turns") or 0),
                "security_audit": sanitized.audit_summary,
                "error_state": None,
            }
            self._graph.invoke(
                initial_input,
                self._config(payload.thread_id),
                durability="sync",
                version="v2",
            )
            snap_after = self._graph.get_state(self._config(payload.thread_id))
            formatted = self._format_snapshot(
                payload.thread_id, snap_after, security_audit=sanitized.audit_summary
            )
            self.commerce.record_return_receipt(
                payload.thread_id, payload.client_message_id, req_fp, formatted
            )
            return formatted

    async def process_turn(self, user: Any, payload: ReturnTurnRequest) -> dict[str, Any]:
        user_id, _ = _principal_user_id(user)
        return await asyncio.to_thread(self._process_turn_sync, user_id, payload)

    def _resume_decision_sync(
        self,
        reviewer_id: str,
        case_id_or_thread_id: str,
        decision_req: OpsDecisionRequest,
    ) -> dict[str, Any]:
        case_row = self.commerce.get_return_case(case_id_or_thread_id, caller_role="ops_reviewer")
        thread_id = str(case_row["thread_id"])

        hd = HumanReviewDecision(
            proposal_id=decision_req.proposal_id,
            reviewer_id=reviewer_id,
            decision=decision_req.decision,
            override_amount_cents=decision_req.override_amount_cents,
            exchange_product_id=decision_req.exchange_product_id,
            notes=decision_req.notes,
        )

        with self.graph_lock:
            self._ensure_open()
            snap = self._recover_if_needed_unlocked(thread_id)
            if not snap.values:
                raise NotFoundError(f"Checkpoint thread '{thread_id}' not found.")

            if not snap.interrupts:
                bound_raw = snap.values.get("bound_proposal")
                receipt_raw = snap.values.get("receipt")
                if receipt_raw is not None and bound_raw is not None:
                    if hd.proposal_id != bound_raw["proposal_id"]:
                        raise ConflictError(
                            f"Stale proposal_id '{hd.proposal_id}' (completed '{bound_raw['proposal_id']}').",
                            code="stale_proposal_id",
                        )
                    prev_hd = snap.values.get("human_decision")
                    if prev_hd is None:
                        prior_outcome = str((snap.values.get("verdict") or {}).get("outcome") or "")
                        expected_equiv = (
                            "approve"
                            if prior_outcome == "auto_approve"
                            else ("reject" if prior_outcome == "auto_reject" else None)
                        )
                        if expected_equiv is None or hd.decision != expected_equiv or (
                            hd.override_amount_cents is not None
                        ):
                            raise ConflictError(
                                "Conflicting review decision on already-completed proposal.",
                                code="conflicting_decision",
                            )
                    elif (
                        prev_hd.get("decision") != hd.decision
                        or prev_hd.get("override_amount_cents") != hd.override_amount_cents
                        or prev_hd.get("exchange_product_id") != hd.exchange_product_id
                    ):
                        raise ConflictError(
                            "Conflicting review decision on already-completed proposal.",
                            code="conflicting_decision",
                        )
                    formatted = self._format_snapshot(thread_id, snap)
                    formatted["receipt"] = {
                        **formatted["receipt"],
                        "status": "duplicate_noop",
                    }
                    return formatted
                raise ConflictError(
                    f"Case '{case_row['case_id']}' has no active review interrupt.",
                    code="no_active_interrupt",
                )

            intr = snap.interrupts[0]
            intr_payload = dict(intr.value)
            if hd.proposal_id != intr_payload["proposal_id"]:
                raise ConflictError(
                    f"Stale proposal_id '{hd.proposal_id}' (expected '{intr_payload['proposal_id']}').",
                    code="stale_proposal_id",
                )
            if hd.override_amount_cents is not None and hd.override_amount_cents > int(
                intr_payload["remaining_order_cents"]
            ):
                raise PolicyValidationError(
                    f"override_amount_cents={hd.override_amount_cents} exceeds "
                    f"remaining_order_cents={intr_payload['remaining_order_cents']}.",
                    code="exceeds_remaining_balance",
                )

            self._graph.invoke(
                Command(resume={intr.id: hd.model_dump(mode="json")}),
                self._config(thread_id),
                durability="sync",
                version="v2",
            )
            snap_after = self._graph.get_state(self._config(thread_id))
            return self._format_snapshot(thread_id, snap_after)

    async def resume_decision(
        self,
        reviewer: Any,
        case_id: str,
        decision: OpsDecisionRequest,
    ) -> dict[str, Any]:
        reviewer_id, role = _principal_user_id(reviewer)
        if role != "ops_reviewer":
            raise PolicyValidationError("ops_reviewer role required.", code="forbidden")
        return await asyncio.to_thread(self._resume_decision_sync, reviewer_id, case_id, decision)

    def _reload_sync(self) -> dict[str, Any]:
        with self.graph_lock:
            if not self._closed:
                self._ckpt_conn.close()
                self._closed = True
            try:
                self._open_resources()
                self._closed = False
            except Exception as exc:
                self._closed = True
                raise RuntimeUnavailableError(f"Failed to reload returns runtime: {exc}") from exc
            return {
                "reloaded": True,
                "checkpoint_db": str(self.checkpoint_db_path),
            }

    async def reload_runtime(self) -> dict[str, Any]:
        return await asyncio.to_thread(self._reload_sync)

    def close(self) -> None:
        with self.graph_lock:
            if not self._closed:
                self._ckpt_conn.close()
                self._closed = True


__all__ = ["ReturnsRuntime"]

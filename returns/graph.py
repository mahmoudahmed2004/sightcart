"""Deterministic Policy-Gated LangGraph StateGraph with native interrupt() HITL."""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime
from typing import Any, Literal

from langchain_core.messages import AIMessage
from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import interrupt

from commerce import Commerce
from policy_catalog import ACTIVE_POLICY_VERSION
from returns.exchange import recommend_smart_exchanges
from returns.policy_engine import (
    DEFECT_REASONS,
    compute_proposal_fingerprint,
    compute_proposal_id,
    evaluate_return_policy,
    normalize_utc,
)
from returns.schemas import (
    BoundProposal,
    ConflictError,
    ExecutionReceipt,
    HumanReviewDecision,
    HumanReviewPayload,
    PolicyValidationError,
    PolicyVerdict,
    ReturnProposal,
    ReturnsGraphState,
    VisualTriageResult,
)
from vendor.product_reranker.store import StoreEngine

MAX_CLARIFICATION_TURNS = 3

_TRIAGE_PRIORITY = {
    "exact_catalog_photo_warning": 4,
    "visual_sku_mismatch": 3,
    "inconclusive_low_confidence": 2,
    "unavailable": 1,
    "verified_sku_match": 0,
}


def _select_triage_from_evidence(
    evidence_rows: list[dict[str, Any]],
) -> VisualTriageResult | None:
    if not evidence_rows:
        return None
    best = max(
        evidence_rows,
        key=lambda row: _TRIAGE_PRIORITY.get(str(row.get("triage_status", "")), 0),
    )
    return VisualTriageResult(
        status=best["triage_status"],
        purchased_product_id=int(best["purchased_product_id"]),
        purchased_sku_cosine=best.get("purchased_sku_cosine"),
        top1_product_id=best.get("top1_product_id"),
        top1_cosine=best.get("top1_cosine"),
        margin=best.get("margin"),
        exact_catalog_photo_id=best.get("exact_catalog_photo_id"),
        model_version="siglip2",
    )


def build_returns_graph(
    commerce: Commerce,
    store: StoreEngine,
    checkpointer: SqliteSaver,
    *,
    post_commit_test_hook: Callable[[], None] | None = None,
):
    """Build and compile Sightcart's crash-safe HITL returns StateGraph."""

    def prepare_proposal_node(state: ReturnsGraphState) -> dict[str, Any]:
        thread_id = state["thread_id"]
        case_id = state["case_id"]
        msg_id = state["client_message_id"]
        revision = int(state.get("proposal_revision") or 1)
        customer_id = state["authenticated_customer_id"]
        raw_input = dict(state.get("proposal_input") or {})

        order_id = raw_input.get("order_id") or None
        order_snap, _cust, rem_cents = (
            commerce.get_return_evaluation_context(str(order_id), customer_id)
            if order_id
            else (None, None, 0)
        )

        ev_rows = commerce.list_case_evidence(case_id)
        requested_ev_ids = list(raw_input.get("evidence_ids") or [])
        if requested_ev_ids:
            ev_rows = [r for r in ev_rows if r["evidence_id"] in requested_ev_ids] or ev_rows
        visual_triage = _select_triage_from_evidence(ev_rows)
        all_ev_ids = [str(r["evidence_id"]) for r in ev_rows]

        item_ids = list(raw_input.get("item_ids") or [])
        quantities = dict(raw_input.get("quantities") or {})
        if not item_ids and not quantities and order_snap is not None and len(order_snap.items) == 1:
            only_item = order_snap.items[0]
            avail = only_item.quantity - only_item.refunded_qty - only_item.exchanged_qty
            if avail > 0:
                item_ids = [only_item.order_item_id]
                quantities = {only_item.order_item_id: 1}

        reason = str(raw_input.get("reason") or "").strip()
        opened = bool(raw_input.get("opened", False))
        action = raw_input.get("action")
        exch_pid = raw_input.get("exchange_product_id")
        req_cents = raw_input.get("requested_amount_cents")

        prop = ReturnProposal(
            order_id=order_id,
            item_ids=item_ids,
            quantities=quantities,
            action=action,
            reason=reason,
            opened=opened,
            has_photo_evidence=bool(all_ev_ids),
            evidence_ids=all_ev_ids,
            visual_triage=visual_triage,
            exchange_product_id=exch_pid,
            requested_amount_cents=req_cents,
            summary=str(state.get("customer_message") or "").strip(),
        )

        # Compute Smart Exchange candidates when anchor product is resolved
        exchange_candidates: list[dict[str, Any]] = []
        if order_snap is not None and order_snap.items:
            anchor_item = None
            if prop.item_ids:
                first_key = prop.item_ids[0]
                for it in order_snap.items:
                    if it.order_item_id == first_key or str(it.product_id) == str(first_key):
                        anchor_item = it
                        break
            if anchor_item is None:
                anchor_item = order_snap.items[0]
            anchor_prod = store.products.get(anchor_item.product_id)
            if anchor_prod is not None:
                live_stock = commerce.stock()
                is_defect = reason.lower() in DEFECT_REASONS
                opts = recommend_smart_exchanges(
                    store,
                    live_stock,
                    anchor_prod,
                    policy_version=order_snap.policy_version,
                    opened=opened,
                    is_defect=is_defect,
                    limit=3,
                )
                exchange_candidates = [o.model_dump() for o in opts]

        policy_ver = order_snap.policy_version if order_snap is not None else ACTIVE_POLICY_VERSION
        proposal_id = compute_proposal_id(thread_id, msg_id, revision)
        fp = compute_proposal_fingerprint(
            customer_id,
            order_id or "",
            prop.quantities,
            prop.action or "",
            policy_ver,
            0,
            exchange_product_id=exch_pid,
            fee_bps=0,
        )
        bound = BoundProposal(
            proposal_id=proposal_id,
            case_id=case_id,
            thread_id=thread_id,
            client_message_id=msg_id,
            proposal_revision=revision,
            authenticated_customer_id=customer_id,
            policy_version=policy_ver,
            reference_time_iso=state["reference_time_iso"],
            proposal=prop,
            eligible_amount_cents=0,
            fee_bps=0,
            fee_cents=0,
            fee_waived_cents=0,
            exchange_product_id=exch_pid,
            order_total_cents=order_snap.total_cents if order_snap else 0,
            remaining_order_cents=rem_cents,
            fingerprint_sha256=fp,
        )
        return {
            "bound_proposal": bound.model_dump(),
            "exchange_candidates": exchange_candidates,
            "error_state": None,
        }

    def evaluate_policy_node(state: ReturnsGraphState) -> dict[str, Any]:
        bound = BoundProposal.model_validate(state["bound_proposal"])
        prop = bound.proposal
        order_snap, cust_snap, rem_cents = (
            commerce.get_return_evaluation_context(prop.order_id or "", bound.authenticated_customer_id)
            if prop.order_id
            else (None, None, 0)
        )
        ref_dt = normalize_utc(datetime.fromisoformat(bound.reference_time_iso))
        verdict = evaluate_return_policy(
            prop,
            order_snap,
            cust_snap,
            ref_dt,
            authenticated_customer_id=bound.authenticated_customer_id,
            remaining_order_cents=rem_cents,
        )

        clarification_turns = int(state.get("clarification_turns") or 0)
        error_state: str | None = None
        if verdict.outcome == "request_customer_info":
            clarification_turns += 1
            if clarification_turns > MAX_CLARIFICATION_TURNS:
                error_state = "max_clarification_turns_exceeded"

        fp = compute_proposal_fingerprint(
            bound.authenticated_customer_id,
            prop.order_id or "",
            prop.quantities,
            prop.action or "",
            verdict.policy_version,
            verdict.eligible_amount_cents,
            exchange_product_id=bound.exchange_product_id,
            fee_bps=verdict.fee_bps,
        )
        updated_bound = bound.model_copy(
            update={
                "policy_version": verdict.policy_version,
                "eligible_amount_cents": verdict.eligible_amount_cents,
                "fee_bps": verdict.fee_bps,
                "fee_cents": verdict.fee_cents,
                "fee_waived_cents": verdict.fee_waived_cents,
                "order_total_cents": order_snap.total_cents if order_snap else 0,
                "remaining_order_cents": rem_cents,
                "fingerprint_sha256": fp,
            }
        )

        if order_snap is not None:
            case_status = (
                "clarification_limit"
                if error_state == "max_clarification_turns_exceeded"
                else verdict.outcome
            )
            commerce.upsert_return_case(
                case_id=bound.case_id,
                thread_id=bound.thread_id,
                order_id=order_snap.order_id,
                user_id=bound.authenticated_customer_id,
                policy_version=verdict.policy_version,
                action=prop.action or "return",
                reason=prop.reason,
                opened=prop.opened,
                status=case_status,
                active_proposal_id=updated_bound.proposal_id,
                active_proposal_json=updated_bound.model_dump_json(),
            )

        return {
            "bound_proposal": updated_bound.model_dump(),
            "verdict": verdict.model_dump(),
            "clarification_turns": clarification_turns,
            "error_state": error_state,
        }

    def route_after_policy(
        state: ReturnsGraphState,
    ) -> Literal["commit_decision_node", "human_review_node", "respond_node"]:
        if state.get("error_state"):
            return "respond_node"
        verdict = PolicyVerdict.model_validate(state["verdict"])
        if verdict.outcome in ("auto_approve", "auto_reject"):
            return "commit_decision_node"
        if verdict.outcome == "needs_human_review":
            return "human_review_node"
        return "respond_node"

    def human_review_node(state: ReturnsGraphState) -> dict[str, Any]:
        # Pure HITL checkpoint: zero DB writes and zero vision/LLM calls (safe under LangGraph replay)
        bound = BoundProposal.model_validate(state["bound_proposal"])
        verdict = PolicyVerdict.model_validate(state["verdict"])
        payload = HumanReviewPayload(
            proposal_id=bound.proposal_id,
            case_id=bound.case_id,
            thread_id=bound.thread_id,
            order_id=bound.proposal.order_id or "",
            customer_id=bound.authenticated_customer_id,
            policy_version=verdict.policy_version,
            action=bound.proposal.action or "",
            exchange_product_id=bound.exchange_product_id,
            eligible_amount_cents=verdict.eligible_amount_cents,
            fee_bps=verdict.fee_bps,
            fee_cents=verdict.fee_cents,
            fee_waived_cents=verdict.fee_waived_cents,
            remaining_order_cents=bound.remaining_order_cents,
            reason_code=verdict.reason_code,
            triggered_rules=verdict.triggered_rules,
            visual_triage=bound.proposal.visual_triage,
            summary=bound.proposal.summary,
        )
        raw_decision = interrupt(payload.model_dump())
        decision = HumanReviewDecision.model_validate(raw_decision)
        if decision.proposal_id != bound.proposal_id:
            raise ConflictError(
                f"Stale proposal_id '{decision.proposal_id}' (expected '{bound.proposal_id}').",
                code="stale_proposal_id",
            )
        if (
            decision.override_amount_cents is not None
            and decision.override_amount_cents > bound.remaining_order_cents
        ):
            raise PolicyValidationError(
                f"override_amount_cents={decision.override_amount_cents} exceeds "
                f"remaining_order_cents={bound.remaining_order_cents}.",
                code="exceeds_remaining_balance",
            )
        return {"human_decision": decision.model_dump()}

    def commit_decision_node(state: ReturnsGraphState) -> dict[str, Any]:
        bound = BoundProposal.model_validate(state["bound_proposal"])
        verdict = PolicyVerdict.model_validate(state["verdict"])
        raw_hd = state.get("human_decision")
        human_decision = HumanReviewDecision.model_validate(raw_hd) if raw_hd else None
        result = commerce.commit_return_decision(bound, verdict, human_decision)
        if post_commit_test_hook is not None and not result.replayed:
            post_commit_test_hook()
        return {"receipt": result.receipt.model_dump()}

    def respond_node(state: ReturnsGraphState) -> dict[str, Any]:
        thread_id = state["thread_id"]
        msg_id = state["client_message_id"]
        error_state = state.get("error_state")
        receipt_raw = state.get("receipt")
        verdict_raw = state.get("verdict")

        if receipt_raw is not None:
            receipt = ExecutionReceipt.model_validate(receipt_raw)
            if receipt.status in ("executed", "duplicate_noop"):
                if receipt.exchange_order_id:
                    reply = (
                        f"Exchange approved ({receipt.status}) for order {receipt.order_id}. "
                        f"Replacement order {receipt.exchange_order_id} created."
                    )
                else:
                    reply = (
                        f"Return settled ({receipt.status}) for order {receipt.order_id}: "
                        f"${receipt.amount_cents / 100:.2f} (decision {receipt.decision_id})."
                    )
            elif receipt.status == "rejected_recorded":
                reply = (
                    f"Return request for order {receipt.order_id} was rejected "
                    f"(decision {receipt.decision_id})."
                )
            else:
                reply = (
                    f"Reviewer requested additional details for order {receipt.order_id} "
                    f"(decision {receipt.decision_id})."
                )
        elif error_state == "max_clarification_turns_exceeded":
            reply = (
                "Maximum clarification turns reached. Please review your order details or contact "
                "Sightcart Operations Support with your order ID."
            )
        elif verdict_raw is not None:
            verdict = PolicyVerdict.model_validate(verdict_raw)
            reply = verdict.explanation
        else:
            reply = state.get("final_reply") or "Please select an order, items, and return action."

        return {
            "final_reply": reply,
            "messages": [AIMessage(id=f"{thread_id}:{msg_id}:final", content=reply)],
        }

    builder = StateGraph(ReturnsGraphState)
    builder.add_node("prepare_proposal_node", prepare_proposal_node)
    builder.add_node("evaluate_policy_node", evaluate_policy_node)
    builder.add_node("human_review_node", human_review_node)
    builder.add_node("commit_decision_node", commit_decision_node)
    builder.add_node("respond_node", respond_node)

    builder.add_edge(START, "prepare_proposal_node")
    builder.add_edge("prepare_proposal_node", "evaluate_policy_node")
    builder.add_conditional_edges("evaluate_policy_node", route_after_policy)
    builder.add_edge("human_review_node", "commit_decision_node")
    builder.add_edge("commit_decision_node", "respond_node")
    builder.add_edge("respond_node", END)

    return builder.compile(checkpointer=checkpointer)


__all__ = ["MAX_CLARIFICATION_TURNS", "build_returns_graph"]

"""Pure deterministic version-aware return policy engine consuming policy_catalog.py."""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime, timedelta

from policy_catalog import (
    ACTIVE_POLICY_VERSION,
    PolicyVersion,
    parse_utc_iso,
    policy_spec,
    rule_for_item,
)
from returns.schemas import (
    CustomerSnapshot,
    HumanReviewDecision,
    OrderItemSnapshot,
    OrderSnapshot,
    PolicyVerdict,
    ReturnProposal,
)

DEFECT_REASONS = frozenset({"defective", "damaged_in_transit"})


def normalize_utc(dt: datetime) -> datetime:
    """Validate that dt is timezone-aware and normalize it to UTC."""
    if dt.tzinfo is None or dt.utcoffset() is None:
        raise ValueError("reference_time must be a timezone-aware UTC datetime")
    return dt.astimezone(UTC)


def compute_proposal_id(
    thread_id: str,
    client_message_id: str,
    proposal_revision: int = 1,
) -> str:
    """Compute immutable SHA-256 proposal/commit idempotency key for a turn."""
    canonical = json.dumps(
        ["proposal-v2", thread_id, client_message_id, int(proposal_revision)],
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def compute_proposal_fingerprint(
    authenticated_customer_id: str,
    order_id: str,
    quantities: dict[str, int],
    action: str,
    policy_version: str,
    eligible_amount_cents: int,
    *,
    exchange_product_id: int | None = None,
    fee_bps: int = 0,
    human_decision: HumanReviewDecision | None = None,
) -> str:
    """Compute deterministic fingerprint over authoritative proposal and reviewer decision terms."""
    normalized_lines = sorted((str(k), int(v)) for k, v in quantities.items())
    decision_part: dict[str, object] | None = None
    if human_decision is not None:
        decision_part = {
            "decision": human_decision.decision,
            "override_amount_cents": human_decision.override_amount_cents,
            "exchange_product_id": human_decision.exchange_product_id,
        }
    payload = {
        "customer_id": authenticated_customer_id,
        "order_id": order_id,
        "lines": normalized_lines,
        "action": action,
        "policy_version": policy_version,
        "exchange_product_id": exchange_product_id,
        "eligible_amount_cents": eligible_amount_cents,
        "fee_bps": fee_bps,
        "human_decision": decision_part,
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _verdict(
    outcome: str,
    reason_code: str,
    explanation: str,
    *,
    policy_version: PolicyVersion,
    eligible_amount_cents: int = 0,
    fee_bps: int = 0,
    fee_cents: int = 0,
    fee_waived_cents: int = 0,
    triggered_rules: list[str] | None = None,
) -> PolicyVerdict:
    return PolicyVerdict(
        outcome=outcome,  # type: ignore[arg-type]
        reason_code=reason_code,
        explanation=explanation,
        eligible_amount_cents=eligible_amount_cents,
        fee_bps=fee_bps,
        fee_cents=fee_cents,
        fee_waived_cents=fee_waived_cents,
        policy_version=policy_version,
        triggered_rules=triggered_rules or [reason_code],
    )


def _resolve_order_item(order: OrderSnapshot, item_key: str) -> OrderItemSnapshot | None:
    for item in order.items:
        if item.order_item_id == item_key:
            return item
    matches = [item for item in order.items if str(item.product_id) == str(item_key)]
    return matches[0] if len(matches) == 1 else None


def evaluate_return_policy(
    proposal: ReturnProposal,
    order: OrderSnapshot | None,
    customer: CustomerSnapshot | None,
    reference_time: datetime,
    *,
    authenticated_customer_id: str,
    remaining_order_cents: int | None = None,
) -> PolicyVerdict:
    """Evaluate a ReturnProposal deterministically following strict 7-step FR-3.2 precedence."""
    ref_utc = normalize_utc(reference_time)
    version: PolicyVersion = order.policy_version if order is not None else ACTIVE_POLICY_VERSION
    spec = policy_spec(version)

    # 1. Incomplete proposal -> clarify
    if (
        proposal.missing_fields
        or not proposal.order_id
        or not proposal.action
        or (proposal.action != "cancel" and not proposal.item_ids)
    ):
        return _verdict(
            "request_customer_info",
            "missing_required_fields",
            "Please provide the order ID, action, and item(s) you want help with.",
            policy_version=version,
        )

    # 2. Order existence, caller ownership, status & item line quantities
    if order is None or customer is None or order.customer_id != authenticated_customer_id:
        return _verdict(
            "auto_reject",
            "order_or_item_not_found",
            "Order was not found for the authenticated customer.",
            policy_version=version,
        )

    if order.status in ("cancelled", "expired", "refunded"):
        return _verdict(
            "auto_reject",
            f"order_already_{order.status}",
            f"Order {order.order_id} is already {order.status}.",
            policy_version=version,
        )

    if order.delivered_at_iso is not None:
        delivered_at = parse_utc_iso(order.delivered_at_iso)
        if delivered_at > ref_utc:
            return _verdict(
                "auto_reject",
                "invalid_delivery_timestamp",
                "Order delivery timestamp is later than the current evaluation time.",
                policy_version=version,
            )
    else:
        delivered_at = None

    selected_items: list[tuple[OrderItemSnapshot, int]] = []
    if proposal.action == "cancel" and not proposal.item_ids:
        selected_items = [(item, item.quantity) for item in order.items]
    else:
        for item_key in proposal.item_ids:
            item = _resolve_order_item(order, item_key)
            if item is None:
                return _verdict(
                    "auto_reject",
                    "order_or_item_not_found",
                    f"Item {item_key} does not belong to order {order.order_id}.",
                    policy_version=version,
                )
            qty = proposal.quantities.get(item_key, 0)
            available = item.quantity - item.refunded_qty - item.exchanged_qty
            if available <= 0:
                return _verdict(
                    "auto_reject",
                    "already_refunded",
                    f"Item {item.order_item_id} has no remaining refundable or exchangeable units.",
                    policy_version=version,
                )
            if qty <= 0 or qty > available:
                return _verdict(
                    "auto_reject",
                    "invalid_quantity",
                    f"Requested qty {qty} exceeds remaining {available} unit(s) for {item.order_item_id}.",
                    policy_version=version,
                )
            selected_items.append((item, qty))

    # 3. Order status & action semantics
    if order.status == "pending":
        if proposal.action == "cancel":
            return _verdict(
                "auto_approve",
                "pending_order_cancel",
                f"Pending order {order.order_id} approved for cancellation.",
                policy_version=version,
                eligible_amount_cents=0,
            )
        return _verdict(
            "request_customer_info",
            "pending_order_cancel_only",
            f"Order {order.order_id} is still pending; only cancellation is available.",
            policy_version=version,
        )

    if order.status == "paid":
        return _verdict(
            "request_customer_info",
            "order_not_delivered_yet",
            (
                f"Order {order.order_id} is paid and awaiting shipment; "
                "use pre-shipment refund or wait for delivery."
            ),
            policy_version=version,
        )

    if order.status == "shipped":
        return _verdict(
            "request_customer_info",
            "order_in_transit",
            f"Order {order.order_id} is currently in transit and cannot be returned yet.",
            policy_version=version,
        )

    if delivered_at is None:
        return _verdict(
            "auto_reject",
            "invalid_delivery_timestamp",
            "Delivered order is missing a delivery timestamp.",
            policy_version=version,
        )

    if proposal.action == "cancel":
        return _verdict(
            "auto_reject",
            "delivered_order_cannot_cancel",
            f"Delivered order {order.order_id} cannot be cancelled; request a return or exchange instead.",
            policy_version=version,
        )

    # 4. Hard denials & window checks via PolicyCatalog (v1.0 / v2.0 across 13 collections)
    age = ref_utc - delivered_at
    reason_norm = proposal.reason.strip().lower()
    is_defect = reason_norm in DEFECT_REASONS

    item_rules = []
    goodwill_triggered = False
    for item, qty in selected_items:
        rule = rule_for_item(
            version,
            item.collection,
            opened=proposal.opened,
            is_defect=is_defect,
            tags=item.tags,
            kind=item.kind,
        )
        if not rule.returnable:
            reject_code = rule.auto_reject_reason or "item_not_returnable"
            return _verdict(
                "auto_reject",
                reject_code,
                rule.summary,
                policy_version=version,
                triggered_rules=[reject_code, rule.fact_id],
            )

        if age > timedelta(days=rule.goodwill_days):
            if rule.tier == "electronics":
                code = "electronics_window_expired"
            elif rule.tier == "consumable":
                code = "consumable_window_expired"
            else:
                code = "return_window_expired"
            return _verdict(
                "auto_reject",
                code,
                (
                    f"Return window of {rule.window_days} days "
                    f"(max {rule.goodwill_days}d goodwill) has expired under {version}."
                ),
                policy_version=version,
                triggered_rules=[code, rule.fact_id],
            )
        if age > timedelta(days=rule.window_days):
            goodwill_triggered = True
        item_rules.append((item, qty, rule))

    # 5. Evidence gate
    has_evidence = proposal.has_photo_evidence or bool(proposal.evidence_ids)
    if is_defect and not has_evidence:
        return _verdict(
            "request_customer_info",
            "missing_photo_evidence",
            (
                "Please upload photo evidence of the defect or transit damage "
                "so we can verify the SKU and proceed."
            ),
            policy_version=version,
        )

    # 6. Eligible amount & restocking fee computation
    order_ceiling = order.total_cents if remaining_order_cents is None else max(0, remaining_order_cents)
    fee_bps = 0
    fee_cents = 0
    fee_waived_cents = 0

    if proposal.action == "refund_compensation":
        if order.compensation_issued:
            return _verdict(
                "auto_reject",
                "compensation_already_issued",
                f"Order {order.order_id} has already received courtesy compensation.",
                policy_version=version,
            )
        requested_comp = (
            proposal.requested_amount_cents
            if proposal.requested_amount_cents is not None
            else min(spec.courtesy_credit_cap_cents, order_ceiling)
        )
        eligible_amount_cents = min(requested_comp, order_ceiling)
    elif proposal.action == "exchange":
        eligible_amount_cents = 0
        for item, qty, rule in item_rules:
            if rule.exchange_waives_restocking_fee and rule.restocking_fee_bps > 0:
                fee_waived_cents += (item.unit_price_cents * qty * rule.restocking_fee_bps) // 10_000
    else:  # return
        gross_cents = sum(item.unit_price_cents * qty for item, qty, _ in item_rules)
        for item, qty, rule in item_rules:
            if rule.restocking_fee_bps > 0:
                fee_bps = max(fee_bps, rule.restocking_fee_bps)
                fee_cents += (item.unit_price_cents * qty * rule.restocking_fee_bps) // 10_000
        net_cents = max(0, gross_cents - fee_cents)
        eligible_amount_cents = min(net_cents, order_ceiling)

    # 7. HITL escalation triggers
    triggers: list[str] = []
    if order.payment_method_status != "active":
        triggers.append("inactive_payment_method")
    if goodwill_triggered:
        triggers.append("goodwill_window_exception")
    if eligible_amount_cents > spec.auto_refund_cap_cents:
        triggers.append("high_value_refund")
    if customer.prior_returns_90d >= spec.frequent_return_threshold_90d:
        triggers.append("high_return_frequency")
    if proposal.action == "refund_compensation" and eligible_amount_cents > spec.courtesy_credit_cap_cents:
        triggers.append("courtesy_credit_limit")

    triage = proposal.visual_triage
    if triage is not None:
        if triage.status == "exact_catalog_photo_warning":
            triggers.append("exact_catalog_photo_warning")
        elif triage.status == "visual_sku_mismatch":
            triggers.append("visual_sku_mismatch")
        elif triage.status == "inconclusive_low_confidence":
            triggers.append("inconclusive_low_confidence")
        elif triage.status == "unavailable" and is_defect:
            triggers.append("visual_verification_unavailable")

    if triggers:
        return _verdict(
            "needs_human_review",
            triggers[0],
            f"Escalated to human review due to: {', '.join(triggers)}.",
            policy_version=version,
            eligible_amount_cents=eligible_amount_cents,
            fee_bps=fee_bps,
            fee_cents=fee_cents,
            fee_waived_cents=fee_waived_cents,
            triggered_rules=triggers,
        )

    return _verdict(
        "auto_approve",
        "within_policy",
        f"Approved automatically under policy {version}.",
        policy_version=version,
        eligible_amount_cents=eligible_amount_cents,
        fee_bps=fee_bps,
        fee_cents=fee_cents,
        fee_waived_cents=fee_waived_cents,
        triggered_rules=["within_policy"],
    )


__all__ = [
    "DEFECT_REASONS",
    "compute_proposal_fingerprint",
    "compute_proposal_id",
    "evaluate_return_policy",
    "normalize_utc",
]

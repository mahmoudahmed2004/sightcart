"""Boundary tests for strict returns schemas and v1.0/v2.0 13-collection policy engine."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from pydantic import ValidationError

from returns.policy_engine import (
    compute_proposal_fingerprint,
    compute_proposal_id,
    evaluate_return_policy,
)
from returns.schemas import (
    CustomerSnapshot,
    HumanReviewDecision,
    OrderItemSnapshot,
    OrderSnapshot,
    ReturnProposal,
    VisualTriageResult,
)

REF_TIME = datetime(2026, 12, 1, 12, 0, 0, tzinfo=UTC)


def _customer(**overrides) -> CustomerSnapshot:
    base = {
        "customer_id": "user-ava-demo",
        "name": "Ava Lin",
        "email": "ava@sightcart.demo",
        "prior_returns_90d": 0,
    }
    base.update(overrides)
    return CustomerSnapshot(**base)


def _order(
    *,
    collection: str = "audio",
    policy_tier: str = "electronics",
    policy_version: str = "v2.0",
    unit_price_cents: int = 10_000,
    quantity: int = 1,
    days_ago: int = 10,
    status: str = "delivered",
    payment_method_status: str = "active",
    tags: list[str] | None = None,
    kind: str = "headphones",
) -> OrderSnapshot:
    delivered = (REF_TIME - timedelta(days=days_ago)).isoformat() if status == "delivered" else None
    return OrderSnapshot(
        order_id="ord-1",
        customer_id="user-ava-demo",
        status=status,  # type: ignore[arg-type]
        policy_version=policy_version,  # type: ignore[arg-type]
        created_at_iso="2026-10-15T10:00:00Z" if policy_version == "v1.0" else "2026-11-15T10:00:00Z",
        delivered_at_iso=delivered,
        payment_method_status=payment_method_status,  # type: ignore[arg-type]
        total_cents=unit_price_cents * quantity,
        compensation_issued=False,
        items=[
            OrderItemSnapshot(
                order_item_id="ord-1:1",
                order_id="ord-1",
                product_id=101,
                title="Studio Headphones",
                collection=collection,
                policy_tier=policy_tier,
                tags=tags or [],
                kind=kind,
                quantity=quantity,
                refunded_qty=0,
                exchanged_qty=0,
                unit_price_cents=unit_price_cents,
            )
        ],
    )


def test_pydantic_rejects_bool_on_int_cent_and_quantity_fields():
    with pytest.raises(ValidationError):
        ReturnProposal(order_id="ord-1", item_ids=["ord-1:1"], quantities={"ord-1:1": True}, action="return")

    with pytest.raises(ValidationError):
        ReturnProposal(
            order_id="ord-1",
            item_ids=["ord-1:1"],
            quantities={"ord-1:1": 1},
            action="refund_compensation",
            requested_amount_cents=True,
        )

    with pytest.raises(ValidationError):
        HumanReviewDecision(
            proposal_id="p1",
            reviewer_id="ops-1",
            decision="approve",
            override_amount_cents=False,
        )

    with pytest.raises(ValidationError):
        CustomerSnapshot(
            customer_id="u1",
            name="Test",
            email="t@example.com",
            prior_returns_90d=True,
        )


def test_v1_vs_v2_electronics_window_fee_exchange_waiver_and_caps():
    cust = _customer()

    # v1.0 opened audio at day 20, $180 -> 30d window, 0 fee, $200 cap -> auto_approve
    v1_order = _order(collection="audio", policy_version="v1.0", unit_price_cents=18_000, days_ago=20)
    prop = ReturnProposal(
        order_id="ord-1",
        item_ids=["ord-1:1"],
        quantities={"ord-1:1": 1},
        action="return",
        reason="changed_mind",
        opened=True,
    )
    verdict_v1 = evaluate_return_policy(
        prop, v1_order, cust, REF_TIME, authenticated_customer_id="user-ava-demo"
    )
    assert verdict_v1.outcome == "auto_approve"
    assert verdict_v1.fee_bps == 0
    assert verdict_v1.fee_cents == 0
    assert verdict_v1.eligible_amount_cents == 18_000
    assert verdict_v1.policy_version == "v1.0"

    # v2.0 opened non-defective audio at day 10, $100 -> 1000 bps fee ($10), $90 net -> auto_approve
    v2_order = _order(collection="audio", policy_version="v2.0", unit_price_cents=10_000, days_ago=10)
    verdict_v2_cash = evaluate_return_policy(
        prop, v2_order, cust, REF_TIME, authenticated_customer_id="user-ava-demo"
    )
    assert verdict_v2_cash.outcome == "auto_approve"
    assert verdict_v2_cash.fee_bps == 1000
    assert verdict_v2_cash.fee_cents == 1_000
    assert verdict_v2_cash.eligible_amount_cents == 9_000

    # v2.0 Smart Exchange waives 1000 bps fee to 0 bps and highlights fee_waived_cents=1000
    ex_prop = prop.model_copy(update={"action": "exchange", "exchange_product_id": 202})
    verdict_v2_ex = evaluate_return_policy(
        ex_prop, v2_order, cust, REF_TIME, authenticated_customer_id="user-ava-demo"
    )
    assert verdict_v2_ex.outcome == "auto_approve"
    assert verdict_v2_ex.fee_bps == 0
    assert verdict_v2_ex.fee_cents == 0
    assert verdict_v2_ex.fee_waived_cents == 1_000

    # v2.0 opened audio at day 18 (>15d, <=22d goodwill) -> needs_human_review (goodwill_window_exception)
    v2_goodwill = _order(collection="audio", policy_version="v2.0", unit_price_cents=10_000, days_ago=18)
    verdict_gw = evaluate_return_policy(
        prop, v2_goodwill, cust, REF_TIME, authenticated_customer_id="user-ava-demo"
    )
    assert verdict_gw.outcome == "needs_human_review"
    assert "goodwill_window_exception" in verdict_gw.triggered_rules

    # v2.0 $180 cash return (> $150 cap) -> needs_human_review (high_value_refund)
    v2_high = _order(collection="audio", policy_version="v2.0", unit_price_cents=18_000, days_ago=5)
    verdict_hv = evaluate_return_policy(
        prop, v2_high, cust, REF_TIME, authenticated_customer_id="user-ava-demo"
    )
    assert verdict_hv.outcome == "needs_human_review"
    assert "high_value_refund" in verdict_hv.triggered_rules


def test_pantry_opened_beauty_gift_card_and_expired_windows_auto_reject():
    cust = _customer()

    # Opened beauty -> auto_reject
    beauty_ord = _order(collection="beauty", policy_tier="personal_care", days_ago=5)
    opened_prop = ReturnProposal(
        order_id="ord-1",
        item_ids=["ord-1:1"],
        quantities={"ord-1:1": 1},
        action="return",
        reason="changed_mind",
        opened=True,
    )
    assert (
        evaluate_return_policy(
            opened_prop, beauty_ord, cust, REF_TIME, authenticated_customer_id="user-ava-demo"
        ).reason_code
        == "opened_personal_care"
    )

    # Non-defective pantry -> auto_reject
    pantry_ord = _order(collection="pantry", policy_tier="consumable", policy_version="v2.0", days_ago=3)
    sealed_prop = ReturnProposal(
        order_id="ord-1",
        item_ids=["ord-1:1"],
        quantities={"ord-1:1": 1},
        action="return",
        reason="changed_mind",
        opened=False,
    )
    assert (
        evaluate_return_policy(
            sealed_prop, pantry_ord, cust, REF_TIME, authenticated_customer_id="user-ava-demo"
        ).reason_code
        == "non_defective_consumable"
    )

    # Defective pantry at day 10: allowed in v1.0 (14d), rejected in v2.0 (7d)
    defect_prop = ReturnProposal(
        order_id="ord-1",
        item_ids=["ord-1:1"],
        quantities={"ord-1:1": 1},
        action="return",
        reason="defective",
        has_photo_evidence=True,
    )
    pantry_v1 = _order(collection="pantry", policy_tier="consumable", policy_version="v1.0", days_ago=10)
    pantry_v2 = _order(collection="pantry", policy_tier="consumable", policy_version="v2.0", days_ago=10)
    assert (
        evaluate_return_policy(
            defect_prop, pantry_v1, cust, REF_TIME, authenticated_customer_id="user-ava-demo"
        ).outcome
        == "auto_approve"
    )
    assert (
        evaluate_return_policy(
            defect_prop, pantry_v2, cust, REF_TIME, authenticated_customer_id="user-ava-demo"
        ).outcome
        == "auto_reject"
    )

    # Gift card -> auto_reject
    gc_ord = _order(
        collection="accessories", policy_tier="gift_card", tags=["gift_card"], kind="gift-card", days_ago=1
    )
    assert (
        evaluate_return_policy(
            sealed_prop, gc_ord, cust, REF_TIME, authenticated_customer_id="user-ava-demo"
        ).reason_code
        == "non_returnable_gift_card"
    )


def test_hitl_triggers_missing_photo_and_naive_datetime_rejection():
    ord_ok = _order(collection="workspace", policy_tier="standard", unit_price_cents=5_000, days_ago=5)
    prop = ReturnProposal(
        order_id="ord-1",
        item_ids=["ord-1:1"],
        quantities={"ord-1:1": 1},
        action="return",
        reason="defective",
        has_photo_evidence=False,
    )
    # Missing defect photo -> request_customer_info
    v_missing = evaluate_return_policy(
        prop, ord_ok, _customer(), REF_TIME, authenticated_customer_id="user-ava-demo"
    )
    assert v_missing.outcome == "request_customer_info"
    assert v_missing.reason_code == "missing_photo_evidence"

    # Frequent returner >= 3 -> needs_human_review
    prop_with_photo = prop.model_copy(update={"has_photo_evidence": True})
    v_freq = evaluate_return_policy(
        prop_with_photo,
        ord_ok,
        _customer(prior_returns_90d=3),
        REF_TIME,
        authenticated_customer_id="user-ava-demo",
    )
    assert v_freq.outcome == "needs_human_review"
    assert "high_return_frequency" in v_freq.triggered_rules

    # Expired card -> needs_human_review
    ord_exp_card = _order(
        collection="workspace",
        policy_tier="standard",
        unit_price_cents=5_000,
        payment_method_status="expired",
    )
    v_card = evaluate_return_policy(
        prop_with_photo, ord_exp_card, _customer(), REF_TIME, authenticated_customer_id="user-ava-demo"
    )
    assert v_card.outcome == "needs_human_review"
    assert "inactive_payment_method" in v_card.triggered_rules

    # Spoofed catalog photo warning -> needs_human_review
    triage_spoof = VisualTriageResult(
        status="exact_catalog_photo_warning",
        purchased_product_id=101,
        purchased_sku_cosine=0.99,
        top1_product_id=101,
        top1_cosine=0.99,
        margin=0.0,
        exact_catalog_photo_id=101,
    )
    prop_spoof = prop_with_photo.model_copy(update={"visual_triage": triage_spoof})
    v_spoof = evaluate_return_policy(
        prop_spoof, ord_ok, _customer(), REF_TIME, authenticated_customer_id="user-ava-demo"
    )
    assert v_spoof.outcome == "needs_human_review"
    assert "exact_catalog_photo_warning" in v_spoof.triggered_rules

    # Naive datetime rejected
    with pytest.raises(ValueError, match="timezone-aware"):
        evaluate_return_policy(
            prop_with_photo,
            ord_ok,
            _customer(),
            datetime(2026, 12, 1, 12, 0, 0),
            authenticated_customer_id="user-ava-demo",
        )


def test_proposal_id_and_fingerprint_include_human_decision_and_exchange_sku():
    pid1 = compute_proposal_id("thr-1", "msg-1", 1)
    pid2 = compute_proposal_id("thr-1", "msg-1", 2)
    assert pid1 != pid2

    fp_approve = compute_proposal_fingerprint(
        "u1",
        "ord-1",
        {"ord-1:1": 1},
        "exchange",
        "v2.0",
        0,
        exchange_product_id=202,
        fee_bps=0,
        human_decision=HumanReviewDecision(proposal_id=pid1, reviewer_id="ops-1", decision="approve"),
    )
    fp_reject = compute_proposal_fingerprint(
        "u1",
        "ord-1",
        {"ord-1:1": 1},
        "exchange",
        "v2.0",
        0,
        exchange_product_id=202,
        fee_bps=0,
        human_decision=HumanReviewDecision(proposal_id=pid1, reviewer_id="ops-1", decision="reject"),
    )
    assert fp_approve != fp_reject

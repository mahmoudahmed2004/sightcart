"""Tests for PairRankers.similar Smart Exchange and atomic Commerce settlement/quarantine."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from threading import Lock
from uuid import uuid4

import pytest

from auth import hash_password
from commerce import Commerce, compute_cart_hash, epoch_to_iso
from policy_catalog import collection_to_tier
from returns.exchange import recommend_smart_exchanges
from returns.policy_engine import (
    compute_proposal_fingerprint,
    compute_proposal_id,
    evaluate_return_policy,
)
from returns.schemas import (
    BoundProposal,
    ConflictError,
    HumanReviewDecision,
    ReturnProposal,
)
from vendor.product_reranker.model import Ranker
from vendor.product_reranker.relations import PairRankers
from vendor.product_reranker.store import StoreEngine

ROOT = Path(__file__).resolve().parent.parent
ARTIFACTS = ROOT / "artifacts"


@pytest.fixture(scope="module")
def store_engine():
    engine = StoreEngine(
        ROOT / "data/catalog.json",
        ARTIFACTS / "text-index",
        ARTIFACTS / "text-models",
        Ranker.load(ROOT / "models"),
        Lock(),
        PairRankers.load(ROOT / "models"),
    )
    try:
        yield engine
    finally:
        engine.close()


def _seed_user_and_delivered_order(
    commerce: Commerce,
    *,
    user_id: str = "user-test-1",
    order_id: str = "ord-test-1",
    product,
    quantity: int = 1,
    policy_version: str = "v2.0",
) -> None:
    now_iso = epoch_to_iso(commerce.now_fn())
    pw = hash_password("Password!2026")
    prod_dict = product.model_dump()
    lines = [{"product": prod_dict, "quantity": quantity}]
    total = int(product.price_cents) * quantity
    cart_hash = compute_cart_hash([(int(product.id), quantity, int(product.price_cents))])
    with commerce.transaction() as db:
        db.execute(
            "INSERT OR IGNORE INTO users (user_id, email, name, password_hash, role, "
            "prior_returns_90d, created_at) VALUES (?,?,?,?,?,?,?)",
            (user_id, f"{user_id}@example.com", "Test User", pw, "customer", 0, now_iso),
        )
        db.execute(
            """
            INSERT INTO orders (
                id, owner, checkout_scope, request_id, cart_hash, status, total, lines, expires,
                policy_version, payment_method_status, compensation_issued, shipping_address_json,
                created_at_iso, shipped_at_iso, delivered_at_iso, parent_exchange_case_id
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                order_id,
                f"user:{user_id}",
                f"user:{user_id}",
                f"req-{uuid4().hex[:8]}",
                cart_hash,
                "delivered",
                total,
                json.dumps(lines),
                9999999999.0,
                policy_version,
                "active",
                0,
                None,
                "2026-11-15T10:00:00Z",
                "2026-11-16T10:00:00Z",
                "2026-11-17T10:00:00Z",
                None,
            ),
        )
        db.execute(
            """
            INSERT INTO order_items (
                order_item_id, order_id, product_id, quantity, unit_price_cents,
                refunded_qty, exchanged_qty, collection, policy_tier, product_snapshot_json
            ) VALUES (?,?,?,?,?,0,0,?,?,?)
            """,
            (
                f"{order_id}:1",
                order_id,
                int(product.id),
                quantity,
                int(product.price_cents),
                product.collection,
                collection_to_tier(product.collection, tags=product.tags, kind=product.kind),
                json.dumps(prod_dict),
            ),
        )


def test_smart_exchange_filters_live_stock_and_highlights_v2_fee_waiver(store_engine, tmp_path):
    audio_prods = [p for p in store_engine.products.values() if p.collection == "audio" and p.stock > 0]
    anchor = audio_prods[0]
    live_stock = {p.id: p.stock for p in store_engine.products.values()}

    options = recommend_smart_exchanges(
        store_engine,
        live_stock,
        anchor,
        policy_version="v2.0",
        opened=True,
        is_defect=False,
        limit=3,
    )
    assert len(options) >= 1
    expected_waiver = (anchor.price_cents * 1000) // 10_000
    for opt in options:
        assert opt.product_id != anchor.id
        assert opt.stock > 0
        assert int(anchor.price_cents * 0.50) <= opt.price_cents <= int(anchor.price_cents * 1.35)
        assert opt.fee_waived_cents == expected_waiver
        assert "open-box fee" in opt.compatibility_note.lower()

    # Zero out top candidate in live_stock -> excluded immediately on next recommendation
    top_id = options[0].product_id
    live_stock[top_id] = 0
    options_after = recommend_smart_exchanges(
        store_engine,
        live_stock,
        anchor,
        policy_version="v2.0",
        opened=True,
        is_defect=False,
        limit=3,
    )
    assert all(o.product_id != top_id for o in options_after)


def test_concurrent_stock_exhaustion_blocks_stale_exchange_approval(store_engine, tmp_path):
    commerce = Commerce(tmp_path / "exch_race.sqlite3", store_engine.products)
    candidates = [p for p in store_engine.products.values() if p.collection == "audio" and p.stock >= 1]
    anchor = candidates[0]
    replacement = candidates[1]
    _seed_user_and_delivered_order(commerce, order_id="ord-exch-1", product=anchor, policy_version="v2.0")

    # Create return case in awaiting_review
    prop = ReturnProposal(
        order_id="ord-exch-1",
        item_ids=["ord-exch-1:1"],
        quantities={"ord-exch-1:1": 1},
        action="exchange",
        reason="changed_mind",
        opened=True,
        exchange_product_id=replacement.id,
    )
    order_snap, cust_snap, rem_cents = commerce.get_return_evaluation_context("ord-exch-1", "user-test-1")
    verdict = evaluate_return_policy(
        prop,
        order_snap,
        cust_snap,
        datetime(2026, 11, 20, 12, 0, 0, tzinfo=UTC),
        authenticated_customer_id="user-test-1",
        remaining_order_cents=rem_cents,
    )
    pid = compute_proposal_id("thr-exch", "msg-1", 1)
    fp = compute_proposal_fingerprint(
        "user-test-1",
        "ord-exch-1",
        prop.quantities,
        "exchange",
        "v2.0",
        verdict.eligible_amount_cents,
        exchange_product_id=replacement.id,
        fee_bps=verdict.fee_bps,
    )
    bound = BoundProposal(
        proposal_id=pid,
        case_id="case-exch-1",
        thread_id="thr-exch",
        client_message_id="msg-1",
        authenticated_customer_id="user-test-1",
        policy_version="v2.0",
        reference_time_iso="2026-11-20T12:00:00Z",
        proposal=prop,
        eligible_amount_cents=verdict.eligible_amount_cents,
        fee_bps=verdict.fee_bps,
        fee_cents=verdict.fee_cents,
        fee_waived_cents=verdict.fee_waived_cents,
        exchange_product_id=replacement.id,
        order_total_cents=order_snap.total_cents,
        remaining_order_cents=rem_cents,
        fingerprint_sha256=fp,
    )
    commerce.upsert_return_case(
        case_id="case-exch-1",
        thread_id="thr-exch",
        order_id="ord-exch-1",
        user_id="user-test-1",
        policy_version="v2.0",
        action="exchange",
        reason="changed_mind",
        opened=True,
        status="needs_human_review",
        active_proposal_id=pid,
        active_proposal_json=bound.model_dump_json(),
    )

    # Concurrent buyer exhausts replacement stock to 0 before reviewer clicks Approve
    with commerce.transaction() as db:
        db.execute("UPDATE inventory SET stock = 0 WHERE id = ?", (replacement.id,))

    hd = HumanReviewDecision(proposal_id=pid, reviewer_id="user-ops-demo", decision="approve")
    with pytest.raises(ConflictError) as exc_info:
        commerce.commit_return_decision(bound, verdict, hd)
    assert exc_info.value.code == "replacement_out_of_stock"

    # Zero ledger rows, stock stays 0 (never negative), item exchanged_qty stays 0
    assert commerce.stock()[replacement.id] == 0
    assert commerce.list_ledger() == []
    updated_order = commerce.orders("user:user-test-1", "ord-exch-1")
    assert updated_order["order_items"][0]["exchanged_qty"] == 0


def test_conflicting_human_decision_raises_409_and_identical_is_duplicate_noop(store_engine, tmp_path):
    commerce = Commerce(tmp_path / "conflict.sqlite3", store_engine.products)
    sku = next(p for p in store_engine.products.values() if p.collection == "workspace" and p.stock >= 2)
    _seed_user_and_delivered_order(commerce, order_id="ord-conf-1", product=sku, policy_version="v2.0")

    prop = ReturnProposal(
        order_id="ord-conf-1",
        item_ids=["ord-conf-1:1"],
        quantities={"ord-conf-1:1": 1},
        action="return",
        reason="changed_mind",
        opened=False,
    )
    order_snap, cust_snap, rem_cents = commerce.get_return_evaluation_context("ord-conf-1", "user-test-1")
    verdict = evaluate_return_policy(
        prop,
        order_snap,
        cust_snap,
        datetime(2026, 11, 20, 12, 0, 0, tzinfo=UTC),
        authenticated_customer_id="user-test-1",
        remaining_order_cents=rem_cents,
    )
    pid = compute_proposal_id("thr-conf", "msg-1", 1)
    fp = compute_proposal_fingerprint(
        "user-test-1",
        "ord-conf-1",
        prop.quantities,
        "return",
        "v2.0",
        verdict.eligible_amount_cents,
        fee_bps=verdict.fee_bps,
    )
    bound = BoundProposal(
        proposal_id=pid,
        case_id="case-conf-1",
        thread_id="thr-conf",
        client_message_id="msg-1",
        authenticated_customer_id="user-test-1",
        policy_version="v2.0",
        reference_time_iso="2026-11-20T12:00:00Z",
        proposal=prop,
        eligible_amount_cents=verdict.eligible_amount_cents,
        fee_bps=verdict.fee_bps,
        fee_cents=verdict.fee_cents,
        fee_waived_cents=0,
        order_total_cents=order_snap.total_cents,
        remaining_order_cents=rem_cents,
        fingerprint_sha256=fp,
    )

    approve = HumanReviewDecision(proposal_id=pid, reviewer_id="ops-1", decision="approve")
    first = commerce.commit_return_decision(bound, verdict, approve)
    assert first.replayed is False
    assert first.receipt.status == "executed"

    # Duplicate identical approve -> duplicate_noop, still 1 ledger row
    dup = commerce.commit_return_decision(bound, verdict, approve)
    assert dup.replayed is True
    assert dup.receipt.status == "duplicate_noop"
    assert len(commerce.list_ledger()) == 1

    # Conflicting reject on same proposal_id -> ConflictError (409)
    reject = HumanReviewDecision(proposal_id=pid, reviewer_id="ops-2", decision="reject")
    with pytest.raises(ConflictError) as exc_info:
        commerce.commit_return_decision(bound, verdict, reject)
    assert exc_info.value.code == "conflicting_decision"
    assert len(commerce.list_ledger()) == 1


def test_receive_routes_sellable_vs_damaged_stock_once(store_engine, tmp_path):
    commerce = Commerce(tmp_path / "quarantine.sqlite3", store_engine.products)
    prods = [p for p in store_engine.products.values() if p.collection == "workspace" and p.stock >= 5]
    sku_sell, sku_dmg = prods[0], prods[1]
    _seed_user_and_delivered_order(
        commerce, order_id="ord-rcv-1", product=sku_sell, quantity=2, policy_version="v2.0"
    )
    _seed_user_and_delivered_order(
        commerce, order_id="ord-rcv-2", product=sku_dmg, quantity=1, policy_version="v2.0"
    )

    for idx, (oid, _pid_sku, qty, cid) in enumerate(
        [("ord-rcv-1", sku_sell, 2, "case-rcv-1"), ("ord-rcv-2", sku_dmg, 1, "case-rcv-2")],
        start=1,
    ):
        prop = ReturnProposal(
            order_id=oid,
            item_ids=[f"{oid}:1"],
            quantities={f"{oid}:1": qty},
            action="return",
            reason="defective" if idx == 2 else "changed_mind",
            has_photo_evidence=(idx == 2),
            opened=False,
        )
        osnap, csnap, rem = commerce.get_return_evaluation_context(oid, "user-test-1")
        verdict = evaluate_return_policy(
            prop,
            osnap,
            csnap,
            datetime(2026, 11, 20, 12, 0, 0, tzinfo=UTC),
            authenticated_customer_id="user-test-1",
            remaining_order_cents=rem,
        )
        prop_id = compute_proposal_id(f"thr-rcv-{idx}", "m1", 1)
        bound = BoundProposal(
            proposal_id=prop_id,
            case_id=cid,
            thread_id=f"thr-rcv-{idx}",
            client_message_id="m1",
            authenticated_customer_id="user-test-1",
            policy_version="v2.0",
            reference_time_iso="2026-11-20T12:00:00Z",
            proposal=prop,
            eligible_amount_cents=verdict.eligible_amount_cents,
            order_total_cents=osnap.total_cents,
            remaining_order_cents=rem,
            fingerprint_sha256="fp",
        )
        commerce.upsert_return_case(
            case_id=cid,
            thread_id=f"thr-rcv-{idx}",
            order_id=oid,
            user_id="user-test-1",
            policy_version="v2.0",
            action="return",
            reason=prop.reason,
            opened=False,
            status="approved",
            active_proposal_id=prop_id,
            active_proposal_json=bound.model_dump_json(),
        )
        commerce.commit_return_decision(
            bound, verdict, HumanReviewDecision(proposal_id=prop_id, reviewer_id="ops-1", decision="approve")
        )

    stock_before_sell = commerce.stock()[sku_sell.id]
    stock_before_dmg = commerce.stock()[sku_dmg.id]

    # Receive sellable -> increments inventory.stock once
    r1 = commerce.receive_returned_item("case-rcv-1", "sellable", "ops-1")
    assert r1["already_received"] is False
    assert commerce.stock()[sku_sell.id] == stock_before_sell + 2

    # Replay same receive -> idempotent, no double increment
    r1_dup = commerce.receive_returned_item("case-rcv-1", "sellable", "ops-1")
    assert r1_dup["already_received"] is True
    assert commerce.stock()[sku_sell.id] == stock_before_sell + 2

    # Receive defective -> increments damaged_stock quarantine once, inventory.stock unchanged
    r2 = commerce.receive_returned_item("case-rcv-2", "defective", "ops-1")
    assert r2["already_received"] is False
    assert commerce.stock()[sku_dmg.id] == stock_before_dmg
    quarantined = commerce.list_damaged_stock()
    assert any(row["product_id"] == sku_dmg.id and row["qty"] == 1 for row in quarantined)

    # Conflicting disposition on already-received case -> ConflictError
    with pytest.raises(ConflictError):
        commerce.receive_returned_item("case-rcv-2", "sellable", "ops-1")

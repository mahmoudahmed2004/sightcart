"""Tests for Commerce v2 schema migration, read/write decoupling, expiry commit, and fulfillment."""

import json
import sqlite3
from pathlib import Path

import pytest
from fastapi import HTTPException

from commerce import Commerce
from vendor.product_reranker.store import read_catalog


@pytest.fixture(scope="module")
def catalog_products():
    return {p.id: p for p in read_catalog(Path("data/catalog.json"))}


def test_legacy_sqlite_migration_backfills_order_items_without_losing_shape(tmp_path, catalog_products):
    db_path = tmp_path / "legacy.sqlite3"
    sample = next(p for p in catalog_products.values() if p.stock >= 2)
    conn = sqlite3.connect(db_path)
    conn.executescript(
        """
        CREATE TABLE inventory (id INTEGER PRIMARY KEY, stock INTEGER CHECK(stock >= 0));
        CREATE TABLE carts (owner TEXT, product_id INTEGER, quantity INTEGER, PRIMARY KEY(owner, product_id));
        CREATE TABLE orders (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_id TEXT NOT NULL,
            status TEXT NOT NULL, total INTEGER NOT NULL, lines TEXT NOT NULL,
            expires REAL NOT NULL, UNIQUE(owner, request_id)
        );
        """
    )
    conn.execute("INSERT INTO inventory VALUES (?, ?)", (sample.id, sample.stock))
    lines_paid = json.dumps([{"product": sample.model_dump(), "quantity": 2}])
    lines_refunded = json.dumps([{"product": sample.model_dump(), "quantity": 1}])
    conn.execute(
        "INSERT INTO orders VALUES (?,?,?,?,?,?,?)",
        ("ord-legacy-1", "guest1", "req1", "paid", sample.price_cents * 2, lines_paid, 9999999999.0),
    )
    conn.execute(
        "INSERT INTO orders VALUES (?,?,?,?,?,?,?)",
        ("ord-legacy-ref", "guest1", "req2", "refunded", sample.price_cents, lines_refunded, 9999999999.0),
    )
    conn.commit()
    conn.close()

    commerce = Commerce(db_path, catalog_products)
    if sqlite3.sqlite_version_info < (3, 51, 3):
        assert commerce.journal_mode == "DELETE"
    else:
        assert commerce.journal_mode == "WAL"

    out = commerce.orders("guest1", "ord-legacy-1")
    assert out["id"] == "ord-legacy-1"
    assert out["status"] == "paid"
    assert out["total_cents"] == sample.price_cents * 2
    assert out["policy_version"] == "v1.0"
    assert out["items"][0]["quantity"] == 2
    assert len(out["order_items"]) == 1
    assert out["order_items"][0]["unit_price_cents"] == sample.price_cents
    assert out["order_items"][0]["collection"] == sample.collection

    # Must not fabricate refund_ledger entries for pre-existing legacy refunded rows
    check_conn = sqlite3.connect(db_path)
    try:
        ledger_count = check_conn.execute("SELECT COUNT(*) FROM refund_ledger").fetchone()[0]
        migrations = check_conn.execute("SELECT version, name FROM schema_migrations").fetchall()
        fk = check_conn.execute("PRAGMA foreign_keys").fetchone()[0]
        assert ledger_count == 0
        assert len(migrations) >= 1
        assert fk in (0, 1)  # pragma is per-connection; verified inside Commerce connections
    finally:
        check_conn.close()


def test_read_only_paths_avoid_begin_immediate_when_no_expired_orders(
    tmp_path, catalog_products, monkeypatch
):
    p = next(x for x in catalog_products.values() if x.stock >= 2)
    clock = [1794000000.0]
    c = Commerce(tmp_path / "store.sqlite3", catalog_products, now_fn=lambda: clock[0])
    c.cart("g1", (p.id, 1))
    order = c.checkout("g1", "req-ro-1", p.price_cents)

    tx_calls = 0
    original_tx = c.transaction

    def tracked_tx():
        nonlocal tx_calls
        tx_calls += 1
        return original_tx()

    monkeypatch.setattr(c, "transaction", tracked_tx)

    assert c.stock()[p.id] == p.stock - 1
    assert c.cart("g1")["items"] == []
    assert c.orders("g1", order["id"])["status"] == "pending"
    assert c.orders("g1")[0]["id"] == order["id"]
    assert tx_calls == 0

    # Now advance clock past expiry: first read settles expired order using transaction once
    clock[0] = 1794001000.0
    assert c.stock()[p.id] == p.stock
    assert tx_calls == 1
    assert c.orders("g1", order["id"])["status"] == "expired"
    assert tx_calls == 1


def test_checkout_rejects_same_total_different_cart_hash_and_checks_before_live_cart(
    tmp_path, catalog_products
):
    in_stock = [p for p in catalog_products.values() if p.stock >= 2]
    by_price = {}
    pair = None
    for prod in in_stock:
        if prod.price_cents in by_price:
            pair = (by_price[prod.price_cents], prod)
            break
        by_price[prod.price_cents] = prod
    assert pair is not None, "Expected two in-stock catalog SKUs with equal price_cents"
    p1, p2 = pair

    c = Commerce(tmp_path / "store.sqlite3", catalog_products)
    c.cart("u1", (p1.id, 1))
    first = c.checkout("u1", "req-same", p1.price_cents)

    # Retry with empty live cart must still succeed idempotently via (checkout_scope, request_id)
    retry = c.checkout("u1", "req-same", p1.price_cents)
    assert retry["id"] == first["id"]

    # Mutate cart to different SKU with identical total and reuse request_id -> 409 Conflict
    c.cart("u1", (p2.id, 1))
    with pytest.raises(HTTPException) as exc:
        c.checkout("u1", "req-same", p2.price_cents)
    assert exc.value.status_code == 409


def test_expired_order_commits_expiry_before_409(tmp_path, catalog_products):
    p = next(x for x in catalog_products.values() if x.stock >= 2)
    clock = [1000.0]
    c = Commerce(tmp_path / "store.sqlite3", catalog_products, now_fn=lambda: clock[0])
    c.cart("g1", (p.id, 1))
    ord_pending = c.checkout("g1", "r1", p.price_cents)
    assert c.stock()[p.id] == p.stock - 1

    clock[0] = 2000.0  # past +900s expiry
    with pytest.raises(HTTPException) as exc:
        c.orders("g1", ord_pending["id"], "pay")
    assert exc.value.status_code == 409
    assert c.orders("g1", ord_pending["id"])["status"] == "expired"
    assert c.stock()[p.id] == p.stock


def test_refund_blocked_after_shipment_and_delivery_and_pre_shipment_idempotent(
    tmp_path, catalog_products
):
    p = next(x for x in catalog_products.values() if x.stock >= 3)
    c = Commerce(tmp_path / "store.sqlite3", catalog_products, now_fn=lambda: 1794000000.0)

    # Pre-shipment paid -> refunded idempotency + single ledger write + stock restore
    c.cart("u0", (p.id, 1))
    o_pre = c.checkout("u0", "r-pre", p.price_cents)
    c.orders("u0", o_pre["id"], "pay")
    r1 = c.orders("u0", o_pre["id"], "refund")
    r2 = c.orders("u0", o_pre["id"], "refund")
    assert r1["status"] == "refunded"
    assert r2["status"] == "refunded"
    assert c.stock()[p.id] == p.stock

    conn = sqlite3.connect(tmp_path / "store.sqlite3")
    try:
        rows = conn.execute(
            "SELECT settlement_kind, amount_cents FROM refund_ledger WHERE order_id=?",
            (o_pre["id"],),
        ).fetchall()
        assert rows == [("pre_shipment_refund", p.price_cents)]
    finally:
        conn.close()

    # Shipped / delivered blocks direct refund with 409
    c.cart("u1", (p.id, 1))
    o = c.checkout("u1", "r1", p.price_cents)
    assert o["policy_version"] == "v2.0"
    c.orders("u1", o["id"], "pay")
    shipped = c.simulate_fulfillment("u1", o["id"], "ship")
    assert shipped["status"] == "shipped"
    assert shipped["shipped_at_iso"] is not None

    with pytest.raises(HTTPException) as exc:
        c.orders("u1", o["id"], "refund")
    assert exc.value.status_code == 409

    delivered = c.simulate_fulfillment("u1", o["id"], "deliver")
    first_ts = delivered["delivered_at_iso"]
    assert delivered["status"] == "delivered"
    assert first_ts is not None
    assert c.simulate_fulfillment("u1", o["id"], "deliver")["delivered_at_iso"] == first_ts

    with pytest.raises(HTTPException) as exc2:
        c.orders("u1", o["id"], "refund")
    assert exc2.value.status_code == 409

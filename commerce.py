"""Transactional sandbox commerce v2: normalized order items, policy versioning, and fulfillment."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
from collections.abc import Callable, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from threading import RLock
from time import time
from typing import Any, Literal
from uuid import uuid4

from fastapi import HTTPException

from policy_catalog import collection_to_tier, resolve_policy_version


def epoch_to_iso(epoch: float) -> str:
    """Format a UTC epoch timestamp as Z-suffixed ISO-8601."""
    return datetime.fromtimestamp(epoch, tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def compute_cart_hash(lines: Sequence[tuple[int, int, int]]) -> str:
    """Compute deterministic SHA-256 over sorted (product_id, quantity, unit_price_cents)."""
    canonical = sorted((int(pid), int(qty), int(price)) for pid, qty, price in lines)
    payload = json.dumps(canonical, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _lines_to_cart_hash(raw_lines: str) -> str:
    parsed = json.loads(raw_lines)
    tuples = [
        (int(line["product"]["id"]), int(line["quantity"]), int(line["product"]["price_cents"]))
        for line in parsed
    ]
    return compute_cart_hash(tuples)


class Commerce:
    """SQLite-backed transactional inventory, carts, orders, and commerce ledgers."""

    def __init__(
        self,
        path: Path | str,
        products: dict[int, Any],
        *,
        now_fn: Callable[[], float] = time,
    ) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.products = products
        self.now_fn = now_fn
        self.write_lock = RLock()
        self.commerce_write_lock = self.write_lock

        force_wal = os.environ.get("SIGHTCART_FORCE_WAL") == "1"
        self.journal_mode: Literal["DELETE", "WAL"] = (
            "WAL" if (force_wal or sqlite3.sqlite_version_info >= (3, 51, 3)) else "DELETE"
        )

        with self.write_lock:
            db = self._connect()
            try:
                db.execute(f"PRAGMA journal_mode={self.journal_mode}")
                if self.journal_mode == "WAL":
                    db.execute("PRAGMA synchronous=NORMAL")
            finally:
                db.close()

        self._init_and_migrate()

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA busy_timeout=5000")
        return db

    @contextmanager
    def transaction(self):
        with self.write_lock:
            db = self._connect()
            try:
                with db:
                    db.execute("BEGIN IMMEDIATE")
                    yield db
            finally:
                db.close()

    @contextmanager
    def _readonly(self):
        db = self._connect()
        try:
            yield db
        finally:
            db.close()

    def _init_and_migrate(self) -> None:
        with self.transaction() as db:
            db.executescript(
                """
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    version INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS users (
                    user_id TEXT PRIMARY KEY,
                    email TEXT NOT NULL UNIQUE,
                    name TEXT NOT NULL,
                    password_hash TEXT NOT NULL,
                    role TEXT NOT NULL CHECK(role IN ('customer', 'ops_reviewer')),
                    prior_returns_90d INTEGER NOT NULL DEFAULT 0 CHECK(prior_returns_90d >= 0),
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS guest_sessions (
                    token_digest TEXT PRIMARY KEY,
                    guest_id TEXT NOT NULL UNIQUE,
                    claimed_by_user_id TEXT REFERENCES users(user_id),
                    claimed_at TEXT,
                    expires_at REAL NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS auth_sessions (
                    token_digest TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(user_id),
                    csrf_secret TEXT NOT NULL,
                    expires_at REAL NOT NULL,
                    revoked_at TEXT,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS claimed_scopes (
                    scope TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(user_id),
                    claimed_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS addresses (
                    address_id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(user_id),
                    label TEXT NOT NULL,
                    recipient_name TEXT NOT NULL,
                    street_address TEXT NOT NULL,
                    city TEXT NOT NULL,
                    region TEXT NOT NULL DEFAULT '',
                    postal_code TEXT NOT NULL,
                    country TEXT NOT NULL DEFAULT 'US',
                    is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0, 1)),
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS payment_methods (
                    method_id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(user_id),
                    brand TEXT NOT NULL,
                    last4 TEXT NOT NULL CHECK(length(last4) = 4),
                    exp_month INTEGER NOT NULL CHECK(exp_month BETWEEN 1 AND 12),
                    exp_year INTEGER NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('active', 'expired')),
                    is_default INTEGER NOT NULL DEFAULT 0 CHECK(is_default IN (0, 1)),
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS store_credit_ledger (
                    entry_id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(user_id),
                    case_id TEXT,
                    proposal_id TEXT UNIQUE,
                    delta_cents INTEGER NOT NULL,
                    balance_after_cents INTEGER NOT NULL CHECK(balance_after_cents >= 0),
                    reason TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS inventory (
                    id INTEGER PRIMARY KEY,
                    stock INTEGER NOT NULL CHECK(stock >= 0)
                );

                CREATE TABLE IF NOT EXISTS damaged_stock (
                    product_id INTEGER PRIMARY KEY,
                    qty INTEGER NOT NULL DEFAULT 0 CHECK(qty >= 0),
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS carts (
                    owner TEXT NOT NULL,
                    product_id INTEGER NOT NULL,
                    quantity INTEGER NOT NULL CHECK(quantity > 0 AND quantity <= 99),
                    PRIMARY KEY(owner, product_id)
                );
                """
            )

            self._ensure_orders_v2(db)

            db.executescript(
                """
                CREATE TABLE IF NOT EXISTS order_items (
                    order_item_id TEXT PRIMARY KEY,
                    order_id TEXT NOT NULL REFERENCES orders(id),
                    product_id INTEGER NOT NULL,
                    quantity INTEGER NOT NULL CHECK(quantity > 0),
                    unit_price_cents INTEGER NOT NULL CHECK(unit_price_cents >= 0),
                    refunded_qty INTEGER NOT NULL DEFAULT 0 CHECK(refunded_qty >= 0),
                    exchanged_qty INTEGER NOT NULL DEFAULT 0 CHECK(exchanged_qty >= 0),
                    collection TEXT NOT NULL,
                    policy_tier TEXT NOT NULL,
                    product_snapshot_json TEXT NOT NULL,
                    CHECK(refunded_qty + exchanged_qty <= quantity)
                );

                CREATE TABLE IF NOT EXISTS return_cases (
                    case_id TEXT PRIMARY KEY,
                    thread_id TEXT NOT NULL UNIQUE,
                    order_id TEXT NOT NULL REFERENCES orders(id),
                    user_id TEXT NOT NULL REFERENCES users(user_id),
                    policy_version TEXT NOT NULL,
                    action TEXT NOT NULL,
                    reason TEXT NOT NULL,
                    opened INTEGER NOT NULL DEFAULT 0 CHECK(opened IN (0, 1)),
                    status TEXT NOT NULL,
                    active_proposal_id TEXT,
                    active_proposal_json TEXT,
                    receipt_disposition TEXT CHECK(
                        receipt_disposition IN ('pending', 'sellable', 'defective', 'damaged_in_transit')
                    ),
                    exchange_order_id TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS return_evidence (
                    evidence_id TEXT PRIMARY KEY,
                    case_id TEXT NOT NULL REFERENCES return_cases(case_id),
                    user_id TEXT NOT NULL REFERENCES users(user_id),
                    purchased_product_id INTEGER NOT NULL,
                    file_relpath TEXT NOT NULL,
                    sha256 TEXT NOT NULL,
                    triage_status TEXT NOT NULL,
                    purchased_sku_cosine REAL,
                    top1_product_id INTEGER,
                    top1_cosine REAL,
                    margin REAL,
                    exact_catalog_photo_id INTEGER,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS turn_receipts (
                    thread_id TEXT NOT NULL,
                    client_message_id TEXT NOT NULL,
                    payload_hash TEXT NOT NULL,
                    response_json TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY(thread_id, client_message_id)
                );

                CREATE TABLE IF NOT EXISTS decisions (
                    proposal_id TEXT PRIMARY KEY,
                    case_id TEXT,
                    thread_id TEXT NOT NULL,
                    order_id TEXT NOT NULL,
                    customer_id TEXT NOT NULL,
                    policy_version TEXT NOT NULL,
                    proposal_fingerprint TEXT NOT NULL,
                    verdict_outcome TEXT NOT NULL,
                    human_decision TEXT,
                    settled_amount_cents INTEGER NOT NULL DEFAULT 0,
                    fee_bps INTEGER NOT NULL DEFAULT 0,
                    exchange_product_id INTEGER,
                    exchange_order_id TEXT,
                    reviewer_id TEXT,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS refund_ledger (
                    ledger_id TEXT PRIMARY KEY,
                    proposal_id TEXT NOT NULL UNIQUE,
                    case_id TEXT,
                    order_id TEXT NOT NULL REFERENCES orders(id),
                    customer_id TEXT NOT NULL,
                    settlement_kind TEXT NOT NULL CHECK(
                        settlement_kind IN (
                            'pre_shipment_refund',
                            'post_delivery_refund',
                            'courtesy_credit',
                            'exchange'
                        )
                    ),
                    amount_cents INTEGER NOT NULL CHECK(amount_cents >= 0),
                    fee_cents INTEGER NOT NULL DEFAULT 0 CHECK(fee_cents >= 0),
                    created_at TEXT NOT NULL
                );
                """
            )

            self._backfill_order_items(db)
            db.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (1, ?, ?)",
                ("v2_normalized_commerce", epoch_to_iso(self.now_fn())),
            )
            db.executemany(
                "INSERT OR IGNORE INTO inventory VALUES (?, ?)",
                [(p.id, p.stock) for p in self.products.values()],
            )

    def _ensure_orders_v2(self, db: sqlite3.Connection) -> None:
        orders_v2_ddl = """
            CREATE TABLE IF NOT EXISTS {table} (
                id TEXT PRIMARY KEY,
                owner TEXT NOT NULL,
                checkout_scope TEXT NOT NULL,
                request_id TEXT NOT NULL,
                cart_hash TEXT NOT NULL,
                status TEXT NOT NULL CHECK(
                    status IN ('pending', 'paid', 'shipped', 'delivered', 'cancelled', 'expired', 'refunded')
                ),
                total INTEGER NOT NULL CHECK(total >= 0),
                lines TEXT NOT NULL,
                expires REAL NOT NULL,
                policy_version TEXT NOT NULL DEFAULT 'v2.0',
                payment_method_status TEXT NOT NULL DEFAULT 'active',
                compensation_issued INTEGER NOT NULL DEFAULT 0 CHECK(compensation_issued IN (0, 1)),
                shipping_address_json TEXT,
                created_at_iso TEXT NOT NULL,
                shipped_at_iso TEXT,
                delivered_at_iso TEXT,
                parent_exchange_case_id TEXT,
                UNIQUE(checkout_scope, request_id)
            )
        """
        exists = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='orders'"
        ).fetchone()
        if exists is None:
            db.execute(orders_v2_ddl.format(table="orders"))
        else:
            cols = {row["name"] for row in db.execute("PRAGMA table_info(orders)").fetchall()}
            if "checkout_scope" not in cols:
                db.execute(orders_v2_ddl.format(table="orders_v2"))
                for row in db.execute("SELECT * FROM orders").fetchall():
                    created_epoch = max(0.0, float(row["expires"]) - 900.0)
                    db.execute(
                        """
                        INSERT INTO orders_v2 (
                            id, owner, checkout_scope, request_id, cart_hash, status, total, lines,
                            expires, policy_version, payment_method_status, compensation_issued,
                            shipping_address_json, created_at_iso, shipped_at_iso, delivered_at_iso,
                            parent_exchange_case_id
                        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                        """,
                        (
                            row["id"],
                            row["owner"],
                            row["owner"],
                            row["request_id"],
                            _lines_to_cart_hash(row["lines"]),
                            row["status"],
                            row["total"],
                            row["lines"],
                            row["expires"],
                            "v1.0",
                            "active",
                            0,
                            None,
                            epoch_to_iso(created_epoch),
                            None,
                            None,
                            None,
                        ),
                    )
                db.execute("DROP TABLE orders")
                db.execute("ALTER TABLE orders_v2 RENAME TO orders")

        db.execute(
            "CREATE INDEX IF NOT EXISTS idx_orders_pending_expires ON orders(status, expires)"
        )
        db.execute(
            "CREATE INDEX IF NOT EXISTS idx_orders_owner_created ON orders(owner, created_at_iso)"
        )

    def _backfill_order_items(self, db: sqlite3.Connection) -> None:
        rows = db.execute(
            """
            SELECT o.id, o.total, o.lines
            FROM orders o
            WHERE NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id)
            """
        ).fetchall()
        for row in rows:
            lines = json.loads(row["lines"])
            line_sum = sum(int(line["quantity"]) * int(line["product"]["price_cents"]) for line in lines)
            if line_sum != int(row["total"]):
                raise ValueError(
                    f"Order {row['id']} total {row['total']} does not match line sum {line_sum}."
                )
            self._insert_order_items(db, row["id"], lines)

    def _insert_order_items(self, db: sqlite3.Connection, order_id: str, lines: list[dict[str, Any]]) -> None:
        for idx, line in enumerate(lines, start=1):
            prod = line["product"]
            collection = str(prod["collection"])
            tier = collection_to_tier(
                collection,
                tags=prod.get("tags", ()),
                kind=str(prod.get("kind", "")),
            )
            db.execute(
                """
                INSERT INTO order_items (
                    order_item_id, order_id, product_id, quantity, unit_price_cents,
                    refunded_qty, exchanged_qty, collection, policy_tier, product_snapshot_json
                ) VALUES (?,?,?,?,?,0,0,?,?,?)
                """,
                (
                    f"{order_id}:{idx}",
                    order_id,
                    int(prod["id"]),
                    int(line["quantity"]),
                    int(prod["price_cents"]),
                    collection,
                    tier,
                    json.dumps(prod),
                ),
            )

    def release(self, db: sqlite3.Connection, row: sqlite3.Row, status: str) -> None:
        for line in json.loads(row["lines"]):
            db.execute(
                "UPDATE inventory SET stock=stock+? WHERE id=?",
                (int(line["quantity"]), int(line["product"]["id"])),
            )
        db.execute("UPDATE orders SET status=? WHERE id=?", (status, row["id"]))

    def expire(self, db: sqlite3.Connection, now: float | None = None) -> int:
        cutoff = self.now_fn() if now is None else now
        rows = db.execute(
            "SELECT * FROM orders WHERE status='pending' AND expires<=?",
            (cutoff,),
        ).fetchall()
        for row in rows:
            self.release(db, row, "expired")
        return len(rows)

    def _expire_inside_tx(self, db: sqlite3.Connection, now: float | None = None) -> int:
        count = self.expire(db, now)
        if count > 0:
            db.commit()
            db.execute("BEGIN IMMEDIATE")
        return count

    def _expire_if_needed_readonly(self) -> None:
        with self._readonly() as db:
            has_expired = db.execute(
                "SELECT 1 FROM orders WHERE status='pending' AND expires<=? LIMIT 1",
                (self.now_fn(),),
            ).fetchone()
        if has_expired is not None:
            with self.transaction() as db:
                self.expire(db, self.now_fn())

    def stock(self) -> dict[int, int]:
        self._expire_if_needed_readonly()
        with self._readonly() as db:
            return dict(db.execute("SELECT id, stock FROM inventory").fetchall())

    def cart_data(self, db: sqlite3.Connection, owner: str) -> dict[str, Any]:
        items = []
        for row in db.execute(
            """
            SELECT product_id, quantity, stock
            FROM carts
            JOIN inventory ON inventory.id = carts.product_id
            WHERE owner = ?
            ORDER BY product_id
            """,
            (owner,),
        ):
            product = self.products[row["product_id"]].model_copy(update={"stock": row["stock"]})
            items.append({"product": product.model_dump(), "quantity": row["quantity"]})
        return {
            "items": items,
            "subtotal_cents": sum(item["product"]["price_cents"] * item["quantity"] for item in items),
        }

    def cart(self, owner: str, change: tuple[int, int] | None = None) -> dict[str, Any]:
        if change is None:
            self._expire_if_needed_readonly()
            with self._readonly() as db:
                return self.cart_data(db, owner)

        if change is not None:
            product_id, quantity = change
            if isinstance(quantity, bool) or quantity < 0 or quantity > 99:
                raise HTTPException(422, "Quantity must be between 0 and 99.")

        with self.transaction() as db:
            self._expire_inside_tx(db, self.now_fn())
            product_id, quantity = change
            stock = db.execute("SELECT stock FROM inventory WHERE id=?", (product_id,)).fetchone()
            if stock is None:
                raise HTTPException(404, "Product not found.")
            if quantity > stock["stock"]:
                raise HTTPException(409, "That quantity is no longer available.")
            if quantity:
                db.execute("INSERT OR REPLACE INTO carts VALUES (?,?,?)", (owner, product_id, quantity))
            else:
                db.execute("DELETE FROM carts WHERE owner=? AND product_id=?", (owner, product_id))
            return self.cart_data(db, owner)

    @staticmethod
    def _build_fulfillment_events(row: sqlite3.Row) -> list[dict[str, Any]]:
        events = [{"stage": "created", "timestamp_iso": row["created_at_iso"]}]
        if row["shipped_at_iso"]:
            events.append({"stage": "shipped", "timestamp_iso": row["shipped_at_iso"]})
        if row["delivered_at_iso"]:
            events.append({"stage": "delivered", "timestamp_iso": row["delivered_at_iso"]})
        if row["status"] in ("paid", "cancelled", "expired", "refunded"):
            events.append({"stage": row["status"], "timestamp_iso": row["created_at_iso"]})
        return events

    @classmethod
    def _order_dict(cls, db: sqlite3.Connection, row: sqlite3.Row) -> dict[str, Any]:
        order_items = [
            {
                "order_item_id": item["order_item_id"],
                "product_id": item["product_id"],
                "quantity": item["quantity"],
                "unit_price_cents": item["unit_price_cents"],
                "refunded_qty": item["refunded_qty"],
                "exchanged_qty": item["exchanged_qty"],
                "collection": item["collection"],
                "policy_tier": item["policy_tier"],
            }
            for item in db.execute(
                "SELECT * FROM order_items WHERE order_id=? ORDER BY order_item_id",
                (row["id"],),
            ).fetchall()
        ]
        cases = [
            {
                "case_id": case["case_id"],
                "status": case["status"],
                "action": case["action"],
                "updated_at": case["updated_at"],
            }
            for case in db.execute(
                "SELECT case_id, status, action, updated_at FROM return_cases "
                "WHERE order_id=? ORDER BY created_at DESC",
                (row["id"],),
            ).fetchall()
        ]
        shipping_address = (
            json.loads(row["shipping_address_json"]) if row["shipping_address_json"] else None
        )
        return {
            "id": row["id"],
            "owner": row["owner"],
            "checkout_scope": row["checkout_scope"],
            "status": row["status"],
            "total_cents": row["total"],
            "items": json.loads(row["lines"]),
            "expires_at": row["expires"],
            "policy_version": row["policy_version"],
            "payment_method_status": row["payment_method_status"],
            "created_at_iso": row["created_at_iso"],
            "shipped_at_iso": row["shipped_at_iso"],
            "delivered_at_iso": row["delivered_at_iso"],
            "shipping_address": shipping_address,
            "fulfillment_events": cls._build_fulfillment_events(row),
            "order_items": order_items,
            "return_cases_summary": cases,
        }

    def order(self, row: sqlite3.Row) -> dict[str, Any]:
        with self._readonly() as db:
            return self._order_dict(db, row)

    def _authorize_scope(self, db: sqlite3.Connection, owner: str, scope: str) -> None:
        if scope == owner:
            return
        if owner.startswith("user:"):
            user_id = owner.removeprefix("user:")
            claimed = db.execute(
                "SELECT 1 FROM claimed_scopes WHERE scope=? AND user_id=?",
                (scope, user_id),
            ).fetchone()
            if claimed is not None:
                return
        raise HTTPException(403, "Unauthorized checkout scope.")

    def checkout(
        self,
        owner: str,
        request_id: str,
        expected_total: int,
        *,
        checkout_scope: str | None = None,
        shipping_address: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        scope = checkout_scope or owner
        with self.transaction() as db:
            now = self.now_fn()
            self._expire_inside_tx(db, now)
            self._authorize_scope(db, owner, scope)

            existing = db.execute(
                "SELECT * FROM orders WHERE checkout_scope=? AND request_id=?",
                (scope, request_id),
            ).fetchone()
            if existing is not None:
                if int(existing["total"]) != expected_total:
                    raise HTTPException(409, "Checkout key already used with another total.")
                live_cart = self.cart_data(db, owner)
                if live_cart["items"]:
                    live_hash = compute_cart_hash(
                        [
                            (item["product"]["id"], item["quantity"], item["product"]["price_cents"])
                            for item in live_cart["items"]
                        ]
                    )
                    if live_hash != existing["cart_hash"]:
                        raise HTTPException(409, "Checkout key already used with a different cart.")
                return self._order_dict(db, existing)

            cart = self.cart_data(db, owner)
            if not cart["items"] or expected_total != cart["subtotal_cents"]:
                raise HTTPException(409, "Review your cart and current price before checkout.")

            for item in cart["items"]:
                result = db.execute(
                    "UPDATE inventory SET stock=stock-? WHERE id=? AND stock>=?",
                    (item["quantity"], item["product"]["id"], item["quantity"]),
                )
                if not result.rowcount:
                    raise HTTPException(409, "A cart item is no longer available.")

            cart_hash = compute_cart_hash(
                [
                    (item["product"]["id"], item["quantity"], item["product"]["price_cents"])
                    for item in cart["items"]
                ]
            )
            created_at_iso = epoch_to_iso(now)
            policy_version = resolve_policy_version(created_at_iso)

            payment_status = "active"
            if owner.startswith("user:"):
                user_id = owner.removeprefix("user:")
                pm = db.execute(
                    "SELECT status FROM payment_methods WHERE user_id=? "
                    "ORDER BY is_default DESC, created_at DESC LIMIT 1",
                    (user_id,),
                ).fetchone()
                if pm is not None:
                    payment_status = str(pm["status"])

            order_id = uuid4().hex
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
                    owner,
                    scope,
                    request_id,
                    cart_hash,
                    "pending",
                    expected_total,
                    json.dumps(cart["items"]),
                    now + 900.0,
                    policy_version,
                    payment_status,
                    0,
                    json.dumps(shipping_address) if shipping_address is not None else None,
                    created_at_iso,
                    None,
                    None,
                    None,
                ),
            )
            self._insert_order_items(db, order_id, cart["items"])
            db.execute("DELETE FROM carts WHERE owner=?", (owner,))
            created_row = db.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone()
            return self._order_dict(db, created_row)

    def orders(
        self,
        owner: str,
        order_id: str | None = None,
        action: Literal["pay", "cancel", "refund"] | None = None,
    ) -> dict[str, Any] | list[dict[str, Any]]:
        if action is None:
            self._expire_if_needed_readonly()
            with self._readonly() as db:
                if order_id is None:
                    rows = db.execute(
                        "SELECT * FROM orders WHERE owner=? ORDER BY expires DESC",
                        (owner,),
                    ).fetchall()
                    return [self._order_dict(db, row) for row in rows]
                row = db.execute(
                    "SELECT * FROM orders WHERE id=? AND owner=?",
                    (order_id, owner),
                ).fetchone()
                if row is None:
                    raise HTTPException(404, "Order not found.")
                return self._order_dict(db, row)

        if order_id is None:
            raise HTTPException(400, "Order ID is required for order actions.")

        with self.transaction() as db:
            now = self.now_fn()
            self._expire_inside_tx(db, now)
            row = db.execute(
                "SELECT * FROM orders WHERE id=? AND owner=?",
                (order_id, owner),
            ).fetchone()
            if row is None:
                raise HTTPException(404, "Order not found.")

            source, target = {
                "pay": ("pending", "paid"),
                "cancel": ("pending", "cancelled"),
                "refund": ("paid", "refunded"),
            }[action]

            if row["status"] == source:
                if action == "pay":
                    db.execute("UPDATE orders SET status='paid' WHERE id=?", (order_id,))
                elif action == "cancel":
                    self.release(db, row, "cancelled")
                else:
                    self.release(db, row, "refunded")
                    db.execute(
                        """
                        INSERT OR IGNORE INTO refund_ledger (
                            ledger_id, proposal_id, case_id, order_id, customer_id,
                            settlement_kind, amount_cents, fee_cents, created_at
                        ) VALUES (?,?,?,?,?,?,?,?,?)
                        """,
                        (
                            uuid4().hex,
                            f"pre_shipment:{order_id}",
                            None,
                            order_id,
                            owner,
                            "pre_shipment_refund",
                            int(row["total"]),
                            0,
                            epoch_to_iso(now),
                        ),
                    )
                row = db.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone()
            elif row["status"] != target:
                if action == "refund" and row["status"] in ("shipped", "delivered"):
                    raise HTTPException(
                        409,
                        {
                            "code": "use_returns_workflow",
                            "status": row["status"],
                            "message": (
                                "Order has already shipped; use /api/returns/turn "
                                "for returns or exchanges."
                            ),
                        },
                    )
                if row["status"] == "expired":
                    raise HTTPException(
                        409,
                        {
                            "code": "order_expired",
                            "status": "expired",
                            "message": "Order has expired.",
                        },
                    )
                raise HTTPException(409, f"Order is {row['status']}.")

            return self._order_dict(db, row)

    def simulate_fulfillment(
        self,
        owner: str,
        order_id: str,
        stage: Literal["ship", "deliver"],
    ) -> dict[str, Any]:
        with self.transaction() as db:
            now = self.now_fn()
            self._expire_inside_tx(db, now)
            row = db.execute(
                "SELECT * FROM orders WHERE id=? AND owner=?",
                (order_id, owner),
            ).fetchone()
            if row is None:
                raise HTTPException(404, "Order not found.")

            now_iso = epoch_to_iso(now)
            status = str(row["status"])
            if stage == "ship":
                if status == "paid":
                    db.execute(
                        "UPDATE orders SET status='shipped', shipped_at_iso=? WHERE id=?",
                        (now_iso, order_id),
                    )
                elif status not in ("shipped", "delivered"):
                    raise HTTPException(409, f"Cannot ship order in status '{status}'.")
            elif stage == "deliver":
                if status == "shipped":
                    db.execute(
                        "UPDATE orders SET status='delivered', delivered_at_iso=? WHERE id=?",
                        (now_iso, order_id),
                    )
                elif status != "delivered":
                    raise HTTPException(409, f"Cannot deliver order in status '{status}'.")
            else:
                raise HTTPException(422, f"Unknown fulfillment stage: {stage!r}")

            updated = db.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone()
            return self._order_dict(db, updated)

    # ------------------------------------------------------------------
    # Identity, sessions, guest merge & customer profile persistence
    # ------------------------------------------------------------------

    def get_or_create_app_secret(self, key: str, default_factory: Callable[[], str]) -> str:
        """Read or initialize an internal persisted setting in schema_migrations-adjacent meta."""
        with self.transaction() as db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
            )
            row = db.execute("SELECT value FROM app_settings WHERE key=?", (key,)).fetchone()
            if row is not None:
                return str(row["value"])
            value = default_factory()
            db.execute("INSERT INTO app_settings (key, value) VALUES (?, ?)", (key, value))
            return value

    def get_user_by_email(self, email: str) -> dict[str, Any] | None:
        normalized = email.strip().lower()
        with self._readonly() as db:
            row = db.execute("SELECT * FROM users WHERE email=?", (normalized,)).fetchone()
            return dict(row) if row is not None else None

    def get_user_by_id(self, user_id: str) -> dict[str, Any] | None:
        with self._readonly() as db:
            row = db.execute("SELECT * FROM users WHERE user_id=?", (user_id,)).fetchone()
            return dict(row) if row is not None else None

    def get_guest_session(self, token_digest: str) -> dict[str, Any] | None:
        with self._readonly() as db:
            row = db.execute(
                "SELECT * FROM guest_sessions WHERE token_digest=?",
                (token_digest,),
            ).fetchone()
            return dict(row) if row is not None else None

    def create_guest_session(self, token_digest: str, guest_id: str, expires_at: float) -> dict[str, Any]:
        now_iso = epoch_to_iso(self.now_fn())
        with self.transaction() as db:
            db.execute(
                """
                INSERT INTO guest_sessions (
                    token_digest, guest_id, claimed_by_user_id, claimed_at, expires_at, created_at
                ) VALUES (?, ?, NULL, NULL, ?, ?)
                """,
                (token_digest, guest_id, expires_at, now_iso),
            )
            row = db.execute(
                "SELECT * FROM guest_sessions WHERE token_digest=?",
                (token_digest,),
            ).fetchone()
            return dict(row)

    def get_auth_session_with_user(self, token_digest: str) -> dict[str, Any] | None:
        with self._readonly() as db:
            row = db.execute(
                """
                SELECT
                    s.token_digest, s.user_id, s.csrf_secret, s.expires_at, s.revoked_at,
                    u.email, u.name, u.role, u.prior_returns_90d, u.created_at
                FROM auth_sessions s
                JOIN users u ON u.user_id = s.user_id
                WHERE s.token_digest = ?
                """,
                (token_digest,),
            ).fetchone()
            return dict(row) if row is not None else None

    def revoke_auth_session(self, token_digest: str) -> None:
        now_iso = epoch_to_iso(self.now_fn())
        with self.transaction() as db:
            db.execute(
                "UPDATE auth_sessions SET revoked_at=? WHERE token_digest=? AND revoked_at IS NULL",
                (now_iso, token_digest),
            )

    def claim_guest_tx(
        self,
        db: sqlite3.Connection,
        user_id: str,
        guest_token_digest: str | None,
        now: float,
        now_iso: str,
    ) -> dict[str, Any]:
        """Atomically merge guest cart & orders into user inside an active BEGIN IMMEDIATE tx."""
        summary: dict[str, Any] = {"merged_orders": 0, "merged_items": 0, "adjustments": []}
        if not guest_token_digest:
            return summary

        guest_row = db.execute(
            "SELECT * FROM guest_sessions WHERE token_digest=?",
            (guest_token_digest,),
        ).fetchone()
        if guest_row is None:
            return summary
        if guest_row["claimed_by_user_id"] is not None:
            raise HTTPException(
                409,
                {
                    "code": "guest_claimed_refresh",
                    "message": "Guest session has already been claimed. Refresh session.",
                },
            )
        if float(guest_row["expires_at"]) <= now:
            return summary

        guest_owner = f"guest:{guest_row['guest_id']}"
        user_owner = f"user:{user_id}"

        guest_lines = db.execute(
            """
            SELECT c.product_id, c.quantity, i.stock
            FROM carts c
            JOIN inventory i ON i.id = c.product_id
            WHERE c.owner = ?
            ORDER BY c.product_id
            """,
            (guest_owner,),
        ).fetchall()

        merged_items = 0
        for line in guest_lines:
            product_id = int(line["product_id"])
            guest_qty = int(line["quantity"])
            live_stock = int(line["stock"])
            existing_user = db.execute(
                "SELECT quantity FROM carts WHERE owner=? AND product_id=?",
                (user_owner, product_id),
            ).fetchone()
            user_qty = int(existing_user["quantity"]) if existing_user is not None else 0
            requested_qty = user_qty + guest_qty
            cap = min(99, live_stock)
            merged_qty = min(requested_qty, cap)
            if merged_qty <= 0:
                db.execute(
                    "DELETE FROM carts WHERE owner=? AND product_id=?",
                    (user_owner, product_id),
                )
            else:
                db.execute(
                    "INSERT OR REPLACE INTO carts (owner, product_id, quantity) VALUES (?, ?, ?)",
                    (user_owner, product_id, merged_qty),
                )
                merged_items += 1
            if merged_qty < requested_qty:
                reason = "out_of_stock" if live_stock <= 0 else (
                    "clamped_to_stock" if cap == live_stock else "clamped_to_max_qty"
                )
                summary["adjustments"].append(
                    {
                        "product_id": product_id,
                        "requested_qty": requested_qty,
                        "merged_qty": merged_qty,
                        "reason": reason,
                    }
                )

        db.execute("DELETE FROM carts WHERE owner=?", (guest_owner,))

        order_count = db.execute(
            "SELECT COUNT(*) FROM orders WHERE owner=?",
            (guest_owner,),
        ).fetchone()[0]
        if order_count > 0:
            db.execute(
                "UPDATE orders SET owner=? WHERE owner=?",
                (user_owner, guest_owner),
            )
            db.execute(
                "INSERT OR IGNORE INTO claimed_scopes (scope, user_id, claimed_at) VALUES (?, ?, ?)",
                (guest_owner, user_id, now_iso),
            )

        db.execute(
            "UPDATE guest_sessions SET claimed_by_user_id=?, claimed_at=? WHERE token_digest=?",
            (user_id, now_iso, guest_token_digest),
        )
        summary["merged_orders"] = int(order_count)
        summary["merged_items"] = merged_items
        return summary

    def claim_guest_into_user(self, user_id: str, guest_token_digest: str | None) -> dict[str, Any]:
        with self.transaction() as db:
            now = self.now_fn()
            return self.claim_guest_tx(db, user_id, guest_token_digest, now, epoch_to_iso(now))

    def get_profile(self, user_id: str) -> dict[str, Any]:
        with self._readonly() as db:
            user = db.execute(
                "SELECT user_id, email, name, role, prior_returns_90d, created_at FROM users WHERE user_id=?",
                (user_id,),
            ).fetchone()
            if user is None:
                raise HTTPException(404, "User not found.")
            addresses = [
                dict(r)
                for r in db.execute(
                    "SELECT * FROM addresses WHERE user_id=? ORDER BY is_default DESC, created_at DESC",
                    (user_id,),
                ).fetchall()
            ]
            methods = [
                dict(r)
                for r in db.execute(
                    "SELECT * FROM payment_methods WHERE user_id=? ORDER BY is_default DESC, created_at DESC",
                    (user_id,),
                ).fetchall()
            ]
            ledger = [
                dict(r)
                for r in db.execute(
                    "SELECT * FROM store_credit_ledger WHERE user_id=? ORDER BY created_at DESC, rowid DESC",
                    (user_id,),
                ).fetchall()
            ]
            balance = ledger[0]["balance_after_cents"] if ledger else 0
            return {
                "user": dict(user),
                "addresses": addresses,
                "payment_methods": methods,
                "store_credit_balance_cents": int(balance),
                "store_credit_ledger": ledger,
            }

    def update_profile(self, user_id: str, *, name: str) -> dict[str, Any]:
        clean_name = name.strip()
        if not clean_name:
            raise HTTPException(422, "Name cannot be empty.")
        with self.transaction() as db:
            res = db.execute("UPDATE users SET name=? WHERE user_id=?", (clean_name, user_id))
            if not res.rowcount:
                raise HTTPException(404, "User not found.")
        return self.get_profile(user_id)

    def create_address(self, user_id: str, data: dict[str, Any]) -> dict[str, Any]:
        now_iso = epoch_to_iso(self.now_fn())
        address_id = uuid4().hex
        is_default = 1 if data.get("is_default") else 0
        cleaned = {
            "label": str(data["label"]).strip(),
            "recipient_name": str(data["recipient_name"]).strip(),
            "street_address": str(data["street_address"]).strip(),
            "city": str(data["city"]).strip(),
            "region": str(data.get("region", "")).strip(),
            "postal_code": str(data["postal_code"]).strip(),
            "country": str(data.get("country", "US")).strip() or "US",
        }
        for req_field in ("label", "recipient_name", "street_address", "city", "postal_code"):
            if not cleaned[req_field]:
                raise HTTPException(422, f"{req_field} cannot be empty.")
        with self.transaction() as db:
            if is_default:
                db.execute("UPDATE addresses SET is_default=0 WHERE user_id=?", (user_id,))
            else:
                count = db.execute(
                    "SELECT COUNT(*) FROM addresses WHERE user_id=?",
                    (user_id,),
                ).fetchone()[0]
                if count == 0:
                    is_default = 1
            db.execute(
                """
                INSERT INTO addresses (
                    address_id, user_id, label, recipient_name, street_address,
                    city, region, postal_code, country, is_default, created_at
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
                """,
                (
                    address_id,
                    user_id,
                    cleaned["label"],
                    cleaned["recipient_name"],
                    cleaned["street_address"],
                    cleaned["city"],
                    cleaned["region"],
                    cleaned["postal_code"],
                    cleaned["country"],
                    is_default,
                    now_iso,
                ),
            )
            row = db.execute("SELECT * FROM addresses WHERE address_id=?", (address_id,)).fetchone()
            return dict(row)

    def update_address(self, user_id: str, address_id: str, data: dict[str, Any]) -> dict[str, Any]:
        with self.transaction() as db:
            row = db.execute(
                "SELECT * FROM addresses WHERE address_id=? AND user_id=?",
                (address_id, user_id),
            ).fetchone()
            if row is None:
                raise HTTPException(404, "Address not found.")
            merged = dict(row)
            for field in (
                "label",
                "recipient_name",
                "street_address",
                "city",
                "region",
                "postal_code",
                "country",
            ):
                if field in data and data[field] is not None:
                    merged[field] = str(data[field]).strip()
            for req_field in ("label", "recipient_name", "street_address", "city", "postal_code"):
                if not merged[req_field]:
                    raise HTTPException(422, f"{req_field} cannot be empty.")
            if "is_default" in data and data["is_default"] is not None:
                merged["is_default"] = 1 if data["is_default"] else 0
            if merged["is_default"]:
                db.execute("UPDATE addresses SET is_default=0 WHERE user_id=?", (user_id,))
            db.execute(
                """
                UPDATE addresses
                SET label=?, recipient_name=?, street_address=?, city=?, region=?,
                    postal_code=?, country=?, is_default=?
                WHERE address_id=? AND user_id=?
                """,
                (
                    merged["label"],
                    merged["recipient_name"],
                    merged["street_address"],
                    merged["city"],
                    merged["region"],
                    merged["postal_code"],
                    merged["country"],
                    merged["is_default"],
                    address_id,
                    user_id,
                ),
            )
            updated = db.execute("SELECT * FROM addresses WHERE address_id=?", (address_id,)).fetchone()
            return dict(updated)

    def delete_address(self, user_id: str, address_id: str) -> dict[str, Any]:
        with self.transaction() as db:
            res = db.execute(
                "DELETE FROM addresses WHERE address_id=? AND user_id=?",
                (address_id, user_id),
            )
            if not res.rowcount:
                raise HTTPException(404, "Address not found.")
            return {"deleted": True, "address_id": address_id}

    def create_payment_method(self, user_id: str, data: dict[str, Any]) -> dict[str, Any]:
        now_iso = epoch_to_iso(self.now_fn())
        method_id = uuid4().hex
        brand = str(data["brand"]).strip()
        if not brand:
            raise HTTPException(422, "Card brand cannot be empty.")
        is_default = 1 if data.get("is_default") else 0
        with self.transaction() as db:
            if is_default:
                db.execute("UPDATE payment_methods SET is_default=0 WHERE user_id=?", (user_id,))
            else:
                count = db.execute(
                    "SELECT COUNT(*) FROM payment_methods WHERE user_id=?",
                    (user_id,),
                ).fetchone()[0]
                if count == 0:
                    is_default = 1
            db.execute(
                """
                INSERT INTO payment_methods (
                    method_id, user_id, brand, last4, exp_month, exp_year, status, is_default, created_at
                ) VALUES (?,?,?,?,?,?,?,?,?)
                """,
                (
                    method_id,
                    user_id,
                    brand,
                    str(data["last4"]).strip(),
                    int(data["exp_month"]),
                    int(data["exp_year"]),
                    str(data.get("status", "active")),
                    is_default,
                    now_iso,
                ),
            )
            row = db.execute("SELECT * FROM payment_methods WHERE method_id=?", (method_id,)).fetchone()
            return dict(row)

    def update_payment_method(self, user_id: str, method_id: str, data: dict[str, Any]) -> dict[str, Any]:
        with self.transaction() as db:
            row = db.execute(
                "SELECT * FROM payment_methods WHERE method_id=? AND user_id=?",
                (method_id, user_id),
            ).fetchone()
            if row is None:
                raise HTTPException(404, "Payment method not found.")
            status = str(data["status"]) if data.get("status") is not None else str(row["status"])
            if status not in ("active", "expired"):
                raise HTTPException(422, "Payment method status must be 'active' or 'expired'.")
            is_default = (
                (1 if data["is_default"] else 0)
                if data.get("is_default") is not None
                else int(row["is_default"])
            )
            if is_default:
                db.execute("UPDATE payment_methods SET is_default=0 WHERE user_id=?", (user_id,))
            db.execute(
                "UPDATE payment_methods SET status=?, is_default=? WHERE method_id=? AND user_id=?",
                (status, is_default, method_id, user_id),
            )
            updated = db.execute("SELECT * FROM payment_methods WHERE method_id=?", (method_id,)).fetchone()
            return dict(updated)

"""Deterministic offline seeder for Sightcart sandbox demo personas."""

from __future__ import annotations

import json
from typing import Any
from uuid import uuid4

from auth import hash_password
from commerce import Commerce, compute_cart_hash, epoch_to_iso
from policy_catalog import collection_to_tier

DEMO_PASSWORD = "SightcartDemo!2026"

DEMO_ACCOUNTS = (
    {
        "user_id": "user-ava-demo",
        "email": "ava@sightcart.demo",
        "name": "Ava Lin",
        "role": "customer",
        "prior_returns_90d": 0,
    },
    {
        "user_id": "user-liam-demo",
        "email": "liam@sightcart.demo",
        "name": "Liam Vance",
        "role": "customer",
        "prior_returns_90d": 3,
    },
    {
        "user_id": "user-ops-demo",
        "email": "ops@sightcart.demo",
        "name": "Morgan Reyes",
        "role": "ops_reviewer",
        "prior_returns_90d": 0,
    },
)


def _pick_product(
    products: dict[int, Any], *, collection: str | None = None, min_price_cents: int = 0
) -> Any:
    ordered = sorted(products.values(), key=lambda p: (p.featured, p.id))
    for prod in ordered:
        if (
            prod.stock > 0
            and (collection is None or prod.collection == collection)
            and prod.price_cents >= min_price_cents
        ):
            return prod
    for prod in ordered:
        if prod.stock > 0 and prod.price_cents >= min_price_cents:
            return prod
    return ordered[0]


def _seed_delivered_order(
    db,
    *,
    order_id: str,
    user_id: str,
    request_id: str,
    product: Any,
    quantity: int,
    policy_version: str,
    created_at_iso: str,
    shipped_at_iso: str,
    delivered_at_iso: str,
    address_dict: dict[str, Any],
) -> None:
    existing = db.execute("SELECT 1 FROM orders WHERE id=?", (order_id,)).fetchone()
    if existing is not None:
        return
    owner = f"user:{user_id}"
    prod_dict = product.model_dump()
    lines = [{"product": prod_dict, "quantity": quantity}]
    total = int(product.price_cents) * quantity
    cart_hash = compute_cart_hash([(int(product.id), quantity, int(product.price_cents))])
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
            owner,
            request_id,
            cart_hash,
            "delivered",
            total,
            json.dumps(lines),
            9999999999.0,
            policy_version,
            "active",
            0,
            json.dumps(address_dict),
            created_at_iso,
            shipped_at_iso,
            delivered_at_iso,
            None,
        ),
    )
    tier = collection_to_tier(product.collection, tags=product.tags, kind=product.kind)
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
            tier,
            json.dumps(prod_dict),
        ),
    )


def seed_demo_accounts(commerce: Commerce) -> None:
    """Idempotently seed Ava, Liam, and Ops demo accounts outside/before requests."""
    # Pre-compute scrypt hashes outside SQLite write lock
    hashes = {acct["user_id"]: hash_password(DEMO_PASSWORD) for acct in DEMO_ACCOUNTS}
    now = commerce.now_fn()
    now_iso = epoch_to_iso(now)

    v1_created = min("2026-10-15T14:00:00Z", epoch_to_iso(now - 15 * 86400))
    v1_shipped = epoch_to_iso(now - 12 * 86400)
    v1_delivered = epoch_to_iso(now - 10 * 86400)

    v2_created = max("2026-11-15T10:00:00Z", epoch_to_iso(now - 5 * 86400))
    v2_shipped = max("2026-11-16T10:00:00Z", epoch_to_iso(now - 3 * 86400))
    v2_delivered = max("2026-11-17T10:00:00Z", epoch_to_iso(now - 2 * 86400))

    audio_sku = _pick_product(commerce.products, collection="audio")
    high_value_sku = _pick_product(commerce.products, collection="computers", min_price_cents=15_001)
    if high_value_sku.price_cents <= 15_000:
        high_value_sku = _pick_product(commerce.products, min_price_cents=15_001)
    liam_sku = _pick_product(commerce.products, collection="workspace")

    ava_addr = {
        "address_id": "addr-ava-home",
        "label": "Home Studio",
        "recipient_name": "Ava Lin",
        "street_address": "440 Market St Ste 3B",
        "city": "San Francisco",
        "region": "CA",
        "postal_code": "94111",
        "country": "US",
    }

    with commerce.transaction() as db:
        for acct in DEMO_ACCOUNTS:
            db.execute(
                """
                INSERT OR IGNORE INTO users (
                    user_id, email, name, password_hash, role, prior_returns_90d, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    acct["user_id"],
                    acct["email"],
                    acct["name"],
                    hashes[acct["user_id"]],
                    acct["role"],
                    acct["prior_returns_90d"],
                    now_iso,
                ),
            )

        # Ava addresses, payment method, and $15.00 store credit
        db.execute(
            """
            INSERT OR IGNORE INTO addresses (
                address_id, user_id, label, recipient_name, street_address,
                city, region, postal_code, country, is_default, created_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                "addr-ava-home",
                "user-ava-demo",
                ava_addr["label"],
                ava_addr["recipient_name"],
                ava_addr["street_address"],
                ava_addr["city"],
                ava_addr["region"],
                ava_addr["postal_code"],
                ava_addr["country"],
                1,
                now_iso,
            ),
        )
        db.execute(
            """
            INSERT OR IGNORE INTO addresses (
                address_id, user_id, label, recipient_name, street_address,
                city, region, postal_code, country, is_default, created_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                "addr-ava-studio",
                "user-ava-demo",
                "Design Lab",
                "Ava Lin",
                "88 Colin P Kelly Jr St",
                "San Francisco",
                "CA",
                "94107",
                "US",
                0,
                now_iso,
            ),
        )
        db.execute(
            """
            INSERT OR IGNORE INTO payment_methods (
                method_id, user_id, brand, last4, exp_month, exp_year, status, is_default, created_at
            ) VALUES (?,?,?,?,?,?,?,?,?)
            """,
            ("pm-ava-visa", "user-ava-demo", "Visa", "4242", 8, 2029, "active", 1, now_iso),
        )
        db.execute(
            """
            INSERT OR IGNORE INTO store_credit_ledger (
                entry_id, user_id, case_id, proposal_id, delta_cents, balance_after_cents, reason, created_at
            ) VALUES (?,?,?,?,?,?,?,?)
            """,
            (
                "seed-ava-credit-1",
                "user-ava-demo",
                None,
                "seed:ava:welcome_credit",
                1500,
                1500,
                "Welcome studio credit",
                now_iso,
            ),
        )

        # Ava v1.0 & v2.0 delivered orders
        _seed_delivered_order(
            db,
            order_id="ord-ava-v1-audio",
            user_id="user-ava-demo",
            request_id="seed-ava-v1-req",
            product=audio_sku,
            quantity=1,
            policy_version="v1.0",
            created_at_iso=v1_created,
            shipped_at_iso=v1_shipped,
            delivered_at_iso=v1_delivered,
            address_dict=ava_addr,
        )
        _seed_delivered_order(
            db,
            order_id="ord-ava-v2-high",
            user_id="user-ava-demo",
            request_id="seed-ava-v2-req",
            product=high_value_sku,
            quantity=1,
            policy_version="v2.0",
            created_at_iso=v2_created,
            shipped_at_iso=v2_shipped,
            delivered_at_iso=v2_delivered,
            address_dict=ava_addr,
        )

        # Liam address, card & delivered order
        liam_addr = {
            "address_id": "addr-liam-home",
            "label": "Apartment",
            "recipient_name": "Liam Vance",
            "street_address": "112 Mercer St",
            "city": "New York",
            "region": "NY",
            "postal_code": "10012",
            "country": "US",
        }
        db.execute(
            """
            INSERT OR IGNORE INTO addresses (
                address_id, user_id, label, recipient_name, street_address,
                city, region, postal_code, country, is_default, created_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
            """,
            (
                "addr-liam-home",
                "user-liam-demo",
                liam_addr["label"],
                liam_addr["recipient_name"],
                liam_addr["street_address"],
                liam_addr["city"],
                liam_addr["region"],
                liam_addr["postal_code"],
                liam_addr["country"],
                1,
                now_iso,
            ),
        )
        db.execute(
            """
            INSERT OR IGNORE INTO payment_methods (
                method_id, user_id, brand, last4, exp_month, exp_year, status, is_default, created_at
            ) VALUES (?,?,?,?,?,?,?,?,?)
            """,
            ("pm-liam-mc", "user-liam-demo", "Mastercard", "8811", 5, 2028, "active", 1, now_iso),
        )
        _seed_delivered_order(
            db,
            order_id="ord-liam-v2-desk",
            user_id="user-liam-demo",
            request_id=f"seed-liam-{uuid4().hex[:8]}",
            product=liam_sku,
            quantity=1,
            policy_version="v2.0",
            created_at_iso=v2_created,
            shipped_at_iso=v2_shipped,
            delivered_at_iso=v2_delivered,
            address_dict=liam_addr,
        )

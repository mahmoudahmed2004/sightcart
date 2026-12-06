"""Tests for scrypt auth, opaque session cookies, demo seeding, and atomic guest-to-user merge."""

from pathlib import Path
from typing import Annotated

import pytest
from fastapi import Depends, FastAPI, Request
from fastapi.testclient import TestClient

from auth import (
    IdentityService,
    Principal,
    auth_middleware_handler,
    auth_router,
    hash_password,
    verify_password,
)
from commerce import Commerce
from demo_seed import DEMO_PASSWORD, seed_demo_accounts
from vendor.product_reranker.store import read_catalog


@pytest.fixture(scope="module")
def catalog_products():
    return {p.id: p for p in read_catalog(Path("data/catalog.json"))}


def _build_test_app(tmp_path: Path, products: dict) -> tuple[FastAPI, Commerce, IdentityService]:
    commerce = Commerce(tmp_path / "store.sqlite3", products)
    identity = IdentityService(commerce, demo_mode=True, csrf_mode="strict")
    app = FastAPI()
    app.state.commerce = commerce
    app.state.identity = identity

    @app.middleware("http")
    async def _mw(request: Request, call_next):
        return await auth_middleware_handler(request, call_next, identity)

    app.include_router(auth_router())

    @app.get("/api/cart")
    def get_cart(
        request: Request,
        principal: Annotated[Principal, Depends(identity.require_principal)],
    ):
        return commerce.cart(principal.owner)

    @app.post("/api/cart/items")
    def post_cart(
        product_id: int,
        quantity: int,
        principal: Annotated[Principal, Depends(identity.require_principal)],
    ):
        return commerce.cart(principal.owner, (product_id, quantity))

    return app, commerce, identity


def test_scrypt_password_hashing_and_verification():
    encoded = hash_password("CorrectHorse!2026")
    assert encoded.startswith("scrypt$16384$8$1$")
    assert verify_password("CorrectHorse!2026", encoded) is True
    assert verify_password("WrongPassword", encoded) is False
    assert verify_password("CorrectHorse!2026", "malformed") is False


def test_merge_preserves_checkout_scope_on_duplicate_request_id(tmp_path, catalog_products):
    commerce = Commerce(tmp_path / "store.sqlite3", catalog_products)
    identity = IdentityService(commerce, demo_mode=False, csrf_mode="strict")
    p = next(x for x in catalog_products.values() if x.stock >= 4)

    # User signs up & checks out request_id="same-key"
    user_p, _, _, _ = identity.signup("alex@example.com", "Alex", "Password!2026", guest_token_digest=None)
    commerce.cart(user_p.owner, (p.id, 1))
    user_order = commerce.checkout(user_p.owner, "same-key", p.price_cents)

    # Separate guest checks out request_id="same-key"
    guest_p, _raw_guest = identity.issue_guest_session()
    commerce.cart(guest_p.owner, (p.id, 1))
    guest_order = commerce.checkout(guest_p.owner, "same-key", p.price_cents)

    # Guest signs into existing user account -> merges both orders without UNIQUE collision
    logged_in_p, _, _, summary = identity.login(
        "alex@example.com",
        "Password!2026",
        guest_token_digest=guest_p.token_digest,
    )
    assert summary["merged_orders"] == 1
    orders_after_merge = commerce.orders(logged_in_p.owner)
    assert len(orders_after_merge) == 2
    assert {o["id"] for o in orders_after_merge} == {user_order["id"], guest_order["id"]}
    assert {o["checkout_scope"] for o in orders_after_merge} == {user_p.owner, guest_p.owner}

    # Replaying checkout with claimed guest scope succeeds idempotently
    replayed = commerce.checkout(
        logged_in_p.owner,
        "same-key",
        p.price_cents,
        checkout_scope=guest_p.owner,
    )
    assert replayed["id"] == guest_order["id"]


def test_cart_merge_clamps_to_stock_and_reports_adjustments(tmp_path, catalog_products):
    # Pick a SKU with small stock or set stock=3 for deterministic clamping test
    p = next(x for x in catalog_products.values() if x.stock >= 3)
    commerce = Commerce(tmp_path / "store.sqlite3", catalog_products)
    with commerce.transaction() as db:
        db.execute("UPDATE inventory SET stock=3 WHERE id=?", (p.id,))

    identity = IdentityService(commerce, demo_mode=False, csrf_mode="strict")
    user_p, _, _, _ = identity.signup("clamp@example.com", "Clamp", "Password!2026", guest_token_digest=None)
    commerce.cart(user_p.owner, (p.id, 2))

    guest_p, _ = identity.issue_guest_session()
    commerce.cart(guest_p.owner, (p.id, 2))

    _, _, _, merge_summary = identity.login(
        "clamp@example.com",
        "Password!2026",
        guest_token_digest=guest_p.token_digest,
    )
    merged_cart = commerce.cart(user_p.owner)
    assert len(merged_cart["items"]) == 1
    assert merged_cart["items"][0]["quantity"] == 3
    assert len(merge_summary["adjustments"]) == 1
    assert merge_summary["adjustments"][0]["requested_qty"] == 4
    assert merge_summary["adjustments"][0]["merged_qty"] == 3
    assert merge_summary["adjustments"][0]["reason"] == "clamped_to_stock"


def test_stale_claimed_guest_and_invalid_session_fail_closed(tmp_path, catalog_products):
    app, commerce, _ = _build_test_app(tmp_path, catalog_products)
    p = next(x for x in catalog_products.values() if x.stock >= 2)

    with TestClient(app) as client, TestClient(app) as stale_client:
        # 1. Guest session A gets cookie + adds item
        me_a = client.get("/api/auth/me").json()
        guest_cookie = client.cookies.get("sightcart_guest")
        assert guest_cookie
        client.post(
            f"/api/cart/items?product_id={p.id}&quantity=1",
            headers={"X-Sightcart-CSRF": me_a["csrf_token"]},
        ).raise_for_status()

        # Copy same guest cookie onto stale_client (simulating a second concurrent tab)
        stale_client.cookies.set("sightcart_guest", guest_cookie)

        # 2. Client signs up -> claims guest session A
        signup_resp = client.post(
            "/api/auth/signup",
            json={"email": "newuser@example.com", "name": "New User", "password": "Password!2026"},
            headers={"X-Sightcart-CSRF": me_a["csrf_token"]},
        )
        assert signup_resp.status_code == 200
        assert signup_resp.json()["user"]["role"] == "customer"

        # 3. Stale tab still bearing retired sightcart_guest cookie receives 409 guest_claimed_refresh
        stale_resp = stale_client.get("/api/cart")
        assert stale_resp.status_code == 409
        assert stale_resp.json()["detail"]["code"] == "guest_claimed_refresh"

        # 4. Tampered sightcart_session cookie fails closed with 401 (never falls back to guest)
        bad_client = TestClient(app)
        bad_client.cookies.set("sightcart_session", "tampered-invalid-token")
        bad_session_resp = bad_client.get("/api/cart")
        assert bad_session_resp.status_code == 401


def test_demo_seed_personas_and_switch_isolation(tmp_path, catalog_products):
    app, commerce, _ = _build_test_app(tmp_path, catalog_products)
    seed_demo_accounts(commerce)
    # Idempotent re-seed
    seed_demo_accounts(commerce)

    ava_orders = commerce.orders("user:user-ava-demo")
    assert {o["policy_version"] for o in ava_orders} == {"v1.0", "v2.0"}
    assert all(o["status"] == "delivered" for o in ava_orders)

    with TestClient(app) as client:
        me = client.get("/api/auth/me").json()
        p = next(x for x in catalog_products.values() if x.stock >= 2)
        client.post(
            f"/api/cart/items?product_id={p.id}&quantity=1",
            headers={"X-Sightcart-CSRF": me["csrf_token"]},
        ).raise_for_status()

        # Switch to Ava -> must NOT merge guest cart
        sw_ava = client.post(
            "/api/auth/demo-switch",
            json={"email": "ava@sightcart.demo"},
            headers={"X-Sightcart-CSRF": me["csrf_token"]},
        )
        assert sw_ava.status_code == 200
        ava_data = sw_ava.json()
        assert ava_data["user"]["email"] == "ava@sightcart.demo"
        assert client.get("/api/cart").json()["items"] == []

        # Switch to Liam -> prior_returns_90d == 3
        sw_liam = client.post(
            "/api/auth/demo-switch",
            json={"email": "liam@sightcart.demo"},
            headers={"X-Sightcart-CSRF": ava_data["csrf_token"]},
        )
        assert sw_liam.status_code == 200
        assert sw_liam.json()["user"]["prior_returns_90d"] == 3

        # Switch to Ops -> role == ops_reviewer
        sw_ops = client.post(
            "/api/auth/demo-switch",
            json={"email": "ops@sightcart.demo"},
            headers={"X-Sightcart-CSRF": sw_liam.json()["csrf_token"]},
        )
        assert sw_ops.status_code == 200
        assert sw_ops.json()["user"]["role"] == "ops_reviewer"
        ops_user = commerce.get_user_by_email("ops@sightcart.demo")
        assert ops_user is not None
        assert verify_password(DEMO_PASSWORD, ops_user["password_hash"])

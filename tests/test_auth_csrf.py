"""Tests for dual-profile CSRF & origin validation (strict vs loopback smoke_compat)."""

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
)
from commerce import Commerce
from vendor.product_reranker.store import read_catalog


@pytest.fixture(scope="module")
def catalog_products():
    return {p.id: p for p in read_catalog(Path("data/catalog.json"))}


def _build_csrf_app(tmp_path: Path, products: dict, *, csrf_mode: str) -> FastAPI:
    commerce = Commerce(tmp_path / f"{csrf_mode}.sqlite3", products)
    identity = IdentityService(commerce, demo_mode=True, csrf_mode=csrf_mode)
    app = FastAPI()
    app.state.commerce = commerce
    app.state.identity = identity

    @app.middleware("http")
    async def _mw(request: Request, call_next):
        return await auth_middleware_handler(request, call_next, identity)

    app.include_router(auth_router())

    @app.post("/api/cart/items")
    def cart_items(
        product_id: int,
        quantity: int,
        principal: Annotated[Principal, Depends(identity.require_principal)],
    ):
        return commerce.cart(principal.owner, (product_id, quantity))

    @app.post("/api/checkout")
    def checkout(
        request_id: str,
        expected_total_cents: int,
        principal: Annotated[Principal, Depends(identity.require_principal)],
    ):
        return commerce.checkout(principal.owner, request_id, expected_total_cents)

    @app.post("/api/orders/{order_id}/{action}")
    def order_action(
        order_id: str,
        action: str,
        principal: Annotated[Principal, Depends(identity.require_principal)],
    ):
        return commerce.orders(principal.owner, order_id, action)  # type: ignore[arg-type]

    @app.post("/api/profile/addresses")
    def add_address(principal: Annotated[Principal, Depends(identity.require_customer)]):
        return {"ok": True}

    @app.post("/api/store/visual-search")
    def visual_search():
        return {"products": []}

    return app


def test_strict_csrf_blocks_cross_site_null_origin_and_missing_header(tmp_path, catalog_products):
    app = _build_csrf_app(tmp_path, catalog_products, csrf_mode="strict")
    p = next(x for x in catalog_products.values() if x.stock >= 2)

    with TestClient(app) as client:
        me = client.get("/api/auth/me").json()
        csrf = me["csrf_token"]

        # Missing CSRF header -> 403
        r_missing = client.post(f"/api/cart/items?product_id={p.id}&quantity=1")
        assert r_missing.status_code == 403

        # Wrong CSRF header -> 403
        r_bad = client.post(
            f"/api/cart/items?product_id={p.id}&quantity=1",
            headers={"X-Sightcart-CSRF": "bad-token"},
        )
        assert r_bad.status_code == 403

        # Sec-Fetch-Site: cross-site -> 403 even with valid token
        r_cross = client.post(
            f"/api/cart/items?product_id={p.id}&quantity=1",
            headers={"X-Sightcart-CSRF": csrf, "Sec-Fetch-Site": "cross-site"},
        )
        assert r_cross.status_code == 403

        # Origin: null -> 403
        r_null = client.post(
            f"/api/cart/items?product_id={p.id}&quantity=1",
            headers={"X-Sightcart-CSRF": csrf, "Origin": "null"},
        )
        assert r_null.status_code == 403

        # Foreign Origin -> 403
        r_foreign = client.post(
            f"/api/cart/items?product_id={p.id}&quantity=1",
            headers={"X-Sightcart-CSRF": csrf, "Origin": "https://evil.example"},
        )
        assert r_foreign.status_code == 403

        # Foreign Referer -> 403
        r_ref = client.post(
            f"/api/cart/items?product_id={p.id}&quantity=1",
            headers={"X-Sightcart-CSRF": csrf, "Referer": "https://evil.example/checkout"},
        )
        assert r_ref.status_code == 403

        # Same-origin with valid CSRF header -> 200
        r_ok = client.post(
            f"/api/cart/items?product_id={p.id}&quantity=1",
            headers={"X-Sightcart-CSRF": csrf, "Origin": "http://testserver"},
        )
        assert r_ok.status_code == 200

        # Stateless visual-search exempt from CSRF
        r_vis = client.post("/api/store/visual-search")
        assert r_vis.status_code == 200


def test_smoke_compat_allows_headless_loopback_guest_post_only(tmp_path, catalog_products):
    app = _build_csrf_app(tmp_path, catalog_products, csrf_mode="smoke_compat")
    p = next(x for x in catalog_products.values() if x.stock >= 2)

    with TestClient(app) as client:
        # Must first hold a valid guest session (e.g. GET /api/auth/me)
        me = client.get("/api/auth/me").json()
        csrf = me["csrf_token"]

        # Headless loopback guest POST without Origin/Referer/Sec-Fetch-Site -> allowed on smoke paths
        r_cart = client.post(f"/api/cart/items?product_id={p.id}&quantity=1")
        assert r_cart.status_code == 200

        r_co = client.post(
            f"/api/checkout?request_id=smoke-req-1&expected_total_cents={p.price_cents}"
        )
        assert r_co.status_code == 200
        order_id = r_co.json()["id"]

        assert client.post(f"/api/orders/{order_id}/pay").status_code == 200
        assert client.post(f"/api/orders/{order_id}/refund").status_code == 200

        # Browser-origin header without CSRF token -> rejected even in smoke_compat
        r_origin = client.post(
            f"/api/cart/items?product_id={p.id}&quantity=1",
            headers={"Origin": "http://testserver"},
        )
        assert r_origin.status_code == 403

        # X-Forwarded-* proxy header disables smoke_compat -> rejected 403
        r_fwd = client.post(
            f"/api/cart/items?product_id={p.id}&quantity=1",
            headers={"X-Forwarded-For": "203.0.113.5"},
        )
        assert r_fwd.status_code == 403

        # Non-smoke path (e.g. signup) without CSRF header -> rejected 403
        r_signup_no_csrf = client.post(
            "/api/auth/signup",
            json={"email": "u@example.com", "name": "U", "password": "Password!2026"},
        )
        assert r_signup_no_csrf.status_code == 403

        # Authenticated session cannot use smoke_compat bypass
        r_signup = client.post(
            "/api/auth/signup",
            json={"email": "u@example.com", "name": "U", "password": "Password!2026"},
            headers={"X-Sightcart-CSRF": csrf},
        )
        assert r_signup.status_code == 200
        assert client.post(f"/api/cart/items?product_id={p.id}&quantity=1").status_code == 403

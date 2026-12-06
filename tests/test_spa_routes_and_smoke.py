"""End-to-end tests for SPA deep-link routes, ES module assets, local images, and E2E flow."""

from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

import server
from policy_catalog import resolve_policy_version


@pytest.fixture()
def spa_client(tmp_path, monkeypatch):
    db_path = tmp_path / "spa_e2e.sqlite3"
    monkeypatch.setenv("SIGHTCART_DB", str(db_path))
    monkeypatch.setenv("SIGHTCART_DEMO_MODE", "1")
    monkeypatch.setenv("SIGHTCART_EAGER_VISION", "0")
    monkeypatch.setenv("SIGHTCART_CSRF_MODE", "strict")
    with TestClient(server.app) as client:
        yield client


def test_spa_routes_serve_root_relative_es_modules_and_shell_hooks(spa_client):
    catalog = spa_client.get("/api/store/catalog").json()["products"]
    slug = catalog[0]["slug"]

    for path in ("/", "/store/", f"/store/p/{slug}"):
        resp = spa_client.get(path)
        assert resp.status_code == 200, f"Expected 200 on {path}"
        html = resp.text
        assert 'href="/style.css"' in html
        assert 'href="/assets/css/platform.css"' in html
        assert 'type="module" src="/app.js"' in html
        assert 'id="nav-profile-btn"' in html
        assert 'id="nav-ops-btn"' in html
        assert 'id="nav-copilot-btn"' in html
        assert 'id="nav-account-btn"' in html
        assert 'id="auth-dialog"' in html
        # Modern Web Guidance: native modal <dialog> must not carry redundant role="dialog" or aria-modal
        assert 'role="dialog"' not in html
        assert 'aria-modal' not in html

    missing = spa_client.get("/store/p/nonexistent-product-slug-xyz")
    assert missing.status_code == 404

    ops_redir = spa_client.get("/ops", follow_redirects=False)
    assert ops_redir.status_code in (302, 307)
    assert ops_redir.headers["location"] == "/?view=ops"


def test_all_css_and_es_module_assets_return_200(spa_client):
    asset_paths = (
        "/style.css",
        "/app.js",
        "/assets/css/platform.css",
        "/assets/js/api.js",
        "/assets/js/session.js",
        "/assets/js/dialog.js",
        "/assets/js/auth-drawer.js",
        "/assets/js/profile-view.js",
        "/assets/js/product-enhancements.js",
    )
    for asset in asset_paths:
        resp = spa_client.get(asset)
        assert resp.status_code == 200, f"Missing asset route {asset}"
        assert len(resp.text.strip()) > 20


def test_catalog_and_pdp_contain_zero_raw_dummyjson_urls(spa_client):
    catalog_resp = spa_client.get("/api/store/catalog")
    assert catalog_resp.status_code == 200
    products = catalog_resp.json()["products"]
    assert len(products) >= 1

    for prod in products:
        assert prod["image"].startswith("/catalog-images/")
        assert "cdn.dummyjson.com" not in prod["image"]
        for img_url in prod["images"]:
            assert img_url.startswith("/catalog-images/")
            assert "cdn.dummyjson.com" not in img_url

    sample = products[0]
    pdp = spa_client.get(f"/api/store/products/{sample['slug']}").json()
    assert pdp["product"]["images"][0] == f"/catalog-images/{sample['id']}.webp"
    assert pdp["policy_badge"]["policy_version"] in ("v1.0", "v2.0")


def test_e2e_guest_cart_checkout_signin_merge_delivery_and_profile(spa_client):
    # 1. Guest browses catalog, gets CSRF via /api/auth/me, adds item to cart & checks out
    me = spa_client.get("/api/auth/me").json()
    assert me["authenticated"] is False
    guest_csrf = me["csrf_token"]
    assert guest_csrf

    products = spa_client.get("/api/store/catalog").json()["products"]
    item_a = next(p for p in products if p["stock"] >= 3)
    item_b = next(p for p in products if p["id"] != item_a["id"] and p["stock"] >= 2)

    spa_client.post(
        "/api/cart/items",
        json={"product_id": item_a["id"], "quantity": 1},
        headers={"X-Sightcart-CSRF": guest_csrf},
    ).raise_for_status()

    guest_order = spa_client.post(
        "/api/checkout",
        json={"request_id": uuid4().hex, "expected_total_cents": item_a["price_cents"]},
        headers={"X-Sightcart-CSRF": guest_csrf},
    ).json()
    assert guest_order["status"] == "pending"
    assert guest_order["policy_version"] == resolve_policy_version(guest_order["created_at_iso"])

    # Add a second item to guest cart before signing up so both cart and order merge atomically
    spa_client.post(
        "/api/cart/items",
        json={"product_id": item_b["id"], "quantity": 1},
        headers={"X-Sightcart-CSRF": guest_csrf},
    ).raise_for_status()

    # 2. Sign up -> merges guest cart + guest order into authenticated account
    signup = spa_client.post(
        "/api/auth/signup",
        json={"email": "e2e-shopper@example.com", "name": "E2E Shopper", "password": "Password!2026"},
        headers={"X-Sightcart-CSRF": guest_csrf},
    )
    assert signup.status_code == 200
    signup_body = signup.json()
    assert signup_body["authenticated"] is True
    assert signup_body["merge_summary"]["merged_orders"] == 1
    assert signup_body["merge_summary"]["merged_items"] == 1
    user_csrf = signup_body["csrf_token"]

    cart_after = spa_client.get("/api/cart").json()
    assert len(cart_after["items"]) == 1
    assert cart_after["items"][0]["product"]["id"] == item_b["id"]

    # 3. Pay merged order and progress fulfillment: paid -> shipped -> delivered
    spa_client.post(
        f"/api/orders/{guest_order['id']}/pay",
        headers={"X-Sightcart-CSRF": user_csrf},
    ).raise_for_status()
    spa_client.post(
        f"/api/orders/{guest_order['id']}/simulate-fulfillment",
        json={"stage": "ship"},
        headers={"X-Sightcart-CSRF": user_csrf},
    ).raise_for_status()
    delivered = spa_client.post(
        f"/api/orders/{guest_order['id']}/simulate-fulfillment",
        json={"stage": "deliver"},
        headers={"X-Sightcart-CSRF": user_csrf},
    ).json()
    assert delivered["status"] == "delivered"
    assert delivered["delivered_at_iso"] is not None

    # 4. Profile endpoint reflects user, merged delivered order, and address management
    spa_client.post(
        "/api/profile/addresses",
        json={
            "label": "Studio",
            "recipient_name": "E2E Shopper",
            "street_address": "500 Howard St",
            "city": "San Francisco",
            "region": "CA",
            "postal_code": "94105",
            "country": "US",
            "is_default": True,
        },
        headers={"X-Sightcart-CSRF": user_csrf},
    ).raise_for_status()

    profile = spa_client.get("/api/profile").json()
    assert profile["user"]["email"] == "e2e-shopper@example.com"
    assert len(profile["addresses"]) == 1
    assert len(profile["orders"]) == 1
    assert profile["orders"][0]["id"] == guest_order["id"]
    assert profile["orders"][0]["status"] == "delivered"
    assert profile["orders"][0]["policy_version"] == guest_order["policy_version"]

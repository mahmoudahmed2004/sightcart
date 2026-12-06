"""Integration tests for storefront APIs, local PDP gallery, live-stock ranking, and profile routes."""

from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

import server


@pytest.fixture()
def api_env(tmp_path, monkeypatch):
    db_path = tmp_path / "store.sqlite3"
    monkeypatch.setenv("SIGHTCART_DB", str(db_path))
    monkeypatch.setenv("SIGHTCART_DEMO_MODE", "1")
    monkeypatch.setenv("SIGHTCART_EAGER_VISION", "0")
    monkeypatch.setenv("SIGHTCART_CSRF_MODE", "strict")
    with TestClient(server.app) as client:
        yield client, tmp_path


def test_pdp_local_gallery_discovery_ignores_external_cdns(tmp_path, monkeypatch):
    gallery_dir = tmp_path / "catalog-images"
    gallery_dir.mkdir(parents=True, exist_ok=True)
    pid = 1
    for name in (f"{pid}.webp", f"{pid}-2.webp", f"{pid}-10.webp", f"{pid}-3.webp", f"{pid}-thumb.webp"):
        (gallery_dir / name).write_bytes(b"RIFFdemoWEBP")

    discovered = server.discover_local_gallery(pid, gallery_dir)
    assert discovered == [
        "/catalog-images/1.webp",
        "/catalog-images/1-2.webp",
        "/catalog-images/1-3.webp",
        "/catalog-images/1-10.webp",
    ]
    assert all(url.startswith("/catalog-images/") for url in discovered)

    # Verify lifespan wires local gallery onto Product.images without external URLs
    monkeypatch.setenv("SIGHTCART_DB", str(tmp_path / "store2.sqlite3"))
    monkeypatch.setenv("SIGHTCART_EAGER_VISION", "0")
    monkeypatch.setenv("SIGHTCART_DEMO_MODE", "1")
    with TestClient(server.app) as client:
        catalog = client.get("/api/store/catalog").json()["products"]
        first = catalog[0]
        pdp = client.get(f"/api/store/products/{first['slug']}").json()
        assert pdp["product"]["images"][0] == f"/catalog-images/{first['id']}.webp"
        assert all(img.startswith("/catalog-images/") for img in pdp["product"]["images"])
        assert pdp["policy_badge"]["policy_version"] == "v2.0"


def test_sold_out_sku_excluded_before_catalog_ranking(api_env):
    client, _ = api_env
    me = client.get("/api/auth/me").json()
    csrf = me["csrf_token"]

    lamps = client.get("/api/store/catalog?q=lamp&rank=reranked").json()["products"]
    target = next(p for p in lamps if 0 < p["stock"] <= 99)

    # Buy entire remaining stock of target lamp
    client.post(
        "/api/cart/items",
        json={"product_id": target["id"], "quantity": target["stock"]},
        headers={"X-Sightcart-CSRF": csrf},
    ).raise_for_status()
    order = client.post(
        "/api/checkout",
        json={"request_id": uuid4().hex, "expected_total_cents": target["stock"] * target["price_cents"]},
        headers={"X-Sightcart-CSRF": csrf},
    ).json()

    after_search = client.get("/api/store/catalog?q=lamp&rank=reranked").json()["products"]
    assert all(p["id"] != target["id"] for p in after_search)

    # Cancel pending order -> stock restored -> item reappears in ranked search
    client.post(f"/api/orders/{order['id']}/cancel", headers={"X-Sightcart-CSRF": csrf}).raise_for_status()
    restored_search = client.get("/api/store/catalog?q=lamp&rank=reranked").json()["products"]
    assert any(p["id"] == target["id"] for p in restored_search)


def test_profile_addresses_cards_and_simulate_fulfillment_flow(api_env):
    client, _ = api_env
    me = client.get("/api/auth/me").json()
    guest_csrf = me["csrf_token"]

    # Unauthenticated profile fails closed 401
    assert client.get("/api/profile").status_code == 401

    # Sign up
    signup = client.post(
        "/api/auth/signup",
        json={"email": "shopper@example.com", "name": "Shopper One", "password": "Password!2026"},
        headers={"X-Sightcart-CSRF": guest_csrf},
    )
    assert signup.status_code == 200
    csrf = signup.json()["csrf_token"]

    # Add address & card
    addr = client.post(
        "/api/profile/addresses",
        json={
            "label": "Home",
            "recipient_name": "Shopper One",
            "street_address": "100 Main St",
            "city": "Austin",
            "region": "TX",
            "postal_code": "78701",
            "country": "US",
            "is_default": True,
        },
        headers={"X-Sightcart-CSRF": csrf},
    )
    assert addr.status_code == 200
    addr_id = addr.json()["address_id"]

    pm = client.post(
        "/api/profile/payment-methods",
        json={"brand": "Visa", "last4": "4242", "exp_month": 12, "exp_year": 2029, "is_default": True},
        headers={"X-Sightcart-CSRF": csrf},
    )
    assert pm.status_code == 200
    pm_id = pm.json()["method_id"]

    toggled = client.patch(
        f"/api/profile/payment-methods/{pm_id}",
        json={"status": "expired"},
        headers={"X-Sightcart-CSRF": csrf},
    )
    assert toggled.status_code == 200
    assert toggled.json()["status"] == "expired"

    client.patch(
        f"/api/profile/payment-methods/{pm_id}",
        json={"status": "active"},
        headers={"X-Sightcart-CSRF": csrf},
    ).raise_for_status()

    profile = client.get("/api/profile").json()
    assert len(profile["addresses"]) == 1
    assert profile["addresses"][0]["address_id"] == addr_id
    assert profile["payment_methods"][0]["status"] == "active"

    # Checkout, pay, ship, deliver
    prod = next(p for p in client.get("/api/store/catalog").json()["products"] if p["stock"] >= 1)
    client.post(
        "/api/cart/items",
        json={"product_id": prod["id"], "quantity": 1},
        headers={"X-Sightcart-CSRF": csrf},
    ).raise_for_status()
    order = client.post(
        "/api/checkout",
        json={
            "request_id": uuid4().hex,
            "expected_total_cents": prod["price_cents"],
            "shipping_address": profile["addresses"][0],
        },
        headers={"X-Sightcart-CSRF": csrf},
    ).json()
    assert order["shipping_address"]["postal_code"] == "78701"

    client.post(f"/api/orders/{order['id']}/pay", headers={"X-Sightcart-CSRF": csrf}).raise_for_status()
    shipped = client.post(
        f"/api/orders/{order['id']}/simulate-fulfillment",
        json={"stage": "ship"},
        headers={"X-Sightcart-CSRF": csrf},
    )
    assert shipped.status_code == 200
    assert shipped.json()["status"] == "shipped"

    delivered = client.post(
        f"/api/orders/{order['id']}/simulate-fulfillment",
        json={"stage": "deliver"},
        headers={"X-Sightcart-CSRF": csrf},
    )
    assert delivered.status_code == 200
    assert delivered.json()["status"] == "delivered"
    assert delivered.json()["delivered_at_iso"] is not None
    assert len(delivered.json()["fulfillment_events"]) >= 3

    # Post-delivery direct refund blocked 409
    refund_resp = client.post(
        f"/api/orders/{order['id']}/refund",
        headers={"X-Sightcart-CSRF": csrf},
    )
    assert refund_resp.status_code == 409

    # /ops redirects cleanly to /?view=ops
    ops_redir = client.get("/ops", follow_redirects=False)
    assert ops_redir.status_code in (302, 307)
    assert ops_redir.headers["location"] == "/?view=ops"

"""Exercise a running Sightcart instance over HTTP, with optional real visual inference."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from time import perf_counter
from uuid import uuid4

import requests


def check(base, photo):
    with requests.Session() as buyer, requests.Session() as stranger:
        def send(method, path, **kwargs):
            response = buyer.request(method, base + path, timeout=120, **kwargs)
            response.raise_for_status()
            return response.json()

        for session in (buyer, stranger):
            me = session.get(base + "/api/auth/me", timeout=10)
            me.raise_for_status()
            session.headers["X-Sightcart-CSRF"] = me.json()["csrf_token"]

        health = send("GET", "/api/health")
        assert health["sandbox"]
        products = send("GET", "/api/store/catalog")["products"]
        assert send("GET", "/api/store/catalog?q=table%20lamp&rank=reranked")["products"]
        product = next(p for p in products if 0 < p["stock"] <= 99)
        assert send("GET", "/api/store/products/" + product["slug"])["product"]["id"] == product["id"]
        if photo:
            image = buyer.get(base + product["image"], timeout=10).content
            for _ in range(2):
                start = perf_counter()
                result = send("POST", "/api/store/visual-search", files={"image": ("item.webp", image)})
                assert result["same_photo_id"] == product["id"]
                assert result["products"][0]["id"] == product["id"]
                print(f"Visual search: {perf_counter()-start:.2f}s")
            bad = buyer.post(base + "/api/store/visual-search", files={"image": ("bad.webp", b"bad")})
            assert bad.status_code == 422

        quantity = product["stock"]
        item = {"product_id": product["id"], "quantity": quantity}
        cart = send("POST", "/api/cart/items", json=item)
        assert cart["subtotal_cents"] == quantity * product["price_cents"]
        stranger.get(base + "/api/cart", timeout=10).raise_for_status()
        stranger.post(base + "/api/cart/items", json=item, timeout=10).raise_for_status()
        checkout = {"request_id": uuid4().hex, "expected_total_cents": cart["subtotal_cents"]}
        with ThreadPoolExecutor(2) as pool:
            responses = list(pool.map(
                lambda session: session.post(base + "/api/checkout", json=checkout, timeout=10),
                (buyer, stranger)))
        assert sorted(r.status_code for r in responses) == [200, 409]
        winner, other = (buyer, stranger) if responses[0].ok else (stranger, buyer)
        order = next(r.json() for r in responses if r.ok)
        path = base + "/api/orders/" + order["id"]
        assert send("GET", "/api/store/products/" + product["slug"])["product"]["stock"] == 0
        retry = winner.post(base + "/api/checkout", json=checkout, timeout=10)
        assert retry.json()["id"] == order["id"]
        assert other.get(path, timeout=10).status_code == 404
        for action, status in (("pay", "paid"), ("refund", "refunded")):
            for _ in range(2):
                response = winner.post(path + "/" + action, timeout=10)
                response.raise_for_status()
                assert response.json()["status"] == status
        assert send("GET", "/api/store/products/" + product["slug"])["product"]["stock"] == quantity
        other.post(base + "/api/cart/items", json={**item, "quantity": 0}, timeout=10).raise_for_status()
        assert send("POST", "/api/cart/items", json=item)["subtotal_cents"] == cart["subtotal_cents"]
        send("POST", "/api/cart/items", json={**item, "quantity": 0})
        print(
            f"{len(products)} products; text, detail, guest isolation, stock race, payment and refund passed."
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="http://127.0.0.1:8791")
    parser.add_argument("--photo", action="store_true")
    check(**vars(parser.parse_args()))

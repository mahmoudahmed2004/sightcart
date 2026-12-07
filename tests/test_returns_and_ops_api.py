"""API & RBAC tests for /api/returns/*, /api/ops/*, upload bounds, and protected vault."""

from __future__ import annotations

from io import BytesIO
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from PIL import Image

import server
from demo_seed import DEMO_PASSWORD
from visual import MAX_BYTES


@pytest.fixture()
def returns_api_client(tmp_path, monkeypatch):
    db_path = tmp_path / "returns_api.sqlite3"
    ckpt_path = tmp_path / "returns-checkpoints.sqlite3"
    vault_dir = tmp_path / "evidence-vault"
    monkeypatch.setenv("SIGHTCART_DB", str(db_path))
    monkeypatch.setenv("SIGHTCART_RETURNS_CKPT_DB", str(ckpt_path))
    monkeypatch.setenv("SIGHTCART_EVIDENCE_DIR", str(vault_dir))
    monkeypatch.setenv("SIGHTCART_DEMO_MODE", "1")
    monkeypatch.setenv("SIGHTCART_EAGER_VISION", "0")
    monkeypatch.setenv("SIGHTCART_CSRF_MODE", "strict")
    with TestClient(server.app) as client:
        yield client


def _login(client: TestClient, email: str, password: str = DEMO_PASSWORD) -> str:
    me = client.get("/api/auth/me").json()
    resp = client.post(
        "/api/auth/login",
        json={"email": email, "password": password},
        headers={"X-Sightcart-CSRF": me["csrf_token"]},
    )
    assert resp.status_code == 200
    return resp.json()["csrf_token"]


def _make_webp_bytes() -> bytes:
    buf = BytesIO()
    Image.new("RGB", (64, 64), (30, 80, 190)).save(buf, format="WEBP")
    return buf.getvalue()


def test_ops_endpoints_forbid_customer_and_require_ops_reviewer(returns_api_client):
    ava_csrf = _login(returns_api_client, "ava@sightcart.demo")

    for method, path, body in [
        ("GET", "/api/ops/queue", None),
        ("GET", "/api/ops/ledger", None),
        ("GET", "/api/ops/damaged-stock", None),
        ("POST", "/api/ops/cases/case-1/decision", {"proposal_id": "p1", "decision": "approve"}),
        ("POST", "/api/ops/cases/case-1/receive", {"disposition": "sellable"}),
        ("POST", "/api/ops/runtime/reload", None),
    ]:
        if method == "GET":
            res = returns_api_client.get(path)
        else:
            res = returns_api_client.post(path, json=body, headers={"X-Sightcart-CSRF": ava_csrf})
        assert res.status_code == 403, f"Expected 403 on {method} {path}, got {res.status_code}"

    # ops_reviewer succeeds
    ops_csrf = _login(returns_api_client, "ops@sightcart.demo")
    assert returns_api_client.get("/api/ops/queue").status_code == 200
    assert returns_api_client.get("/api/ops/ledger").status_code == 200
    assert returns_api_client.get("/api/ops/damaged-stock").status_code == 200
    assert (
        returns_api_client.post("/api/ops/runtime/reload", headers={"X-Sightcart-CSRF": ops_csrf}).status_code
        == 200
    )


def test_bool_coercion_rejected_with_422_on_returns_and_ops_endpoints(returns_api_client):
    ava_csrf = _login(returns_api_client, "ava@sightcart.demo")
    bad_qty = returns_api_client.post(
        "/api/returns/turn",
        json={
            "thread_id": "thr-bool-1",
            "client_message_id": "m1",
            "order_id": "ord-ava-v1-audio",
            "item_ids": ["ord-ava-v1-audio:1"],
            "quantities": {"ord-ava-v1-audio:1": True},
            "action": "return",
        },
        headers={"X-Sightcart-CSRF": ava_csrf},
    )
    assert bad_qty.status_code == 422

    bad_cents = returns_api_client.post(
        "/api/returns/turn",
        json={
            "thread_id": "thr-bool-2",
            "client_message_id": "m1",
            "order_id": "ord-ava-v1-audio",
            "item_ids": ["ord-ava-v1-audio:1"],
            "quantities": {"ord-ava-v1-audio:1": 1},
            "action": "refund_compensation",
            "requested_amount_cents": False,
        },
        headers={"X-Sightcart-CSRF": ava_csrf},
    )
    assert bad_cents.status_code == 422

    ops_csrf = _login(returns_api_client, "ops@sightcart.demo")
    bad_override = returns_api_client.post(
        "/api/ops/cases/case-x/decision",
        json={"proposal_id": "p1", "decision": "approve", "override_amount_cents": True},
        headers={"X-Sightcart-CSRF": ops_csrf},
    )
    assert bad_override.status_code == 422


def test_evidence_upload_bounds_vault_rbac_and_full_hitl_quarantine_flow(returns_api_client):
    ava_csrf = _login(returns_api_client, "ava@sightcart.demo")

    # 1. Oversized upload rejected with 413 before decode
    big_bytes = b"0" * (MAX_BYTES + 128)
    big_res = returns_api_client.post(
        "/api/returns/cases/case-ava-1/evidence",
        data={"order_id": "ord-ava-v2-high"},
        files={"image": ("too_big.webp", big_bytes, "image/webp")},
        headers={"X-Sightcart-CSRF": ava_csrf},
    )
    assert big_res.status_code == 413

    # 2. Upload catalog spoof image for Ava's high-value v2 order -> exact_catalog_photo_warning
    ava_order = returns_api_client.get("/api/orders/ord-ava-v2-high").json()
    purchased_pid = ava_order["order_items"][0]["product_id"]
    catalog_img_path = Path("artifacts/catalog-images") / f"{purchased_pid}.webp"
    if catalog_img_path.is_file():
        upload_bytes = catalog_img_path.read_bytes()
        expected_spoof = True
    else:
        upload_bytes = _make_webp_bytes()
        expected_spoof = False

    ev_res = returns_api_client.post(
        "/api/returns/cases/case-ava-1/evidence",
        data={"order_id": "ord-ava-v2-high", "purchased_product_id": str(purchased_pid)},
        files={"image": ("defect.webp", upload_bytes, "image/webp")},
        headers={"X-Sightcart-CSRF": ava_csrf},
    )
    assert ev_res.status_code == 200
    ev_body = ev_res.json()
    evidence_id = ev_body["evidence"]["evidence_id"]
    if expected_spoof:
        assert ev_body["visual_triage"]["status"] == "exact_catalog_photo_warning"

    # Owner can fetch protected evidence image
    own_img = returns_api_client.get(f"/api/returns/cases/case-ava-1/evidence/{evidence_id}")
    assert own_img.status_code == 200
    assert own_img.headers["content-type"].startswith("image/webp")

    # Foreign customer gets 404 on evidence fetch AND cannot probe/hijack Ava's thread_id
    liam_csrf = _login(returns_api_client, "liam@sightcart.demo")
    foreign_img = returns_api_client.get(f"/api/returns/cases/case-ava-1/evidence/{evidence_id}")
    assert foreign_img.status_code == 404
    hijack_res = returns_api_client.post(
        "/api/returns/turn",
        json={
            "thread_id": "case-ava-1",
            "client_message_id": "liam-probe-1",
            "order_id": "ord-ava-v2-high",
            "action": "return",
            "reason": "defective",
            "message": "probing another customer's thread",
        },
        headers={"X-Sightcart-CSRF": liam_csrf},
    )
    assert hijack_res.status_code == 404

    # 3. Switch back to Ava and submit defective return turn -> SecurityGate redacts PII + enters HITL
    ava_csrf = _login(returns_api_client, "ava@sightcart.demo")
    turn_res = returns_api_client.post(
        "/api/returns/turn",
        json={
            "thread_id": "case-ava-1",
            "client_message_id": "msg-1",
            "order_id": "ord-ava-v2-high",
            "item_ids": ["ord-ava-v2-high:1"],
            "quantities": {"ord-ava-v2-high:1": 1},
            "action": "return",
            "reason": "defective",
            "opened": True,
            "evidence_ids": [evidence_id],
            "message": "My email is ava.personal@example.com and the hinge cracked.",
        },
        headers={"X-Sightcart-CSRF": ava_csrf},
    )
    assert turn_res.status_code == 200
    turn_data = turn_res.json()
    assert turn_data["status"] == "awaiting_review"
    assert turn_data["security"]["redaction_count"] == 1
    assert "ava.personal" not in str(turn_data)
    proposal_id = turn_data["interrupt_payload"]["proposal_id"]

    # 4. Ops reviewer views queue, reads evidence (200), approves, and quarantines as defective
    ops_csrf = _login(returns_api_client, "ops@sightcart.demo")
    ops_img = returns_api_client.get(f"/api/returns/cases/case-ava-1/evidence/{evidence_id}")
    assert ops_img.status_code == 200

    queue = returns_api_client.get("/api/ops/queue").json()["queue"]
    assert any(c["case_id"] == "case-ava-1" for c in queue)

    dec_res = returns_api_client.post(
        "/api/ops/cases/case-ava-1/decision",
        json={"proposal_id": proposal_id, "decision": "approve", "notes": "Confirmed hinge defect"},
        headers={"X-Sightcart-CSRF": ops_csrf},
    )
    assert dec_res.status_code == 200
    assert dec_res.json()["receipt"]["status"] == "executed"

    rcv_res = returns_api_client.post(
        "/api/ops/cases/case-ava-1/receive",
        json={"disposition": "defective"},
        headers={"X-Sightcart-CSRF": ops_csrf},
    )
    assert rcv_res.status_code == 200
    assert rcv_res.json()["already_received"] is False

    damaged = returns_api_client.get("/api/ops/damaged-stock").json()["damaged_stock"]
    assert any(row["product_id"] == purchased_pid and row["qty"] == 1 for row in damaged)


def test_ops_spa_route_and_ui_assets_contract(returns_api_client):
    html = returns_api_client.get("/").text
    assert 'href="/assets/css/returns-ops.css"' in html
    assert 'id="returns-dialog"' in html
    assert 'closedby="any"' in html
    assert 'role="dialog"' not in html
    assert "aria-modal" not in html

    ops_redir = returns_api_client.get("/ops", follow_redirects=False)
    assert ops_redir.status_code in (302, 307)
    assert ops_redir.headers["location"] == "/?view=ops"

    for asset in (
        "/assets/css/returns-ops.css",
        "/assets/js/returns-drawer.js",
        "/assets/js/ops-view.js",
    ):
        resp = returns_api_client.get(asset)
        assert resp.status_code == 200, f"Missing asset {asset}"
        assert "innerHTML" not in resp.text

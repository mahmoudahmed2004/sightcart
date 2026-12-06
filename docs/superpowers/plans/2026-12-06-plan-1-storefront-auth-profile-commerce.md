# Sightcart Plan 1 — Storefront Auth, Guest Merge, Profile Hub, Rich PDP & Commerce v2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver full account authentication (`scrypt` + dual-profile CSRF), atomic guest-to-user cart/order claim, the immutable versioned policy catalog (`v1.0` vs `v2.0` across 13 collections), normalized `order_items` & fulfillment lifecycle (`pending -> paid -> shipped -> delivered`), Customer Profile Hub (`?view=profile`), local-gallery Rich PDP, and live-stock catalog ranking — all while keeping unmodified `scripts/smoke.py` green.

**Architecture:** `policy_catalog.py` acts as the single authoritative policy contract consumed by PDP badges, Plan 2 RAG, and Plan 3 returns. `commerce.py` normalizes order line items cleanly with read-only SQLite GET paths, SQLite `< 3.51.3` rollback journal safety, committed `pending -> expired` transitions before `409`, and `checkout_scope` + `cart_hash` idempotency. `web/` shifts cleanly to native browser ES modules with root-relative assets (`/style.css`, `/app.js`, `/assets/js/*`) and preserves existing working catalog/visual/cart handlers.

**Tech Stack:** Python `>=3.11,<3.13` (verified locally on `3.11.9` x64), FastAPI `0.139.0`, Pydantic `2.x`, SQLite `3.45.1+`, `QdrantClient` (`artifacts/text-index`), native ES Modules + CSS Container Queries + `<dialog>`, `pytest`.

**Spec:** [platform-requirements.md](file:///d:/.AI/sightcart/docs/platform-requirements.md) (`FR-1.1`–`FR-1.6`) & [platform-architecture.md](file:///d:/.AI/sightcart/docs/platform-architecture.md)

## Global Constraints

- CPython `>=3.11,<3.13` (`d:\.AI\sightcart\.venv\Scripts\python.exe` `3.11.9`); offline `pytest` runs with zero external network requests.
- Catalog image URLs MUST stay strictly under the existing `/catalog-images/{id}.webp` and optional local `/catalog-images/{id}-{n}.webp` mount — never use invented image prefixes or runtime external CDN URLs.
- Preserve existing `orders` JSON fields `{id, status, total_cents, items: [{product, quantity}], expires_at}` and keep `python scripts/smoke.py` passing unmodified.
- SQLite `artifacts/store.sqlite3` checks `sqlite3.sqlite_version_info`: use `PRAGMA journal_mode=DELETE` + `commerce_write_lock` below `(3, 51, 3)` and `WAL` at `(3, 51, 3)+`; `PRAGMA foreign_keys=ON` and `PRAGMA busy_timeout=5000` always.
- Strictly preserve Sightcart's light-mode Architectural Studio palette (`#0047FF`, `#142252`, `#0B0D10`, `#F7F9FC`) and Modern Web Guidance accessibility/autofill rules.

## Review Focus

1. **Duplicate `request_id` Across Guest-to-User Merge**: Guest A checks out `request_id="k1"`, signs into an existing User B who also previously checked out `request_id="k1"`, and retries `"k1"` — preserving separate `checkout_scope` prevents `UNIQUE` failure and returns exact scope-bound results (pinned in `Task 3`, `test_merge_preserves_checkout_scope_on_duplicate_request_id`).
2. **Same-Total Cart Mutation Reusing `request_id`**: User checks out cart `[SKU_1 x1 = \$50]` with `request_id="k2"`, changes bag to `[SKU_2 x1 = \$50]`, and retries `"k2"` — `cart_hash` comparison MUST reject with `409 Conflict` instead of returning the first order (pinned in `Task 2`, `test_checkout_rejects_same_total_different_cart_hash`).
3. **15-Minute Expiry Boundary Wins Over Late `pay` Before `409`**: An unpaid order with `expires <= now` receives `POST /pay`; transaction MUST commit `status="expired"` and restore stock *before* returning `409`, so subsequent `GET /orders/{id}` shows `expired` and catalog stock is restored (pinned in `Task 2`, `test_expired_order_commits_expiry_before_409`).
4. **Pre-Shipment Refund vs Delivered Direct Refund Block**: `POST /api/orders/{id}/refund` succeeds idempotently when `paid` (`-> refunded`), whereas once `shipped` or `delivered` it returns `409 Conflict` requiring Plan 3's returns workflow (pinned in `Task 2`, `test_refund_blocked_after_shipment_and_delivery`).
5. **Stale Retired Guest Cookie & Malformed `sightcart_session`**: A concurrent request using an already-claimed `sightcart_guest` cookie gets `409 guest_claimed_refresh`, and a tampered/expired `sightcart_session` cookie returns `401` rather than falling back to guest (pinned in `Task 3`, `test_stale_claimed_guest_and_invalid_session_fail_closed`).

---

## File Structure

| File | Responsibility |
|---|---|
| `policy_catalog.py` *(create)* | Immutable `v1.0`/`v2.0` policy rules, 13-collection tier map, effective-date lookup, PDP policy badges, and Markdown exporter. |
| `data/policies/v1.0.md`, `v2.0.md`, `changelog_v1_to_v2.md` *(create)* | Canonical human-readable versioned policy docs synced cleanly with `policy_catalog.py`. |
| `commerce.py` *(modify)* | Schema v2 migration, `order_items`, `guest_sessions`, `users`, `auth_sessions`, `addresses`, `payment_methods`, `store_credit_ledger`, `damaged_stock`, `refund_ledger`, expiry commit, `checkout_scope` + `cart_hash`, fulfillment progression. |
| `auth.py` *(create)* | `scrypt` password hashing, token digests, `IdentityService`, dual-profile CSRF validator (`strict` vs loopback `smoke_compat`), RBAC FastAPI dependencies. |
| `demo_seed.py` *(create)* | Deterministic offline seeder for `ava@sightcart.demo` (`v1.0` + `v2.0` delivered orders), `liam@sightcart.demo` (`prior_returns_90d=3`), and `ops@sightcart.demo` (`ops_reviewer`). |
| `vendor/product_reranker/store.py` & `store_web.py` *(modify)* | Accept `live_stock` pre-ranking in `search`, `home_search`, and `recommendations`. |
| `scripts/prepare_preview.py` *(modify)* | Add `--gallery` option to cache local `{id}-{n}.webp` images safely. |
| `server.py` *(modify)* | Wire `IdentityService`, CSRF middleware, local `/catalog-images/{id}-{n}.webp` gallery inventory, `/api/auth/*`, `/api/profile/*`, `/api/orders/{id}/simulate-fulfillment`, and `/ops` SPA fallback redirect. |
| `web/index.html`, `web/app.js`, `web/js/{api,session,dialog,auth-drawer,profile-view,product-enhancements}.js`, `web/css/platform.css` *(modify/create)* | Native ES Module bridge, Sign-in/Sign-up/Persona Switcher, Profile Hub, and Rich PDP. |
| `.github/workflows/checks.yml` *(create)* | Fast offline CI gate running `pytest` unit/API/SPA checks and `scripts/smoke.py`. |

---

### Task 1: Immutable Versioned Policy Contract (`policy_catalog.py` + `data/policies/`)

**Files:**
- Create: `d:\.AI\sightcart\policy_catalog.py`
- Create: `d:\.AI\sightcart\data\policies\v1.0.md`
- Create: `d:\.AI\sightcart\data\policies\v2.0.md`
- Create: `d:\.AI\sightcart\data\policies\changelog_v1_to_v2.md`
- Test: `d:\.AI\sightcart\tests\test_policy_catalog.py`

**Interfaces:**
- Consumes: `vendor.product_reranker.store.COLLECTIONS` (`13` storefront collections)
- Produces:
  - `POLICY_CUTOFF_ISO = "2026-11-01T00:00:00Z"`
  - `collection_to_tier(collection: str, tags: Sequence[str] = (), kind: str = "") -> Literal["standard", "electronics", "personal_care", "consumable", "gift_card"]`
  - `resolve_policy_version(created_at_iso: str) -> Literal["v1.0", "v2.0"]`
  - `policy_spec(version: Literal["v1.0", "v2.0"]) -> PolicyVersionSpec`
  - `rule_for_item(version: str, collection: str, *, opened: bool, is_defect: bool, tags: Sequence[str] = (), kind: str = "") -> CollectionReturnRule`
  - `product_policy_badge(collection: str, *, active_version: str = "v2.0", tags: Sequence[str] = (), kind: str = "") -> dict[str, object]`

- [ ] **Step 1: Write failing unit tests in `tests/test_policy_catalog.py`**

```python
from policy_catalog import (
    POLICY_CUTOFF_ISO,
    collection_to_tier,
    product_policy_badge,
    resolve_policy_version,
    rule_for_item,
)
from vendor.product_reranker.store import COLLECTIONS

def test_all_13_collections_map_to_explicit_tiers():
    tiers = {c: collection_to_tier(c) for c in COLLECTIONS}
    assert set(tiers) == set(COLLECTIONS)
    assert tiers["audio"] == "electronics"
    assert tiers["beauty"] == "personal_care"
    assert tiers["pantry"] == "consumable"
    assert tiers["workspace"] == "standard"
    assert collection_to_tier("accessories", tags=["gift_card"], kind="gift-card") == "gift_card"

def test_policy_version_effective_date_cutoff():
    assert resolve_policy_version("2026-10-31T23:59:59Z") == "v1.0"
    assert resolve_policy_version(POLICY_CUTOFF_ISO) == "v2.0"

def test_v1_vs_v2_opened_electronics_fee_and_exchange_waiver():
    r_v1 = rule_for_item("v1.0", "audio", opened=True, is_defect=False)
    r_v2 = rule_for_item("v2.0", "audio", opened=True, is_defect=False)
    assert (r_v1.window_days, r_v1.restocking_fee_bps) == (30, 0)
    assert (r_v2.window_days, r_v2.goodwill_days, r_v2.restocking_fee_bps) == (15, 22, 1000)
    assert r_v2.exchange_waives_restocking_fee is True

def test_pdp_badge_summarizes_active_policy():
    badge = product_policy_badge("beauty")
    assert badge["policy_version"] == "v2.0"
    assert badge["window_days"] == 30
    assert badge["sealed_required"] is True
```

- [ ] **Step 2: Run test to verify failure**
  Run: `d:\.AI\sightcart\.venv\Scripts\python.exe -m pytest tests/test_policy_catalog.py -v` -> Expected: FAIL (`ModuleNotFoundError: No module named 'policy_catalog'`).

- [ ] **Step 3: Implement `policy_catalog.py` and author versioned Markdown docs**
  Implement immutable `@dataclass(frozen=True, slots=True)` models `CollectionReturnRule` and `PolicyVersionSpec` covering `v1.0` (`auto_refund_cap_cents=20_000`) and `v2.0` (`auto_refund_cap_cents=15_000`), all 13 collections (`electronics`: `computers`, `phones`, `tablets`, `audio`; `personal_care`: `beauty`; `consumable`: `pantry`; `standard`: remaining 7), plus matching `data/policies/v1.0.md`, `v2.0.md`, and `changelog_v1_to_v2.md` with structured Markdown tables matching the exact day windows, fees, and caps.

- [ ] **Step 4: Run test to verify pass**
  Run: `d:\.AI\sightcart\.venv\Scripts\python.exe -m pytest tests/test_policy_catalog.py -v` -> Expected: `4 passed`.

- [ ] **Step 5: Commit**
  `git add policy_catalog.py data/policies/ tests/test_policy_catalog.py && git commit -m "feat(policy): add immutable v1.0/v2.0 13-collection policy contract"`

---

### Task 2: Commerce v2 Transactional Migration, Expiry Commit, Live Stock & Fulfillment Lifecycle

**Files:**
- Modify: `d:\.AI\sightcart\commerce.py`
- Test: `d:\.AI\sightcart\tests\test_commerce_v2.py`

**Interfaces:**
- Consumes: `policy_catalog.resolve_policy_version`, `policy_catalog.collection_to_tier`
- Produces:
  - `Commerce(path: Path, products: dict[int, Product], *, now_fn: Callable[[], float] = time)`
  - `Commerce.journal_mode: Literal["DELETE", "WAL"]`
  - `Commerce.stock() -> dict[int, int]` *(read-only query; never opens `BEGIN IMMEDIATE`)*
  - `Commerce.checkout(owner: str, request_id: str, expected_total: int, *, checkout_scope: str | None = None, shipping_address: dict | None = None) -> dict`
  - `Commerce.orders(owner: str, order_id: str | None = None, action: str | None = None) -> dict | list[dict]`
  - `Commerce.simulate_fulfillment(owner: str, order_id: str, stage: Literal["ship", "deliver"]) -> dict`
  - `Commerce.transaction()` *(with SQLite `< 3.51.3` rollback lock guard + `foreign_keys=ON` + `busy_timeout=5000`)*

- [ ] **Step 1: Write failing tests in `tests/test_commerce_v2.py`**

```python
import sqlite3, json
from datetime import UTC, datetime
import pytest
from fastapi import HTTPException
from commerce import Commerce
from vendor.product_reranker.store import read_catalog

def test_legacy_sqlite_migration_backfills_order_items_without_losing_shape(tmp_path):
    db_path = tmp_path / "legacy.sqlite3"
    products = {p.id: p for p in read_catalog(__import__("pathlib").Path("data/catalog.json"))}
    sample = next(p for p in products.values() if p.stock >= 2)
    conn = sqlite3.connect(db_path)
    conn.executescript("""
        CREATE TABLE inventory (id INTEGER PRIMARY KEY, stock INTEGER CHECK(stock >= 0));
        CREATE TABLE carts (owner TEXT, product_id INTEGER, quantity INTEGER, PRIMARY KEY(owner, product_id));
        CREATE TABLE orders (id TEXT PRIMARY KEY, owner TEXT NOT NULL, request_id TEXT NOT NULL,
            status TEXT NOT NULL, total INTEGER NOT NULL, lines TEXT NOT NULL, expires REAL NOT NULL, UNIQUE(owner, request_id));
    """)
    conn.execute("INSERT INTO inventory VALUES (?, ?)", (sample.id, sample.stock))
    conn.execute("INSERT INTO orders VALUES (?,?,?,?,?,?,?)", (
        "ord-legacy-1", "guest1", "req1", "paid", sample.price_cents * 2,
        json.dumps([{"product": sample.model_dump(), "quantity": 2}]), 9999999999.0
    ))
    conn.commit(); conn.close()

    commerce = Commerce(db_path, products)
    out = commerce.orders("guest1", "ord-legacy-1")
    assert out["id"] == "ord-legacy-1"
    assert out["policy_version"] == "v1.0"
    assert out["items"][0]["quantity"] == 2
    assert len(out["order_items"]) == 1
    assert out["order_items"][0]["unit_price_cents"] == sample.price_cents

def test_checkout_rejects_same_total_different_cart_hash(tmp_path):
    products = {p.id: p for p in read_catalog(__import__("pathlib").Path("data/catalog.json"))}
    same_price = [p for p in products.values() if p.stock >= 1]
    p1 = same_price[0]
    p2 = next((p for p in same_price[1:] if p.price_cents == p1.price_cents), None)
    if p2 is None:
        pytest.skip("Need two SKUs or set synthetic equal price in fixture")
    c = Commerce(tmp_path / "store.sqlite3", products)
    c.cart("u1", (p1.id, 1))
    first = c.checkout("u1", "req-same", p1.price_cents)
    c.cart("u1", (p2.id, 1))
    with pytest.raises(HTTPException) as exc:
        c.checkout("u1", "req-same", p2.price_cents)
    assert exc.value.status_code == 409
    assert first["id"]

def test_expired_order_commits_expiry_before_409(tmp_path):
    products = {p.id: p for p in read_catalog(__import__("pathlib").Path("data/catalog.json"))}
    p = next(x for x in products.values() if x.stock >= 2)
    clock = [1000.0]
    c = Commerce(tmp_path / "store.sqlite3", products, now_fn=lambda: clock[0])
    c.cart("g1", (p.id, 1))
    ord_pending = c.checkout("g1", "r1", p.price_cents)
    assert c.stock()[p.id] == p.stock - 1
    clock[0] = 2000.0  # past +900s expiry
    with pytest.raises(HTTPException) as exc:
        c.orders("g1", ord_pending["id"], "pay")
    assert exc.value.status_code == 409
    assert c.orders("g1", ord_pending["id"])["status"] == "expired"
    assert c.stock()[p.id] == p.stock

def test_refund_blocked_after_shipment_and_delivery(tmp_path):
    products = {p.id: p for p in read_catalog(__import__("pathlib").Path("data/catalog.json"))}
    p = next(x for x in products.values() if x.stock >= 1)
    c = Commerce(tmp_path / "store.sqlite3", products, now_fn=lambda: 1794000000.0)
    c.cart("u1", (p.id, 1))
    o = c.checkout("u1", "r1", p.price_cents)
    c.orders("u1", o["id"], "pay")
    c.simulate_fulfillment("u1", o["id"], "ship")
    with pytest.raises(HTTPException) as exc:
        c.orders("u1", o["id"], "refund")
    assert exc.value.status_code == 409
    delivered = c.simulate_fulfillment("u1", o["id"], "deliver")
    first_ts = delivered["delivered_at_iso"]
    assert delivered["status"] == "delivered" and first_ts is not None
    assert c.simulate_fulfillment("u1", o["id"], "deliver")["delivered_at_iso"] == first_ts
```

- [ ] **Step 2: Run tests to verify failure**
  Run: `d:\.AI\sightcart\.venv\Scripts\python.exe -m pytest tests/test_commerce_v2.py -v` -> Expected: FAIL.

- [ ] **Step 3: Implement Commerce v2 schema migration, read-only queries, expiry commit, `checkout_scope`/`cart_hash`, and fulfillment transitions in `commerce.py`**
  - Add `schema_migrations` idempotent transactional migration: alter legacy `orders`, create all v2 tables (`users`, `guest_sessions`, `auth_sessions`, `addresses`, `payment_methods`, `store_credit_ledger`, `damaged_stock`, `order_items`, `return_cases`, `return_evidence`, `turn_receipts`, `decisions`, `refund_ledger`), and backfill `order_items` + `orders.checkout_scope` + `orders.cart_hash` + `policy_version='v1.0'` on legacy rows.
  - Ensure `checkout()` inspects `UNIQUE(checkout_scope, request_id)` *before* reading live cart, validates `cart_hash`, commits expiry via helper method inside `BEGIN IMMEDIATE`, then raises `HTTPException(409, {"code": "order_expired", "status": "expired"})` if expired during `pay`/`cancel` (using two-step or committed status guard so `expire()` updates persist prior to `HTTPException`).
  - Record pre-shipment `paid -> refunded` transitions once in `refund_ledger` (`settlement_kind="pre_shipment_refund"`), rejecting `shipped` or `delivered` refunds with `409`.

- [ ] **Step 4: Run tests to verify pass**
  Run: `d:\.AI\sightcart\.venv\Scripts\python.exe -m pytest tests/test_commerce_v2.py -v` -> Expected: `4 passed`.

- [ ] **Step 5: Commit**
  `git add commerce.py tests/test_commerce_v2.py && git commit -m "feat(commerce): add normalized schema v2, expiry commit, and fulfillment lifecycle"`

---

### Task 3: Identity Service, Scrypt Auth, Dual-Profile CSRF & Atomic Guest-to-User Merge

**Files:**
- Create: `d:\.AI\sightcart\auth.py`
- Create: `d:\.AI\sightcart\demo_seed.py`
- Modify: `d:\.AI\sightcart\commerce.py` *(add `claim_guest_into_user` + `get_guest_session` + `create_auth_session`)*
- Test: `d:\.AI\sightcart\tests\test_auth_and_merge.py`
- Test: `d:\.AI\sightcart\tests\test_auth_csrf.py`

**Interfaces:**
- Consumes: `Commerce.transaction()`
- Produces:
  - `hash_password(password: str) -> str`, `verify_password(password: str, encoded: str) -> bool`
  - `IdentityService.signup(email, name, password, guest_token_digest)` -> `(AuthPrincipal, raw_session_token, csrf_token, merge_summary)`
  - `IdentityService.login(email, password, guest_token_digest)` -> `(AuthPrincipal, raw_session_token, csrf_token, merge_summary)`
  - `IdentityService.switch_demo_persona(email)` -> `(AuthPrincipal, raw_session_token, csrf_token)`
  - `IdentityService.validate_csrf(request: Request, principal: Principal, *, mode: Literal["strict", "smoke_compat"]) -> None`
  - `seed_demo_accounts(commerce: Commerce) -> None`

- [ ] **Step 1: Write failing tests in `tests/test_auth_and_merge.py` and `tests/test_auth_csrf.py`**

```python
# In tests/test_auth_and_merge.py
def test_merge_preserves_checkout_scope_on_duplicate_request_id(tmp_commerce):
    # User logs in & checks out req="same-key", Guest separately checks out req="same-key", then Guest signs into User.
    ...
    assert len(orders_after_merge) == 2
    assert {o["checkout_scope"] for o in orders_after_merge} == {"user:" + user_id, "guest:" + guest_id}

def test_cart_merge_clamps_to_stock_and_reports_adjustments(tmp_commerce):
    # SKU has stock=3; user cart has 2, guest cart has 2 -> merged=3 with adjustment notice
    ...
    assert merged_cart["items"][0]["quantity"] == 3
    assert merge_summary["adjustments"][0]["reason"] == "clamped_to_stock"

def test_stale_claimed_guest_and_invalid_session_fail_closed(client):
    # Claimed guest token cannot recreate guest session or touch user cart; invalid sightcart_session cookie returns 401.
    ...
    assert stale_resp.status_code == 409
    assert stale_resp.json()["detail"]["code"] == "guest_claimed_refresh"
    assert bad_session_resp.status_code == 401
```

```python
# In tests/test_auth_csrf.py
def test_strict_csrf_blocks_cross_site_null_origin_and_missing_header():
    ...
def test_smoke_compat_allows_headless_loopback_guest_post_only():
    ...
```

- [ ] **Step 2: Run tests to verify failure**
  Run: `d:\.AI\sightcart\.venv\Scripts\python.exe -m pytest tests/test_auth_and_merge.py tests/test_auth_csrf.py -v` -> Expected: FAIL.

- [ ] **Step 3: Implement `auth.py`, `demo_seed.py`, and `Commerce.claim_guest_into_user`**
  - Implement `scrypt(n=16384, r=8, p=1, dklen=32)` outside SQLite locks.
  - Seed deterministic demo personas `ava@sightcart.demo` (`v1.0` & `v2.0` delivered orders), `liam@sightcart.demo` (`prior_returns_90d=3`), and `ops@sightcart.demo` (`role='ops_reviewer'`).
  - Enforce dual-profile CSRF (`Origin: null`, `Sec-Fetch-Site: cross-site`, foreign origins rejected `403`; `strict` requires HMAC `X-Sightcart-CSRF` on all mutations; `smoke_compat` allows headless loopback guest smoke paths only).

- [ ] **Step 4: Run tests to verify pass**
  Run: `d:\.AI\sightcart\.venv\Scripts\python.exe -m pytest tests/test_auth_and_merge.py tests/test_auth_csrf.py -v` -> Expected: PASS.

- [ ] **Step 5: Commit**
  `git add auth.py demo_seed.py commerce.py tests/test_auth_and_merge.py tests/test_auth_csrf.py && git commit -m "feat(auth): add scrypt accounts, dual CSRF guard, and atomic guest-to-user merge"`

---

### Task 4: Profile APIs, Local Gallery Discovery, Live-Stock Search & Server Wiring

**Files:**
- Modify: `d:\.AI\sightcart\vendor\product_reranker\store.py` & `store_web.py`
- Modify: `d:\.AI\sightcart\scripts\prepare_preview.py` *(add `--gallery` optional multi-image cache)*
- Modify: `d:\.AI\sightcart\server.py`
- Test: `d:\.AI\sightcart\tests\test_storefront_api.py`

**Interfaces:**
- Consumes: `auth.py`, `commerce.py`, `policy_catalog.py`
- Produces:
  - Endpoints: `GET /api/auth/me`, `POST /api/auth/{signup,login,logout,demo-switch}`, `GET/PATCH /api/profile`, `POST/PATCH/DELETE /api/profile/addresses*`, `POST/PATCH /api/profile/payment-methods*`, `POST /api/orders/{id}/simulate-fulfillment`
  - `StoreEngine.search(..., live_stock: Mapping[int, int] | None = None)`
  - `server.discover_local_gallery(product_id: int, images_dir: Path) -> list[str]`

- [ ] **Step 1: Write failing integration tests in `tests/test_storefront_api.py`**

```python
def test_pdp_local_gallery_discovery_ignores_external_cdns(tmp_path, api_client):
    # Creates {id}.webp and {id}-2.webp, {id}-3.webp locally -> verifies images == ["/catalog-images/{id}.webp", "...-2.webp", "...-3.webp"]
    ...

def test_sold_out_sku_excluded_before_catalog_ranking(api_client):
    # Checks out full stock of a lamp -> /api/store/catalog?q=lamp excludes sold-out SKU cleanly before ranking.
    ...

def test_profile_addresses_cards_and_simulate_fulfillment_flow(api_client):
    # Signs up -> adds address & sandbox card -> checks out -> pays -> simulates ship & deliver -> verifies timeline.
    ...
```

- [ ] **Step 2: Run test to verify failure**
  Run: `d:\.AI\sightcart\.venv\Scripts\python.exe -m pytest tests/test_storefront_api.py -v` -> Expected: FAIL.

- [ ] **Step 3: Implement live-stock search filtering, local `/catalog-images/{id}-{n}.webp` discovery, profile routes, and `server.py` auth/CSRF middleware**
  Pass live `commerce.stock()` into `StoreEngine.search`, `home_search`, and `recommendations`; fix `product.images` startup logic; mount `/ops` redirect to `/?view=ops`.

- [ ] **Step 4: Run integration tests + unmodified `scripts/smoke.py`**
  Run: `d:\.AI\sightcart\.venv\Scripts\python.exe -m pytest tests/test_storefront_api.py -v` and verify `scripts/smoke.py` against a live test server -> Expected: ALL PASS.

- [ ] **Step 5: Commit**
  `git add server.py commerce.py vendor/product_reranker/ scripts/prepare_preview.py tests/test_storefront_api.py && git commit -m "feat(api): wire profile endpoints, live-stock ranking, and local PDP gallery"`

---

### Task 5: Frontend ES Module Bridge, Auth/Signup Dialogs & Persona Switcher

**Files:**
- Modify: `d:\.AI\sightcart\web\index.html` & `d:\.AI\sightcart\web\app.js`
- Create: `d:\.AI\sightcart\web\js\api.js`, `session.js`, `dialog.js`, `auth-drawer.js`
- Create: `d:\.AI\sightcart\web\css\platform.css`

**Interfaces:**
- Consumes: `/api/auth/me`, `/api/auth/{login,signup,logout,demo-switch}`
- Produces:
  - `apiFetch(path, options)`: attaches `X-Sightcart-CSRF`, handles `401`/`409`, supports `AbortSignal`
  - `sessionStore`: holds reactive user/guest principal, clears stale route requests on switch
  - `openAuthDialog(initialMode: "signin" | "signup")`

- [ ] **Step 1: Add browser/HTTP asset route assertions to verify root-relative `/style.css`, `/app.js`, and `/assets/js/*` load with HTTP 200 on `/`, `/store/`, and `/store/p/{slug}`**

- [ ] **Step 2: Run test to verify failure on `/store/p/{slug}` relative assets**

- [ ] **Step 3: Implement native `<script type="module" src="/app.js">` bridge, CSRF-aware `api.js`, `session.js`, `dialog.js`, and Modern Web Guidance `<dialog>` auth/signup/persona UI**
  - Sign-in uses `autocomplete="username"`, `current-password`, show/hide password toggle (`aria-pressed`), and `Sign in` button.
  - Sign-up uses single `autocomplete="name"`, `email`, `new-password`, zero confirmation duplicates.
  - Switch `web/index.html` links from `"style.css"`/`"app.js"` to `"/style.css"`/`"/app.js"` cleanly.

- [ ] **Step 4: Verify all module imports resolve cleanly (`200 OK`) and DOM controls preserve existing `smoke` IDs**

- [ ] **Step 5: Commit**
  `git add web/index.html web/app.js web/js/ web/css/platform.css && git commit -m "feat(ui): migrate shell to ES modules and add accessible auth & persona dialogs"`

---

### Task 6: Customer Profile Hub (`?view=profile`) & Rich PDP Enhancements (`?view=product&slug=...`)

**Files:**
- Create: `d:\.AI\sightcart\web\js\profile-view.js`
- Create: `d:\.AI\sightcart\web\js\product-enhancements.js`
- Modify: `d:\.AI\sightcart\web\app.js` & `d:\.AI\sightcart\web\css\platform.css`

**Interfaces:**
- Consumes: `web/js/api.js`, `web/js/session.js`, `/api/profile/*`, `/api/store/products/{slug}`
- Produces: `mountProfileView(root, ctx) -> cleanup`, `enhanceProductView(root, productPage, ctx) -> cleanup`

- [ ] **Step 1: Write SPA UI contract test verifying profile tabs, fulfillment timeline actions, PDP gallery switcher, compatibility pills, and policy badge DOM hooks**
- [ ] **Step 2: Run check to confirm failure before implementation**
- [ ] **Step 3: Implement `profile-view.js` (horizontal `<div role="tablist">` tabs, container-query `.table-wrapper` orders table, sandbox `Simulate Shipment` / `Simulate Delivery` buttons, addresses & card token forms) and `product-enhancements.js` (local `/catalog-images/` thumbnail gallery, device compatibility chips, `PolicyCatalog` return badge, Care/Specs/Policy tabs)**
- [ ] **Step 4: Run verification tests** -> Expected: PASS.
- [ ] **Step 5: Commit**
  `git add web/js/profile-view.js web/js/product-enhancements.js web/app.js web/css/platform.css && git commit -m "feat(ui): add customer profile hub and rich local-gallery PDP"`

---

### Task 7: Deep-Link SPA E2E Verification & Fast Offline GitHub Actions CI Gate

**Files:**
- Create: `d:\.AI\sightcart\tests\test_spa_routes_and_smoke.py`
- Create: `d:\.AI\sightcart\.github\workflows\checks.yml`

- [ ] **Step 1: Write end-to-end test exercising Guest Photo/Catalog -> Cart -> Sign-in Merge -> Checkout `policy_version` -> Expiry Boundary -> Delivery Timeline -> `/store/p/{slug}` deep links**
- [ ] **Step 2: Run full Plan 1 test suite**
  Run: `d:\.AI\sightcart\.venv\Scripts\python.exe -m pytest tests/ -v` -> Expected: ALL PASS.
- [ ] **Step 3: Author `.github/workflows/checks.yml` running `pytest`, asset module checks, and `scripts/smoke.py` on Python `3.11` & `3.12` matrix**
- [ ] **Step 4: Run `ruff check .` (if installed) & `pytest` final check**
- [ ] **Step 5: Commit**
  `git add tests/test_spa_routes_and_smoke.py .github/workflows/checks.yml && git commit -m "ci: add fast offline test matrix and Plan 1 end-to-end verification"`

---

### Plan 1 Execution Verification
Before marking Plan 1 complete:
1. Run `d:\.AI\sightcart\.venv\Scripts\python.exe -m pytest -v` and confirm 100% pass offline.
2. Start server on `127.0.0.1:8791` and run unmodified `python scripts/smoke.py --base http://127.0.0.1:8791`.
3. Hand off cleanly to **Plan 2 (`2026-12-06-plan-2-security-gate-and-hybrid-rag-copilot.md`)**.

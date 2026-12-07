# Sightcart Unified AI Commerce Platform — Software Requirements Specification

This document records the original design requirements. For current behavior, see the [implementation architecture](platform-architecture.md) and [evaluation reports](evaluation.md).

**Scope:** End-to-end unification of Sightcart Storefront Completion (Auth, Guest Merge, Profile, Rich PDP, Normalized Commerce v2), Security Gate & Versioned Hybrid RAG Copilot + CI Eval Gates, and Stateful Crash-Safe HITL Returns, `SigLIP 2` Visual Defect Triage & Smart Exchange Agent + Merchant `/ops` Console.

---

## 1. Executive Summary & Canonical Golden Transaction

Sightcart is upgraded from a stateless visual-search preview into a cohesive, production-grade **Agentic AI Commerce Platform** across three sequential, independently testable pillars:

1. **Pillar 1 — Storefront Completion, Auth, Profile & Normalized Commerce v2 (`Plan 1`)**: Server-backed customer/ops accounts, `scrypt` password hashing, dual-profile CSRF defense preserving unmodified `scripts/smoke.py`, atomic guest-to-user cart and order claim, immutable versioned return-policy contracts (`v1.0` vs `v2.0`), normalized `order_items`, fulfillment progression (`pending -> paid -> shipped -> delivered`), Customer Profile Hub (`?view=profile`), and local-gallery Rich PDP (`?view=product&slug=...`).
2. **Pillar 2 — `SecurityGate`, Versioned Hybrid RAG Copilot & CI Eval Gates (`Plan 2`)**: Pre-LLM PII/secret redaction + `450/64` overlapping-window prompt injection guard, structure-aware Markdown chunking over versioned policy docs and 250-SKU care/compatibility cards, dual-Qdrant hybrid retrieval (`IBM Granite` 384-d + `Qdrant/bm25` + `RRF(k=60)` + `FlashRank` ONNX reranker), strict order-scoped `policy_version` isolation (`0.0%` cross-version leakage), failover LLM routing (`$0` API budget), interactive Copilot drawer with Privacy Redaction Inspector, 5-stage ablation harness, and GitHub Actions `DeepEval` (4/5 judge runs) + `Promptfoo` OWASP LLM Top 10 gates.
3. **Pillar 3 — Crash-Safe HITL Returns, `SigLIP 2` Visual Evidence Triage, Smart Exchange & `/ops` Console (`Plan 3`)**: `LangGraph` `StateGraph` (`durability="sync"`, `version="v2"`, `interrupt()`) persisted on `artifacts/returns-checkpoints.sqlite3`, pure-Python version-aware `evaluate_return_policy`, calibrated `SigLIP 2` SKU/catalog-spoof visual verification with authenticated evidence vault, `PairRankers.similar` Smart Exchanges waiving `v2.0`'s 10% open-box electronics fee, atomic settlement (`inventory.stock` vs `damaged_stock` quarantine, `refund_ledger`, `store_credit_ledger`), Merchant `?view=ops` Console, and Suite A (30 Chaos/Hard-Kill cases) + Suite B (16-task `tau2-bench` `pass^1..pass^4`).

### Canonical Cross-Platform Golden Transaction
A single user journey exercises all three pillars together:
1. A guest shopper uploads a photo to find headphones (`audio` collection), inspects compatible cables/cases and the stamped department return-policy badge on the PDP (`/catalog-images/{id}.webp`), adds the item to the bag, and signs in — atomically merging their guest cart and order access.
2. The shopper checks out before `2026-11-01T00:00:00Z` (stamping immutable `policy_version="v1.0"` on the order), pays, and uses the sandbox fulfillment controls to advance `paid -> shipped -> delivered` (`delivered_at_iso` set immutably).
3. After the storefront upgrades its active policy to `v2.0`, the shopper opens the Copilot drawer from that delivered order and accidentally pastes a Visa card number while asking whether opened headphones incur a restocking fee. `SecurityGate` redacts `<CREDIT_CARD_1>` before retrieval, LLM inference, and telemetry; `KnowledgeRAGService` locks retrieval to `order.policy_version == "v1.0"`, citing `v1.0` rules (`0` fee for unopened or eligible within window, zero `v2.0` leakage).
4. The shopper opens the Guided Return Drawer (`?view=profile` or `?view=orders`), uploads a defect photo (`SigLIP 2` verifies purchased SKU cosine vs competing SKUs and flags stock catalog photos if spoofed), compares cash refund against an in-stock `PairRankers.similar` Smart Exchange, survives a simulated process kill mid-HITL or post-commit, and finishes when an `ops_reviewer` approves the decision in `?view=ops` — settling `refund_ledger`, `store_credit_ledger` / exchange fulfillment, and `damaged_stock` quarantine exactly once.

---

## 2. System-Wide Non-Functional Constraints & Runtime Envelope

- **Python Runtime (`NFR-1`)**: Target CPython `>=3.11,<3.13`. Local Windows `.venv` is verified on CPython `3.11.9` x64 (`fastapi==0.139.0`, `qdrant-client==1.20.0`, `fastembed==0.9.1`, `numpy==2.4.6`, `onnxruntime==1.28.0`, `transformers==5.14.1`, `torch==2.13.0`, `langgraph==1.2.9`). CI verifies both `3.11` and `3.12`. Evaluation-heavy tools (`deepeval`, `promptfoo`) live in isolated dev/eval dependencies (`requirements-eval.txt` / Node `npx promptfoo`).
- **SQLite Concurrency & WAL-Reset Safety (`NFR-2`)**:
  - Separate databases: `artifacts/store.sqlite3` (all commerce, auth, profile, ledger, and audit state) vs `artifacts/returns-checkpoints.sqlite3` (LangGraph `SqliteSaver` checkpoints exclusively).
  - Because CPython `3.11.9` bundles `sqlite3` `3.45.1` (below SQLite `3.51.3`, which fixed the WAL-reset corruption race under concurrent connections), `Commerce` MUST inspect `sqlite3.sqlite_version_info` at startup:
    - When `< (3, 51, 3)` (unless `SIGHTCART_FORCE_WAL=1` is explicitly set in tests on patched builds): configure `PRAGMA journal_mode=DELETE` (rollback journal) + `PRAGMA foreign_keys=ON` + `PRAGMA busy_timeout=5000` + in-process `threading.RLock()` (`commerce_write_lock`).
    - When `>= (3, 51, 3)`: configure `PRAGMA journal_mode=WAL` + `PRAGMA synchronous=NORMAL` + `PRAGMA foreign_keys=ON` + `PRAGMA busy_timeout=5000`.
  - Read-only queries (`stock()`, `cart()`, `orders()` GET paths) MUST NOT issue `BEGIN IMMEDIATE` write transactions.
  - `artifacts/returns-checkpoints.sqlite3` uses one dedicated `SqliteSaver` connection (`check_same_thread=False`) serialized behind an explicit `graph_lock` acquired inside `asyncio.to_thread()`. Commerce transactions MUST NEVER wait on the graph or LLM/vision calls.
- **Dual-Qdrant & Memory Budget `< 2.5 GB` (`NFR-3`)**:
  - Separate local Qdrant directories: `artifacts/text-index` (owned by `StoreEngine` for 250-SKU catalog search) and `artifacts/knowledge-index` (owned by `KnowledgeRAGService` for policies & SKU care/compatibility docs). Run 1 ASGI worker in local Qdrant file mode.
  - Reuse `StoreEngine.dense` (`ibm-granite/granite-embedding-small-english-r2`, `threads=2`) and `StoreEngine.sparse` (`Qdrant/bm25`, `threads=2`). Acquire `StoreEngine.lock` only during query/document embedding and release before `knowledge-index` Qdrant calls or `FlashRank` ONNX scoring.
  - Under constrained RAM (`< 2.5 GB` Windows host): support `SIGHTCART_EAGER_VISION=0` to skip background `Encoder` warm-up at boot and lazy-load `VisualIndex.encoder` on demand inside `visual_lock` with single-job inference admission; enforce `<= 8 MiB` byte limit *before* multipart/PIL decode and `<= 16 MP` pixel cap inside `decode_photo`; configure opt-in Ollama failover with `OLLAMA_NUM_PARALLEL=1`, `OLLAMA_MAX_LOADED_MODELS=1`, and per-request `keep_alive=0`.
- **Zero-Cost LLM & Offline Test Determinism (`NFR-4`)**:
  - LLM budget strictly `\$0`: failover chain `Groq Free Tier -> Gemini Flash Free Tier -> opt-in local Ollama (qwen3:4b-q4_K_M, keep_alive=0) -> DeterministicMock`.
  - All unit, API, chaos, and ablation `pytest` runs execute `100%` offline with zero external HTTP calls (`127.0.0.1` loopback + local ONNX/NumPy/SQLite artifacts or test doubles).
- **Backward Compatibility & Aesthetic Integrity (`NFR-5`)**:
  - Unmodified `python scripts/smoke.py` MUST pass cleanly in loopback smoke mode (including `0`-second guest cookie race, dual-client `checkout`, idempotent `/pay` & pre-shipment `/refund`, and `--photo` invalid-byte `422`).
  - UI strictly adheres to Sightcart's light-mode Architectural Studio design system (`docs/identity.md`): Cobalt `#0047FF`, Navy `#142252`, Ink `#0B0D10`, Graphite `#4E5668`, Studio Porcelain `#F7F9FC` / `#FFFFFF`, zero violet/lavender gradients, local system fonts (`Georgia`, `Segoe UI`, `Consolas`), and **Modern Web Guidance** accessibility/autofill rules.

---

## 3. Functional Requirements — Pillar 1: Storefront, Auth, Profile & Commerce v2

### `FR-1.1` Identity, Password Auth, Sessions & Sandbox Demo Personas
- **Account Roles**: `customer` and `ops_reviewer`. Public `/api/auth/signup` ALWAYS assigns role `customer` and ignores any client-supplied role field.
- **Password Security**: Hash passwords with `hashlib.scrypt(password.encode("utf-8"), salt=salt, n=16384, r=8, p=1, dklen=32)` using per-user 16-byte CSPRNG salt (`secrets.token_bytes(16)`), constant-time verification (`hmac.compare_digest`), executed *outside* `commerce_write_lock`.
- **Opaque Server-Issued Tokens**: Both `sightcart_session` (authenticated) and `sightcart_guest` (unauthenticated guest) store `SHA-256` token digests in `auth_sessions` and `guest_sessions` respectively — never trusting raw client-chosen IDs. Rotate session token and CSRF secret on login, signup, logout, and demo persona switch.
- **Invalid Account Cookie Handling**: If `sightcart_session` is sent by a client and is expired, revoked, or malformed, protected endpoints and session-aware mutations MUST fail closed with `401 Unauthorized` (never silently fall back to guest ownership).
- **Sandbox Demo Persona Switcher** (`POST /api/auth/demo-switch`, enabled only when `SIGHTCART_DEMO_MODE=1`):
  - `ava@sightcart.demo` (`customer`): pre-seeded with `v1.0` delivered electronics order (`status="delivered"`, `delivered_at_iso` 10 days ago) and a `v2.0` order (`> \$150` item), saved shipping addresses, Visa sandbox token, and `\$15.00` store credit.
  - `liam@sightcart.demo` (`customer`): pre-seeded with `prior_returns_90d=3` (triggers `high_return_frequency` HITL escalation in Plan 3).
  - `ops@sightcart.demo` (`ops_reviewer`): merchant operations reviewer for `?view=ops`.
  - Persona switch MUST NOT merge the previous persona's cart/orders and MUST rotate CSRF tokens + instruct UI to abort in-flight requests.

### `FR-1.2` Dual-Profile CSRF & Origin Defense
- Every cookie-backed state-changing request (`POST`, `PUT`, `PATCH`, `DELETE`) checks:
  1. Reject `Sec-Fetch-Site: cross-site` with `403`.
  2. Reject `Origin: null` or any `Origin` / parsed `Referer` origin not strictly matching configured `scheme://host[:port]` with `403`.
  3. **Deployed / Strict Profile (`SIGHTCART_CSRF_MODE=strict`)**: Require valid HMAC/session-bound `X-Sightcart-CSRF` header matching the active `sightcart_session` or `sightcart_guest` record on **all** mutations (including `/api/auth/login`, `/api/auth/signup`, guest cart/checkout/order actions).
  4. **Loopback Smoke Compatibility Profile (`SIGHTCART_LOOPBACK_SMOKE_COMPAT=1`, allowed only when bound to loopback without `X-Forwarded-*` proxy headers)**: Permit missing `X-Sightcart-CSRF` ONLY when **all** of `Origin`, `Referer`, and `Sec-Fetch-Site` headers are absent, the caller holds a valid unauthenticated `sightcart_guest` session, and the path is one of `/api/cart/items`, `/api/checkout`, `/api/orders/{id}/pay`, `/api/orders/{id}/cancel`, or `/api/orders/{id}/refund`.
- `POST /api/store/visual-search` remains stateless and exempt from CSRF so read-only photo queries never require an account cookie.

### `FR-1.3` Atomic Guest-to-User Cart & Order Claim Merge
- On `POST /api/auth/login` or `POST /api/auth/signup`, inside one `BEGIN IMMEDIATE` transaction:
  1. If a valid, unclaimed `sightcart_guest` session exists, verify it has not already been claimed.
  2. **Cart Merge**: Combine guest cart lines into the user's `carts` rows by `product_id`, summing quantities and clamping each SKU to `min(99, live_inventory_stock)`. Return structured `merge_summary.adjustments` (e.g., `requested_qty`, `merged_qty`, `reason`) so the UI announces quantity adjustments cleanly. Delete zeroed lines and clear guest cart rows.
  3. **Order Claim**: Transfer `orders.owner_id` from `guest:{guest_id}` to `user:{user_id}` while preserving `orders.checkout_scope` unchanged so existing `UNIQUE(checkout_scope, request_id)` constraints never collide with duplicate `request_id` keys across guest and user sessions; authorize `claimed_scopes` for `user:{user_id}` idempotency replays.
  4. Mark `guest_sessions.claimed_by_user_id = user_id` and `claimed_at`. Any stale concurrent request still bearing the retired guest cookie MUST receive `409 Conflict` (`code="guest_claimed_refresh"`) and MUST NOT recreate guest state or gain account access.

### `FR-1.4` Immutable Versioned Policy Contract (`policy_catalog.py`)
Owned by Plan 1 as the **single source of truth** consumed by PDP badges (Plan 1), Copilot RAG retrieval & fact verification (Plan 2), and deterministic `evaluate_return_policy` (Plan 3).

| Policy Parameter | `v1.0` (Orders before `2026-11-01T00:00:00Z`) | `v2.0` (Orders on/after `2026-11-01T00:00:00Z`) |
|---|---|---|
| **Standard Collections** (`accessories`, `workspace`, `kitchen`, `sports`, `home`, `style`, `pets`) | `30d` window (`37d` goodwill) | `30d` window (`37d` goodwill) |
| **Electronics Collections** (`computers`, `phones`, `tablets`, `audio`) — Unopened / Defective | `30d` (`37d` goodwill) | `15d` non-defective (`22d` goodwill); defect extends to `30d` (`37d` goodwill) |
| **Opened Electronics Restocking Fee** (Non-defective cash return) | `0 bps` (`0%`) | `1000 bps` (`10%`), **waived to `0%` on Smart Exchange** |
| **Beauty & Personal Care** (`beauty`) | Sealed `30d`; opened `auto_reject` | Sealed `30d`; opened `auto_reject` |
| **Pantry / Consumables** (`pantry`) | Defective/damaged only (`14d`); non-defective `auto_reject` | Defective/damaged only (`7d`); non-defective `auto_reject` |
| **Gift Cards** (`gift_card` tag/kind) | Always non-returnable | Always non-returnable |
| **Auto-Refund Cap** (`needs_human_review` above cap) | `20_000` cents (`\$200.00`) | `15_000` cents (`\$150.00`) |
| **Courtesy Credit Cap** | `2_500` cents (`\$25.00`) | `2_500` cents (`\$25.00`) |
| **Frequent Return HITL Trigger** | `prior_returns_90d >= 3` | `prior_returns_90d >= 3` |

### `FR-1.5` Commerce v2 Schema, Read/Write Decoupling & Fulfillment State Machine
- **Schema-Versioned Migration**: Transactional backfill parses existing `orders.lines` JSON into normalized `order_items(order_item_id, order_id, product_id, quantity, unit_price_cents, refunded_qty, exchanged_qty, policy_tier, product_snapshot_json)`, assigns `policy_version = 'v1.0'` to legacy pre-migration rows, validates `sum(qty * unit_price_cents) == orders.total`, preserves `orders.lines` snapshot compatibility, and never fabricates ledger entries for pre-existing `refunded` rows.
- **API Shape Compatibility**: Existing order endpoints MUST continue returning `{id, status, total_cents, items: [{product, quantity, ...}], expires_at}` plus additive fields (`policy_version`, `delivered_at_iso`, `fulfillment_events`, `order_items`, `return_cases_summary`).
- **Checkout Idempotency Scope & Cart Hash**: Support client-supplied `checkout_scope` (defaulting to current `guest` or `user` scope when omitted so legacy `request_id`-only smoke clients isolate cleanly). Compute SHA-256 `cart_hash` over sorted `(product_id, quantity, unit_price_cents)`. On checkout retry, check `UNIQUE(checkout_scope, request_id)` **before** inspecting live cart: identical `cart_hash` returns the original order `200`; differing `cart_hash` or `expected_total_cents` returns `409`.
- **15-Minute Expiry Boundary Commit**: Take `now` inside `BEGIN IMMEDIATE`. When `now >= expires` on a `pending` order during `pay`, `cancel`, or conflicting SKU `checkout`, commit `pending -> expired` and restore inventory **before** releasing the transaction and returning `409 Conflict` with the authoritative refreshed status.
- **Fulfillment Lifecycle & Pre-Shipment Refund Guard**:
  - Fulfillment statuses: `pending -> paid -> shipped -> delivered`, plus pre-delivery terminal states `cancelled`, `expired`, and pre-shipment `refunded`.
  - Sandbox endpoint `POST /api/orders/{order_id}/simulate-fulfillment` (`stage="ship" | "deliver"` when `SIGHTCART_DEMO_MODE=1`): sets `shipped_at_iso` or immutable `delivered_at_iso` on first transition (`delivered_at_iso` never resets on retry).
  - `POST /api/orders/{order_id}/refund`: succeeds idempotently ONLY for `paid -> refunded` (recording pre-shipment settlement in `refund_ledger` + restoring `inventory.stock` once) or legacy/pre-shipment `refunded -> refunded`. Once `status in ("shipped", "delivered")`, return `409 Conflict` instructing callers to use `/api/returns/turn`.
- **Live-Stock Search Eligibility**: `StoreEngine.search()`, `home_search()`, and `recommendations()` accept live `stock_map` from `Commerce.stock()` *before* ranking so `stock == 0` items are excluded cleanly and restocked items immediately reappear.

### `FR-1.6` Customer Profile Hub (`?view=profile`) & Rich PDP (`?view=product&slug=...`)
- **Profile Hub (`?view=profile`)**: Uses accessible horizontal `<div role="tablist">` tabs across:
  1. **Overview & Orders**: Authenticated summary, full order timeline (`pending -> paid -> shipped -> delivered` + linked return-case status badges), sandbox `Simulate Shipment` / `Simulate Delivery` triggers, quick `Ask Copilot about this order` and `Start return / exchange` actions, and container-query responsive ledger table.
  2. **Shipping Addresses**: Default & saved addresses using Modern Web Guidance autofill (`autocomplete="street-address"`, `address-level2`, `address-level1`, `postal-code`, `country-name`).
  3. **Payment Methods & Store Credit**: Sandbox card token metadata (last-4 + brand + active/expired test toggle for `inactive_payment_method` HITL testing — zero real PAN storage) + `store_credit_ledger` balance & history.
  4. **Returns & Support**: Live list of user's return/exchange cases synced with `?view=orders` and Plan 3 polling/refresh.
- **Rich PDP (`?view=product&slug=...`)**:
  - Fix startup `product.images` overwrite in `server.py`: `images[0] = f"/catalog-images/{id}.webp"`, plus sorted locally cached `/catalog-images/{id}-{n}.webp` (`n >= 2`), never requesting external CDN URLs at runtime.
  - Display thumbnail gallery switcher, live stock badge, department `PolicyCatalog` return-window badge (showing active `v2.0` terms + open-box/exchange note), `device` & `compatible_with` spec table, `Similar silhouettes`, `Complements & pairings`, and inline **"Ask Product & Policy Copilot"** button opening the Copilot drawer pre-bound to the SKU.

---

## 4. Functional Requirements — Pillar 2: `SecurityGate` & Versioned Hybrid RAG Copilot

### `FR-2.1` Shared `SecurityGate` & Privacy Redaction Boundary
- Every user prompt to `/api/ai/ask` and free-text return message to `/api/returns/turn` passes synchronously through `SecurityGate.sanitize(text)` *before* embeddings, vector retrieval, LLM routing, judges, or external tracing (`Langfuse`).
- **Deterministic Recognizers**:
  - **Credit cards**: 13–19 digits (with optional spaces/dashes) passing **Luhn checksum** $\to$ `<CREDIT_CARD_n>`.
  - **IBAN**: country + mod-97 valid checksum $\to$ `<IBAN_n>`.
  - **Email & Phone**: RFC-like email $\to$ `<EMAIL_n>`; formatted US/EU/EG/international phone numbers $\to$ `<PHONE_n>`.
  - **Street Addresses**: Documented structured regex scope (street number + street suffix `St|Ave|Rd|Blvd|Ln|Dr|Way|Ct|Pl|Pkwy|Sq` or PO Box / unit) $\to$ `<ADDRESS_n>`.
  - **Secrets / Tokens**: `sk-...`, `gsk_...`, `AIza...`, `ghp_...`, Bearer JWTs (`eyJ...`), and DB connection strings (`postgres://`, `sqlite://`, `mongodb+srv://`, `redis://`) $\to$ `<SECRET_n>`.
- **Fail-Closed & Prompt Isolation**: Never inject saved user profile email, street address, or card metadata into LLM prompts or trace payloads. If `SecurityGate` raises an unexpected internal error, fail closed (`422` / safe refusal) and make zero downstream calls.
- **Overlapping-Window Injection Scanner**: Slide character windows of `window=450` chars with `overlap=64` (step `386`), always evaluating the final trailing slice `[max(0, len-450):len]` so boundary-splitting injections cannot bypass scanning. Score weighted adversarial rules (role hijacks, instruction overrides, system-prompt exfiltration, cross-version override attempts, delimiter spoofing `</doc>`). Score `>= threshold` (`0.65`) blocks inference with `400` / structured refusal card.
- **UI Privacy Redaction Inspector**: `/api/ai/ask` returns `security: {blocked, redaction_count, entity_types, injection_score}` — strictly placeholder type counts (`CREDIT_CARD: 1`), **never** echoing matched raw strings.

### `FR-2.2` Structure-Aware Knowledge Corpus & Dual-Qdrant Hybrid Retrieval
- **Markdown Structure-Aware Chunker (`ai/chunker.py`)**: Parse Markdown headings hierarchy (`h1 > h2 > h3`), preserve Markdown tables, fenced code blocks, and `[!IMPORTANT]` / `[!WARNING]` callouts intact without mid-table splits (`max_chars=900` soft cap for prose paragraphs, atomic exemption for intact tables up to `1800` chars).
- **Knowledge Corpus (`ai/corpus.py`)**:
  - `data/policies/v1.0.md`, `data/policies/v2.0.md`, `data/policies/changelog_v1_to_v2.md` tagged with `doc_kind="policy"`, `policy_version="v1.0"|"v2.0"|"diff"`, `department`.
  - 250 deterministic SKU Care, Sizing, Return & Device Compatibility docs generated offline from `data/catalog.json` + `PolicyCatalog`, tagged with `doc_kind="sku_doc"`, `product_id`, `slug`, `collection`, `kind`, `policy_version="active"`.
- **Dual-Qdrant Retrieval (`artifacts/knowledge-index`)**:
  - Separate `QdrantClient(path="artifacts/knowledge-index")` managed cleanly during app lifespan; uses `StoreEngine.embed_documents()` / `embed_query()` (briefly holding `StoreEngine.lock` only during FastEmbed inference).
  - Pre-filter in Qdrant (`Filter(must=...)`):
    - **Order-specific queries**: Server resolves authorized `order_id` $\to$ stamps immutable `target_version = order.policy_version`; Qdrant filter forbids chunks from any conflicting `policy_version`. Client-supplied `policy_version` overrides on order queries are ignored/rejected.
    - **Comparison queries** (*"How did electronics returns change from v1.0 to v2.0?"*): Run two parallel pre-filtered queries (`policy_version="v1.0"` top-10 + `policy_version="v2.0"` top-10 + diff changelog top-5) ensuring balanced evidence coverage for *both* versions before reranking.
  - **Fusion & Reranking**: Qdrant `Prefetch(dense, limit=15)` + `Prefetch(bm25, limit=15)` $\to$ `FusionQuery(RRF, k=60)` $\to$ **`FlashRank` ONNX pointwise cross-encoder** (`top-15 -> top-5`).
  - **No Semantic Cache**: Semantic query caching across principals/orders/policy versions is explicitly prohibited to guarantee zero cross-version or cross-tenant leakage.

### `FR-2.3` XML-Grounded Prompting, `$0` Failover LLM & Post-Check Verification
- Escape XML special characters (`<`, `>`, `&`) inside chunk content and wrap top-5 passages as `<doc id="d1" version="..." source="..." kind="...">...</doc>`. Append structured authoritative facts from `PolicyCatalog` when an order or department is resolved.
- **Structured Output Schema**: LLM must return JSON `{answer, citations: [{doc_id, version, snippet}], confidence, abstained, reason_code}`.
- **Failover Chain**: `Groq (llama-3.3-70b-versatile / Free Tier)` $\to$ `Gemini 2.5 Flash (Free Tier)` $\to$ opt-in `Ollama (qwen3:4b-q4_K_M, keep_alive=0)` $\to$ `DeterministicMock` (extractive grounded synthesizer for `$0` offline CI & zero-key demo mode). Enforce bounded retries on transient HTTP `429/5xx/timeout` only within a shared `12.0s` request budget.
- **Calibrated Abstention & Post-Generation Verifier**:
  - If max `FlashRank` score `< ABSTENTION_THRESHOLD` (`0.22`) or evidence covers `< 2` versions on a comparison query, return calibrated abstention (*"I don't have verified policy or SKU documentation for that claim."* + safe next steps).
  - **Python Post-Verifier**: Reject/strip any citation whose `doc_id` or `version` is absent from the allowed retrieved context; validate any stated dollar cap / return window numbers against `PolicyCatalog` for `target_version`; assert `cross_version_leakage == 0`.

### `FR-2.4` Copilot Drawer (`web/js/copilot-drawer.js`)
- Opens via header trigger, PDP *"Ask Product & Policy Copilot"* button (bound to `slug`), or Profile/Order *"Ask Copilot"* button (bound to `order_id`).
- Displays context lock pill (`Order #... · Policy v1.0 (locked)`), sanitized prompt preview when redactions occur, clickable citation chips expanding source passage + version badge, and plain-text DOM rendering (`textContent`).

### `FR-2.5` 5-Stage RAG Ablation & Trusted CI Eval Gates
- `scripts/eval_rag_ablation.py` evaluates 40 curated queries (`order_v1`, `order_v2`, `comparison`, `sku_care_compat`, `unanswerable`, `injection_pii`) across 5 modes on identical corpus & dataset:
  1. `bm25_only`
  2. `dense_only`
  3. `hybrid_rrf`
  4. `hybrid_flashrank`
  5. `full_versioned_verified` (version filter + `FlashRank` + abstention + citation/leakage post-check)
- Fast offline CI workflow (`.github/workflows/checks.yml`): runs unit/API tests, unmodified `smoke.py`, `eval_rag_ablation.py` (hard gate: `cross_version_leakage == 0.0`, `citation_validity == 1.0`, `flashrank_mrr >= rrf_mrr`), and Plan 3 Suite A/B.
- Trusted release workflow (`.github/workflows/ai-evals.yml`): runs **`DeepEval`** (pinning judge model, 4/5 independent judge passes required per thresholded metric, explicit failure on missing credentials or skipped job) and **`Promptfoo`** OWASP LLM Top 10 security scan (`evals/promptfoo.yaml`).

---

## 5. Functional Requirements — Pillar 3: Stateful HITL Returns, `SigLIP 2` Visual Evidence & Merchant `/ops` Console

### `FR-3.1` Durable `StatefulPolicyGraph` & Replay Safety
- **Separate Checkpoint DB**: `LangGraph` `StateGraph` compiled with `SqliteSaver` on `artifacts/returns-checkpoints.sqlite3`, invoked with `durability="sync"` and `version="v2"`, protected by `graph_lock` inside `asyncio.to_thread()`.
- **Turn Receipt Idempotency**: Store `turn_receipts(thread_id, client_message_id, payload_hash, response_json)` in `store.sqlite3`. Identical retry returns cached `response_json`; conflicting payload hash for the same `(thread_id, client_message_id)` raises `409 Conflict`.
- **Immutable Proposal ID & Fingerprint**:
  - `proposal_id = SHA-256(["proposal-v2", thread_id, client_message_id, proposal_revision])`.
  - `proposal_fingerprint` hashes `(customer_id, order_id, policy_version, sorted_line_quantities, action, exchange_sku_id, eligible_amount_cents, fee_bps, human_decision)`.
  - If a process crashes *after* `store.sqlite3` commits `decisions` + `refund_ledger` but *before* `SqliteSaver` saves the post-interrupt resume checkpoint, the replayed `commit_node` MUST query `decisions` by `proposal_id` first and return the recorded settlement (`status="duplicate_noop"` / settled outcome) without re-charging, re-crediting, or failing.
- **Pydantic Strictness**: Use `@field_validator(..., mode="before")` rejecting `bool` (`True`/`False`) on all integer quantity and cent fields.

### `FR-3.2` Version-Aware Deterministic `evaluate_return_policy`
- Pure function in `returns/policy_engine.py` reading `order.policy_version` (`v1.0` vs `v2.0`) and each line item's Sightcart `collection` via Plan 1's `PolicyCatalog` (using explicit `reference_time` UTC, rejecting naive datetimes).
- Strict 7-step evaluation precedence:
  1. Missing required fields (`order_id`, `action`, `item_ids`/`quantities`) $\to$ `request_customer_info`.
  2. Order existence, caller ownership (`order.customer_id == authenticated_customer_id`), valid `delivered_at_iso <= reference_time`, non-cancelled status, and valid `qty <= (quantity - refunded_qty - exchanged_qty)`.
  3. Order status rules: `pending` allows `cancel` only; `shipped` returns `request_customer_info(order_in_transit)`; `delivered` enforces `return`, `exchange`, or `refund_compensation` (once per order).
  4. Hard denials: `gift_card`, opened `beauty`/`personal_care`, expired non-defective `pantry`, and exceeded collection/policy maximum goodwill windows (`auto_reject`).
  5. Evidence gate: `defective` or `damaged_in_transit` requires uploaded case photo (`request_customer_info(missing_photo_evidence)`).
  6. HITL escalation triggers (`needs_human_review`): `payment_method_status != "active"`, `goodwill_triggered`, `eligible_amount_cents > policy.auto_refund_cap_cents` (`20_000` in `v1.0`, `15_000` in `v2.0`), `prior_returns_90d >= 3`, `courtesy_credit > 2_500`, `visual_sku_mismatch`, `exact_catalog_photo_warning`, or `inconclusive_low_confidence`.
  7. Eligible amount & fee computation: apply `1000 bps` fee on opened non-defective `v2.0` electronics cash `return` (`0 bps` on `exchange`, `v1.0`, or defect), clamp by remaining refundable order balance, and return `auto_approve`.

### `FR-3.3` Calibrated `SigLIP 2` Visual Evidence Triage & Protected Vault
- **Pre-Decode Admission & Size Bounds**: Enforce `<= 8 MiB` request body limit *before* multipart/PIL spooling (`Content-Length` + streaming byte cap) and `<= 16 MP` inside `decode_photo`, executing `Encoder` inference under bounded concurrency (single in-flight visual job lock shared cleanly with catalog visual search).
- **`VisualIndex.verify_sku_photo(photo, purchased_product_id)`** reports:
  - `status`: `"verified_sku_match" | "exact_catalog_photo_warning" | "inconclusive_low_confidence" | "visual_sku_mismatch" | "unavailable"`
  - `purchased_sku_cosine`, `top1_product_id`, `top1_cosine`, `margin` (`top1 - purchased`), `exact_catalog_photo_id`, `model_version`, `adapter_version`.
- **Calibrated Rules**:
  - `exact_catalog_photo_id is not None`: flag `exact_catalog_photo_warning` (prevents spoofing stock catalog images as customer defect photos) and escalate to HITL.
  - Missing vectors/weights in CI degraded mode: return `status="unavailable"` with `None` cosines (never fake scores outside injected test doubles) and route defect cases to HITL.
  - `purchased_sku_cosine < LOW_SKU_THRESHOLD (0.28)` AND `top1_product_id != purchased_product_id` AND `margin >= MISMATCH_MARGIN (0.08)`: flag `visual_sku_mismatch` + HITL escalation.
  - Defect authenticity remains a human `/ops` reviewer judgment; `SigLIP 2` acts as triage/match evidence.
- **Protected Vault Storage**: Strip EXIF/metadata, re-encode to clean WebP under `artifacts/evidence-vault/{case_id}/{evidence_id}.webp` (outside `/assets` and `/catalog-images` static mounts), and serve exclusively via authenticated `/api/returns/cases/{case_id}/evidence/{evidence_id}` enforcing caller ownership or `ops_reviewer` role.

### `FR-3.4` Smart Exchange (`PairRankers.similar`) & Atomic Return/Quarantine Settlement
- **Smart Exchange Candidate Pipeline**:
  1. Hard filter: `inventory.stock > 0`, same `kind` (or device compatibility `compatible_with` match), price within `[0.5x, 1.35x]` of returned unit price.
  2. Score with `StoreEngine` `pair` Qdrant cosine + `PairRankers.similar` LightGBM booster (`models/v2-similar.txt`).
  3. Present top-3 in-stock exchanges showing live stock, compatibility note, net price delta, and explicit `\$0 open-box fee waiver` savings under `v2.0` electronics rules.
- **Atomic `BEGIN IMMEDIATE` Commit (`Commerce.commit_return_decision`)**:
  - Re-verify caller/reviewer role, immutable proposal fingerprint, remaining `(quantity - refunded_qty - exchanged_qty)`, and exchange SKU `inventory.stock > 0`. If replacement sold out before approval, reject cleanly (`409 replacement_out_of_stock`) prompting re-selection.
  - Record audit row in `decisions` (no FK on `order_id` so invalid/unknown-order attempts still audit cleanly) and financial row in `refund_ledger` (`REFERENCES orders(order_id)`, `UNIQUE(proposal_id)`).
  - Credit `store_credit_ledger` atomically for courtesy credits/store-credit refunds; create linked exchange order/fulfillment record & decrement `inventory.stock` atomically for exchanges.
  - Enforce conflicting decision `409 Conflict` vs identical `human_decision` retry `duplicate_noop`.
- **Inventory Disposition & Quarantine (`POST /api/ops/cases/{case_id}/receive`)**:
  - Physical restock does NOT happen until item receipt (or sandbox receipt confirmation).
  - Disposition `"sellable"` increments `inventory.stock`; `"defective"` or `"damaged_in_transit"` increments `damaged_stock` quarantine (excluded from storefront catalog search) exactly once per returned unit.

### `FR-3.5` Guided Return Drawer & Merchant `?view=ops` Console
- **Customer Return Drawer (`web/js/returns-drawer.js`)**: Triggered from `?view=profile` or `?view=orders` on delivered orders: line/quantity selector, reason & opened toggle, inline defect photo upload displaying `SigLIP 2` triage readout, Smart Exchange vs Cash Refund comparison cards, and live HITL case tracker.
- **Merchant `/ops` Console (`web/js/ops-view.js`, `?view=ops`, `/ops -> /?view=ops` redirect)**: Accessible only to `ops_reviewer` (`403` on API for `customer` role). Shows pending HITL queue, customer claim summary, policy triggers (`high_value_refund`, `goodwill_window_exception`, `v1.0` vs `v2.0`), side-by-side Purchased SKU (`/catalog-images/{id}.webp`) vs Protected Uploaded Evidence (`SigLIP 2` scores & spoof indicator), `Approve` / `Override Amount` / `Reject` actions, `Mark Received (Sellable / Damaged)` quarantine controls, responsive `refund_ledger` + `damaged_stock` audit tables, and sandbox `Reload Runtime` button draining `graph_lock` to prove durable checkpoint survival.

### `FR-3.6` Return Reliability & Agentic Evals (`Suite A` & `Suite B`)
- **Suite A (`scripts/eval_returns_suite_a.py`, 30 scenarios)**: Deterministic Chaos & Crash Harness running real subprocess `TerminateProcess` / `SIGKILL` both mid-interrupt and mid-commit (after ledger write, before checkpoint write), concurrent identical/conflicting `approve` vs `reject` races, replacement SKU stock-out races, catalog-photo spoof uploads, `v1.0` vs `v2.0` effective-date boundaries, expired card HITL escalations, and prompt injections inside return notes. Must achieve `30/30` pass with `0` duplicate ledger writes.
- **Suite B (`scripts/eval_returns_tau2.py`, 16 scenarios × 4 runs)**: Adapts `tau2-bench` methodology offline over Sightcart's live multi-turn `StatefulPolicyGraph` + `StoreEngine` + `Commerce` runtime, reporting `pass^1`, `pass^2`, `pass^3`, and `pass^4` metrics saved to `docs/returns-tau2-report.json`.

---

## 6. Requirements Traceability Matrix

| Requirement | Owning Plan & Task | Primary Automated Gate |
|---|---|---|
| `FR-1.1`, `FR-1.2`, `FR-1.3` (Auth, Dual CSRF, Guest Merge) | Plan 1 · Tasks 3, 4 | `tests/test_auth_and_merge.py`, `tests/test_auth_csrf.py`, `scripts/smoke.py` |
| `FR-1.4` (`v1.0`/`v2.0` 13-Collection `PolicyCatalog`) | Plan 1 · Task 1 | `tests/test_policy_catalog.py` |
| `FR-1.5` (Normalized `order_items`, Expiry Commit, Live Search Stock) | Plan 1 · Tasks 2, 4 | `tests/test_commerce_v2.py`, `tests/test_storefront_api.py` |
| `FR-1.6` (ES Module Bridge, Profile Hub, Local Multi-Image PDP) | Plan 1 · Tasks 5, 6, 7 | `tests/test_spa_routes_and_smoke.py`, `.github/workflows/checks.yml` |
| `FR-2.1` (`SecurityGate` PII + `450/64` Injection Scanner) | Plan 2 · Task 1, 5 | `tests/test_security_gate.py`, `tests/test_ai_ask_api.py` |
| `FR-2.2`, `FR-2.3` (Chunker, Dual-Qdrant + `FlashRank`, Zero Leakage) | Plan 2 · Tasks 2, 3, 4 | `tests/test_knowledge_chunker.py`, `tests/test_knowledge_retrieval.py`, `tests/test_copilot_verification.py` |
| `FR-2.4`, `FR-2.5` (Copilot Drawer, 5-Stage Ablation, `DeepEval`/`Promptfoo`) | Plan 2 · Tasks 6, 7 | `scripts/eval_rag_ablation.py`, `.github/workflows/ai-evals.yml` |
| `FR-3.1`, `FR-3.2` (`StatefulPolicyGraph`, `policy_engine`, Hard-Kill Replay) | Plan 3 · Tasks 1, 4 | `tests/test_returns_policy_engine.py`, `tests/test_returns_graph_and_crash_replay.py` |
| `FR-3.3` (Calibrated `SigLIP 2` Evidence Triage & Protected Vault) | Plan 3 · Task 2 | `tests/test_visual_evidence_triage.py` |
| `FR-3.4`, `FR-3.5`, `FR-3.6` (Smart Exchange, Quarantine, `/ops`, Suite A/B) | Plan 3 · Tasks 3, 5, 6, 7 | `tests/test_returns_settlement_and_exchange.py`, `tests/test_returns_and_ops_api.py`, `scripts/eval_returns_suite_a.py`, `scripts/eval_returns_tau2.py` |

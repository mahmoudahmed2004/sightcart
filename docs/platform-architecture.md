# Sightcart Unified AI Commerce Platform — System Architecture

**Status:** Approved Planning Baseline (Aligned with Codex Architecture Review Session `01a24be6-ac03-76b2-a00a-f152243e83f8`)  
**Companion Spec:** [platform-requirements.md](file:///d:/.AI/sightcart/docs/platform-requirements.md)

---

## 1. End-to-End Platform Architecture & Flows

### 1.1 Logical System Topology

```mermaid
flowchart TD
    UI["Browser SPA ES Modules ('web/app.js' + 'web/js/*')"] -->|"Same-Origin + 'X-Sightcart-CSRF'"| Edge["FastAPI Edge & Auth/CSRF Boundary ('server.py')"]

    Edge -->|"Session & Merge"| Auth["IdentityService ('auth.py')"]
    Edge -->|"Cart / Checkout / Fulfillment"| Comm["CommerceService ('commerce.py')"]
    Edge -->|"Catalog Search & Pair Ranking"| Store["StoreEngine ('vendor/product_reranker/store.py')"]
    Edge -->|"Policy Metadata & Matrix"| PolCat["PolicyCatalog ('policy_catalog.py')"]

    Edge -->|"Copilot Queries ('/api/ai/ask')"| SecGate["SecurityGate ('ai/security_gate.py')"]
    Edge -->|"Returns Turns ('/api/returns/turn')"| SecGate

    SecGate -->|"Sanitized Query + Resolved Order Version"| RAG["KnowledgeRAGService ('ai/knowledge_index.py' + 'ai/copilot.py')"]
    SecGate -->|"Sanitized Turn Payload"| RetRT["ReturnsRuntime ('returns/runtime.py' + 'returns/graph.py')"]

    Store -->|"Lock-Scoped Granite/BM25 Embeddings"| RAG
    Store -->|"PairRankers.similar & Pair Vectors"| RetEx["SmartExchange ('returns/exchange.py')"]
    PolCat -->|"v1.0 / v2.0 Rules & Facts"| RAG
    PolCat -->|"13-Collection Return Precedence"| RetPol["PolicyEngine ('returns/policy_engine.py')"]

    Edge -->|"Upload Bytes <= 8 MiB Before Decode"| Vis["VisualEvidenceService ('visual.py' + 'returns/evidence.py')"]
    Vis -->|"Calibrated SigLIP 2 Match & Spoof Verdict"| RetRT

    Store --> QCatalog[("Qdrant 'artifacts/text-index'")]
    RAG --> QKnow[("Qdrant 'artifacts/knowledge-index'")]
    Auth --> SQLStore[("SQLite 'artifacts/store.sqlite3'")]
    Comm --> SQLStore
    RetRT --> SQLStore
    RetRT --> SQLCkpt[("SQLite 'artifacts/returns-checkpoints.sqlite3'")]
    Vis --> Vault[("Local Vault 'artifacts/evidence-vault/'")]
```

### 1.2 Crash-Safe HITL Return, Photo Triage & Ledger Settlement Sequence

```mermaid
sequenceDiagram
    actor Shopper
    participant SPA as "Returns Drawer ('returns-drawer.js')"
    participant API as "Returns Router ('returns/routes.py')"
    participant Vis as "VisualEvidence ('visual.py')"
    participant Graph as "StatefulPolicyGraph ('returns/graph.py')"
    participant DB as "store.sqlite3 ('CommerceService')"
    participant Ckpt as "returns-checkpoints.sqlite3 ('SqliteSaver')"
    actor Reviewer as "Ops Reviewer ('ops-view.js')"

    Shopper->>SPA: "Select delivered order lines + upload defect photo"
    SPA->>API: "POST /api/returns/cases/{id}/evidence (<= 8 MiB)"
    API->>Vis: "Decode <= 16 MP + SigLIP 2 verify_sku_photo"
    Vis-->>API: "verified_sku_match / exact_catalog_photo_warning + WebP saved"
    SPA->>API: "POST /api/returns/turn (thread_id, client_message_id)"
    API->>DB: "Check turn_receipts (thread_id, client_message_id)"
    API->>Graph: "Run graph inside asyncio.to_thread + graph_lock"
    Graph->>Graph: "evaluate_return_policy(order.policy_version) + exchange options"
    Graph->>Ckpt: "interrupt(payload) persisted (durability='sync')"
    API-->>SPA: "status='needs_human_review' + Smart Exchange waiver cards"

    Note over Graph,DB: "Simulated Crash / Process Restart Safe Here"

    Reviewer->>API: "POST /api/ops/cases/{id}/decision (approve/override/reject + proposal_id)"
    API->>Graph: "Command(resume=human_decision) under graph_lock"
    Graph->>DB: "Lookup decisions by proposal_id BEFORE commit"
    alt "Not yet committed"
        Graph->>DB: "BEGIN IMMEDIATE: decisions + refund_ledger + exchange/credit"
    else "Crash occurred after DB commit, before Ckpt write"
        DB-->>Graph: "Return prior committed settlement (duplicate_noop)"
    end
    Graph->>Ckpt: "Persist terminal graph state"
    API-->>Reviewer: "Settled verdict + ledger ref"
```

---

## 2. `codebase-design` Deep-Module Glossary & Architectural Seams

> **Architecture Vocabulary:**
> - **Module:** Self-contained vertical unit owning data, invariants, and failure handling behind a narrow interface.
> - **Interface:** Exact public methods/schemas exposed to callers; callers cannot bypass invariants to touch raw SQL/Qdrant internals.
> - **Depth:** High ratio of hidden state/concurrency/security complexity absorbed relative to a small public API surface.
> - **Seam:** Explicit dependency boundary enabling Plan 1, Plan 2, and Plan 3 composition and deterministic offline test doubles.

| Module & File Path | Narrow Public Interface | Hidden Complexity Absorbed (Depth) | Architectural Seam & Adapter / Test Double |
|---|---|---|---|
| **PolicyCatalog** (`policy_catalog.py`) | `resolve_policy_version(created_at_iso)`, `policy_for(version)`, `rule_for_collection(version, collection, opened, is_defect)`, `product_policy_badge(product, version)` | Immutable `v1.0` vs `v2.0` rule tables, `2026-11-01T00:00:00Z` effective boundary, 13 Sightcart collections across 4 tiers, `1000 bps` open-box fee vs Smart Exchange waiver, structured fact IDs. | Shared identically by Plan 1 PDP/Commerce, Plan 2 RAG citations/fact pinning, and Plan 3 `evaluate_return_policy`. |
| **CommerceService** (`commerce.py`) | `stock()`, `cart(...)`, `checkout(...)`, `orders(...)`, `claim_guest_into_user(...)`, `simulate_fulfillment(...)`, `commit_return_decision(...)`, `record_return_receipt(...)` | Schema migrations, SQLite `< 3.51.3` rollback vs `>= 3.51.3` WAL adaptation, `BEGIN IMMEDIATE` serialization, expiry commit before `409`, `checkout_scope` + `cart_hash` idempotency, ledger/quarantine invariants. | Seam via `SIGHTCART_DB` path and injected `now_fn` clock seam in tests for boundary expiry/policy windows. |
| **IdentityService** (`auth.py`) | `resolve_principal(request)`, `signup(...)`, `login(...)`, `logout(...)`, `switch_demo_persona(...)`, `require_csrf(request, principal)` | `scrypt` hashing outside write lock, CSPRNG token digests in `auth_sessions`/`guest_sessions`, dual-profile CSRF (`strict` vs loopback `smoke_compat`), atomic guest merge handoff, RBAC (`customer` / `ops_reviewer`). | FastAPI `Depends` seam (`require_customer`, `require_ops_reviewer`) cleanly replaceable in unit fixtures. |
| **SecurityGate** (`ai/security_gate.py`) | `sanitize(text: str, *, mode: Literal["copilot","return_note"]) -> SanitizedInput` | Luhn cards, IBAN mod-97, emails, phones, documented street addresses, API keys/JWTs/DB URIs $\to$ placeholders; `450/64` overlapping-window + trailing-slice prompt injection scoring; fail-closed wrapper. | Single chokepoint fronting both Plan 2 (`CopilotService`) and Plan 3 (`ReturnsRuntime`), plus redaction before `Langfuse`. |
| **KnowledgeRAGService** (`ai/knowledge_index.py`, `ai/copilot.py`) | `ensure_indexed()`, `ask(principal, query, *, product_slug=None, order_id=None) -> CopilotAnswer` | Structure-aware Markdown chunking, dual-Qdrant (`knowledge-index`) pre-filtered `v1.0`/`v2.0` + comparison retrieval, lock-safe `StoreEngine` embeddings, `FlashRank` ONNX (`15->5`), XML escaping, `$0` LLM failover, citation & 0%-leakage verifier. | Abstract `LLMProvider` seam (`Groq`, `GeminiFlash`, `Ollama`, `DeterministicMock`); injected judge double in unit tests. |
| **VisualEvidenceService** (`visual.py`, `returns/evidence.py`) | `verify_sku_photo(photo, purchased_product_id) -> VisualTriageResult`, `save_evidence(...)`, `read_evidence(...)` | Pre-decode byte (`<= 8 MiB`) & pixel (`<= 16 MP`) caps, lazy `SigLIP 2` warm-up (`SIGHTCART_EAGER_VISION=0`), 30k adapter projection, calibrated SKU mismatch vs `exact_catalog_photo_warning`, EXIF-stripped private vault. | Injected `VisualTriageResult` / mock `Encoder` seam in CI so zero weights are needed when testing workflows. |
| **ReturnsRuntime** (`returns/runtime.py`, `returns/graph.py`) | `process_turn(...)`, `resume_human_decision(...)`, `reload_runtime()` | Dedicated `graph_lock` inside `asyncio.to_thread()`, `SqliteSaver` (`durability="sync"`), `(thread_id, client_message_id)` payload digest check, `interrupt()` HITL, ledger-first crash replay guard, `PairRankers.similar` Smart Exchange ranking. | Separate `returns-checkpoints.sqlite3` seam + subprocess chaos test harness (`Suite A`) and `tau2-bench` simulator (`Suite B`). |

---

## 3. Mandatory Architectural Decision Blocks

### 3.1 `ai-agentic-workflows` Decision Block (`ReturnsRuntime`)
- **Chosen Pattern**: **Deterministic Policy-Gated `StateGraph` with Native `interrupt()` HITL** (no open-ended ReAct tool loops on financial state).
- **State Schema (`ReturnsGraphState`)**:
  - `thread_id: str`, `case_id: str`, `proposal_id: str`, `proposal_revision: int`
  - `authenticated_customer_id: str`, `order_id: str`, `policy_version: Literal["v1.0", "v2.0"]`
  - `action: Literal["return", "exchange", "refund_compensation", "cancel"]`
  - `item_quantities: dict[str, int]`, `reason: str`, `opened: bool`, `exchange_product_id: int | None`
  - `evidence_id: str | None`, `visual_triage: dict | None`
  - `verdict: dict | None` (`PolicyVerdict`), `exchange_candidates: list[dict]`
  - `human_decision: dict | None`, `settlement: dict | None`, `clarification_turns: int`
- **Loop Bounds & Approval Gates**:
  - `max_clarification_turns = 3` (fails cleanly to customer support summary beyond 3 ambiguous turns).
  - Exactly **one** `interrupt(hitl_payload)` gate per `proposal_revision` whenever `evaluate_return_policy` emits `needs_human_review`.
  - Financial settlement executes ONLY in `commit_node`, preceded unconditionally by a `decisions` table lookup on `proposal_id` so post-commit crash replays return the stored ledger receipt without double execution.

### 3.2 `llm-rag-retrieval-internals` Decision Block (`KnowledgeRAGService`)
- **Structure-Aware Chunker**: Split Markdown policy & SKU documents on heading boundaries (`#`, `##`, `###`). Never break Markdown pipe-tables (`| ... |`), fenced code blocks (` ``` `), or `[!IMPORTANT]` callouts across chunks. Cap narrative blocks at `900` chars with `120`-char paragraph overlap; permit atomic tables up to `1800` chars.
- **Dual-Qdrant Storage & Embedding Lock Hygiene**:
  - Catalog search remains untouched in `artifacts/text-index`.
  - Copilot RAG indexes into `artifacts/knowledge-index` (`vector: dense 384-d cosine`, `sparse: bm25 IDF`), adding Qdrant payload indexes on `doc_kind`, `policy_version`, `collection`, and `product_id`.
  - To respect Qdrant's per-directory local file lock and avoid doubling RAM (`~260 MB`), `StoreEngine` exposes `embed_texts(texts)` and `embed_query(query)` acquiring `StoreEngine.lock` *only* for FastEmbed forward passes and releasing immediately before `KnowledgeIndex.client.query_points()` and `FlashRank`.
- **Two-Stage Retrieval Pipeline**:
  1. Stage 1 (Filtered Hybrid `RRF(k=60)`): Pre-filtered Qdrant `Prefetch(dense, limit=15)` + `Prefetch(bm25, limit=15)`. For `compare_versions` intent, execute two separate filtered branches (`policy_version="v1.0"` limit 10 + `policy_version="v2.0"` limit 10 + `diff` limit 5) to guarantee dual-version coverage before fusion.
  2. Stage 2 (`FlashRank` ONNX Reranking): Score union of top-15 passages via lightweight pointwise ONNX model (`ms-marco-MiniLM-L-12-v2` / `rank-T5` quantized ONNX), retain top-5 chunks.
- **No Semantic Cache Policy**: Query-level semantic caching is explicitly prohibited so a cached `v2.0` answer or another customer's order response can never leak across authenticated contexts.

### 3.3 `prompt-rag-query-design` Decision Block (`CopilotService`)
- **Deterministic Intent & Version Router**: Classify user request into `order_policy` (server resolves `order.policy_version`), `policy_comparison` (dual-version filter), `sku_care_compat` (`product_id` + active `v2.0`), or `general_policy` (active `v2.0`). Never allow query text or client JSON fields to override `order.policy_version`.
- **XML-Escaped Grounding & Fact Pinning**: Escape `&`, `<`, `>` inside chunk text (`xml_escape`) before rendering `<doc id="d1" version="v1.0" kind="policy" source="v1.0.md#electronics">...</doc>`. Inject a non-overridable `<authoritative_facts>` block serialized directly from `PolicyCatalog` for the active order/department.
- **Calibrated Abstention & Post-Generation Verifier**:
  - Abstain deterministically when `max(flashrank_scores) < 0.22` (configurable constant calibrated on ablation dev set), or when `policy_comparison` retrieves `0` chunks for either `v1.0` or `v2.0`.
  - Post-verifier strips/rejects any citation `(doc_id, version)` not in the retrieved allowlist and checks policy-version isolation (`cross_version_leakage == 0.0`).

---

## 4. Concurrency, Lock Hierarchy & Windows Memory Envelope

### 4.1 Strict Lock Ordering Rules
1. **Never nest `commerce_write_lock` outward**: Never invoke `StoreEngine`, `KnowledgeRAGService`, `VisualIndex`, `LLMRouter`, or `ReturnsRuntime` while holding `commerce_write_lock` / `BEGIN IMMEDIATE`.
2. **`StoreEngine.lock` stays leaf-only**: Acquire only for catalog Qdrant search/pair ranking or `embed_query`/`embed_texts`; release before `KnowledgeIndex` Qdrant or `FlashRank`.
3. **`graph_lock` wraps worker thread calls**: `ReturnsRuntime` acquires `graph_lock` *inside* `asyncio.to_thread()`, freeing the FastAPI event loop and allowing non-blocking cancellation checks before execution. Within the commit node, `graph_lock` briefly calls `CommerceService.commit_return_decision()` (`commerce_write_lock` is strictly inner leaf, fast `< 5 ms` SQLite commit, zero reverse dependency).
4. **`visual_lock` & Bounded Upload Admission**: Enforce HTTP `Content-Length` / streaming `<= 8 MiB` read *before* `decode_photo()` (`<= 16 MP`) and serialize visual inference behind `visual_lock` (`SIGHTCART_EAGER_VISION=0` defers ~480 MB PyTorch weights until first photo request).

### 4.2 Resident Memory Budget (`< 2.5 GB` Constrained Profile)

| Component | Profile Mode | Est. Peak RSS | Notes |
|---|---|---|---|
| FastAPI + Python 3.11.9 + LightGBM + NumPy | Always Loaded | ~140 MB | Base ASGI process |
| `IBM Granite` 384-d + `Qdrant/bm25` ONNX (`threads=2`) | Shared Across Catalog & RAG | ~260 MB | Reused; zero duplicate model weights |
| Local Qdrant (`text-index` + `knowledge-index`) | Always Loaded (1 Worker) | ~85 MB | Separate directories; separate clients |
| `FlashRank` Pointwise ONNX (`cpu`) | Lazy-Loaded on First `/api/ai/ask` | ~60 MB | CPU ONNX Runtime shared with FastEmbed |
| `SigLIP 2 Base` (`torch`, lazy under `EAGER_VISION=0`) | Lazy-Loaded on First Photo Request | ~490 MB | Skipped completely in headless/text CI |
| Bounded Photo Decode Buffer (1 in-flight `16 MP` max) | Transient per Photo Job | ~64 MB | Guarded pre-decode & single-job lock |
| Opt-in Local Ollama (`qwen3:4b-q4_K_M`, `keep_alive=0`) | Opt-In Only (`NUM_PARALLEL=1`) | Releases to `~0` | Falls back to `DeterministicMock` if disabled |
| **Total Non-Ollama Peak RSS (With SigLIP Loaded)** | — | **~1.10 GB** | Comfortably below `2.5 GB` target |

---

## 5. Complete Database Schema (`store.sqlite3`) & HTTP API Catalog

### 5.1 Normalized DDL for `artifacts/store.sqlite3`

```sql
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

CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    checkout_scope TEXT NOT NULL,
    request_id TEXT NOT NULL,
    cart_hash TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('pending', 'paid', 'shipped', 'delivered', 'cancelled', 'expired', 'refunded')),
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
);

CREATE INDEX IF NOT EXISTS idx_orders_pending_expires ON orders(status, expires);
CREATE INDEX IF NOT EXISTS idx_orders_owner_created ON orders(owner, created_at_iso);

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
    receipt_disposition TEXT CHECK(receipt_disposition IN ('pending', 'sellable', 'defective', 'damaged_in_transit')),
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

-- Deliberately omits FK on order_id so unknown-order auto_reject decisions are still audited.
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
    settlement_kind TEXT NOT NULL CHECK(settlement_kind IN ('pre_shipment_refund', 'post_delivery_refund', 'courtesy_credit', 'exchange')),
    amount_cents INTEGER NOT NULL CHECK(amount_cents >= 0),
    fee_cents INTEGER NOT NULL DEFAULT 0 CHECK(fee_cents >= 0),
    created_at TEXT NOT NULL
);
```

### 5.2 Complete HTTP API Catalog

| Group | Method & Path | Role / Auth | CSRF Policy | Owner Plan |
|---|---|---|---|---|
| **Auth** | `GET /api/auth/me` | Guest or Authenticated | N/A | Plan 1 |
| **Auth** | `POST /api/auth/signup`, `/login`, `/logout`, `/demo-switch` | Public (`logout`: Auth; `demo-switch`: Demo Mode) | Strict CSRF | Plan 1 |
| **Profile** | `GET /api/profile`, `PATCH /api/profile`, `POST/PATCH/DELETE /api/profile/addresses*`, `POST/PATCH /api/profile/payment-methods*` | `customer` or `ops_reviewer` | Strict CSRF on writes | Plan 1 |
| **Store** | `GET /api/store/catalog`, `/home-context`, `/products/{slug}` | Public | N/A (Live stock applied pre-ranking) | Plan 1 |
| **Visual** | `POST /api/store/visual-search` | Public | Stateless exemption | Existing + Plan 3 admission guard |
| **Cart / Order** | `GET /api/cart`, `POST /api/cart/items`, `POST /api/checkout`, `GET /api/orders*` | Guest or Authenticated | Strict (`smoke_compat` allows loopback guest) | Existing + Plan 1 |
| **Fulfill / Refund** | `POST /api/orders/{id}/pay`, `/cancel`, `/refund`, `/simulate-fulfillment` | Owner (`simulate-fulfillment`: Demo Mode) | Strict (`smoke_compat` on legacy actions) | Plan 1 |
| **Copilot AI** | `POST /api/ai/ask`, `GET /api/ai/policies` | Public / Owner when `order_id` supplied | Strict CSRF on POST | Plan 2 |
| **Returns** | `POST /api/returns/turn`, `POST /api/returns/cases/{id}/evidence`, `GET /api/returns/cases*`, `GET /api/returns/cases/{id}/evidence/{eid}` | Owner (`ops_reviewer` may read evidence on active queue) | Strict CSRF on POST | Plan 3 |
| **Ops** | `GET /api/ops/queue`, `POST /api/ops/cases/{id}/decision`, `POST /api/ops/cases/{id}/receive`, `GET /api/ops/ledger`, `GET /api/ops/damaged-stock`, `POST /api/ops/runtime/reload` | `ops_reviewer` (`403` for `customer`) | Strict CSRF on POST | Plan 3 |

---

## 6. Incremental Frontend ES Module & CSS Architecture

1. **No Node Bundler**: Keep `web/index.html` using native browser `<link rel="stylesheet" href="/style.css">`, `<link rel="stylesheet" href="/assets/css/platform.css">`, and `<script type="module" src="/app.js"></script>`. Using root-relative `/...` URLs fixes asset loading on `/store/p/{slug}` and `/ops`.
2. **Preserve Existing Working Storefront Views**: Existing catalog, photo search dialog, quick view, and cart logic stay intact inside `web/app.js` during initial extraction so animations and GSAP/CSS reveals suffer zero regression.
3. **Extracted Core Primitives (`Plan 1`)**:
   - `web/js/api.js`: Centralized `apiFetch()` automatically injecting `X-Sightcart-CSRF`, decoding normalized errors (`409 guest_claimed_refresh`, `401`), and binding per-view `AbortSignal`.
   - `web/js/session.js`: Holds reactive principal state (`guest` vs `customer` vs `ops_reviewer`), dispatches persona-change aborts, and syncs header badge & account pill.
   - `web/js/dialog.js`: Native `<dialog>` helpers using `showModal()` (`closedby="any"` fallback for Escape/backdrop click), focus restoration to opener, zero manual `role="dialog"`/`aria-modal`, no `body` `overflow: hidden` locks.
4. **Feature View & Drawer Modules (Lazy-Imported by `web/app.js` router)**:
   - Each module implements `mount(root, ctx) -> () => void` cleanup removing event listeners and aborting pending fetches.
   - **Plan 1**: `web/js/auth-drawer.js`, `web/js/profile-view.js`, `web/js/product-enhancements.js`, `web/css/platform.css`.
   - **Plan 2**: `web/js/copilot-drawer.js`, `web/css/copilot.css`.
   - **Plan 3**: `web/js/returns-drawer.js`, `web/js/ops-view.js`, `web/css/returns-ops.css`.
5. **Security & Rendering Rule**: All LLM responses, RAG citations, sanitized snippets, addresses, card tokens, and `/ops` decision notes render via `document.createElement` + `textContent`, never raw `innerHTML`.

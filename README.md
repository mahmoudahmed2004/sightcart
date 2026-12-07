# Sightcart

**Unified Agentic AI Commerce Platform** — visual & hybrid product discovery over a 250-SKU local catalog across 13 departments, server-backed auth & versioned transactional commerce (`v1.0` / `v2.0`), `SecurityGate`-protected Hybrid RAG Copilot, and crash-safe LangGraph HITL returns with `SigLIP 2` defect/spoof evidence triage, `PairRankers.similar` Smart Exchanges, and a Merchant `?view=ops` Console.

![Sightcart Desktop Storefront](docs/preview-home.webp)

---

## Unified 3-Pillar Architecture

| Pillar | Capabilities & Components | Key Modules |
|---|---|---|
| **1. Visual Storefront, Auth & Commerce v2** | Frozen **SigLIP 2 Base** + 30k ABO metric adapter (`visual.py`), hybrid `BM25` + `IBM Granite` Qdrant catalog search + **LightGBM LambdaRank**, dual **LightGBM Pair Rankers** (`v2-similar.txt`, `v2-complements.txt`), `scrypt` auth & dual-profile CSRF, atomic guest-to-user cart & order merge, immutable `v1.0` / `v2.0` policy contract across 13 collections, normalized `order_items`, Profile Hub (`?view=profile`), and local-gallery Rich PDP (`?view=product&slug=...`). | [`server.py`](server.py) · [`auth.py`](auth.py) · [`commerce.py`](commerce.py) · [`policy_catalog.py`](policy_catalog.py) · [`visual.py`](visual.py) |
| **2. `SecurityGate` & Versioned Hybrid RAG Copilot** | Deterministic PII/secret redaction (Luhn cards, IBAN mod-97, emails, phones, street addresses, API tokens/URIs) + `450/64` overlapping-window prompt injection scanner (`ai/security_gate.py`), structure-aware Markdown chunking (`ai/chunker.py`), dual-Qdrant (`artifacts/knowledge-index`) hybrid retrieval + `FlashRank` ONNX reranking locked to `order.policy_version`, `$0` LLM failover (`Groq -> Gemini Flash -> opt-in Ollama -> DeterministicMock`), citation & `0%`-leakage post-verifier, and interactive Copilot drawer (`web/js/copilot-drawer.js`). | [`ai/security_gate.py`](ai/security_gate.py) · [`ai/knowledge_index.py`](ai/knowledge_index.py) · [`ai/copilot.py`](ai/copilot.py) · [`ai/routes.py`](ai/routes.py) |
| **3. Crash-Safe HITL Returns, `SigLIP 2` Triage & `/ops` Console** | `LangGraph` `StateGraph` (`durability="sync"`, `version="v2"`, `interrupt()`) persisted in `artifacts/returns-checkpoints.sqlite3` under `graph_lock`, `(thread_id, client_message_id)` turn receipts, ledger-first `decisions` lookup (`duplicate_noop` on post-commit crash replay), calibrated `SigLIP 2` SKU/catalog-spoof verification + EXIF-stripped private vault (`artifacts/evidence-vault/`), `PairRankers.similar` Smart Exchanges waiving `v2.0`'s 10% open-box electronics fee, atomic `refund_ledger` / `store_credit_ledger` / `damaged_stock` quarantine, Guided Return Drawer (`web/js/returns-drawer.js`), and Merchant Console (`?view=ops`, `web/js/ops-view.js`). | [`returns/policy_engine.py`](returns/policy_engine.py) · [`returns/evidence.py`](returns/evidence.py) · [`returns/exchange.py`](returns/exchange.py) · [`returns/graph.py`](returns/graph.py) · [`returns/runtime.py`](returns/runtime.py) · [`returns/routes.py`](returns/routes.py) |

### SQLite Separation & Memory Envelope

- `artifacts/store.sqlite3`: Owns all auth, cart, order, return case, evidence metadata, turn receipt, decision, ledger, and `damaged_stock` quarantine state (`commerce_write_lock`). Automatically selects rollback journal (`DELETE`) on SQLite `< 3.51.3` (such as Windows Python 3.11.9's bundled SQLite `3.45.1`) and `WAL` on SQLite `>= 3.51.3` unless `SIGHTCART_FORCE_WAL=1`.
- `artifacts/returns-checkpoints.sqlite3`: Dedicated `LangGraph` `SqliteSaver` database serialized behind `graph_lock` inside `asyncio.to_thread()`. Commerce `BEGIN IMMEDIATE` locks never wait on graph, vision, or LLM calls.
- Set `SIGHTCART_EAGER_VISION=0` to defer loading the `SigLIP 2` PyTorch encoder until the first photo search or defect upload, keeping baseline RSS well below `2.5 GB`.

---

## Sandbox Demo Personas

Start the server with `SIGHTCART_DEMO_MODE=1` to enable persona switching (`POST /api/auth/demo-switch`) and sandbox fulfillment progression (`ship` -> `deliver`). All demo accounts share the sandbox password `SightcartDemo!2026`:

| Persona | Email | Role | Seeded Sandbox Scenario |
|---|---|---|---|
| **Ava Lin** | `ava@sightcart.demo` | `customer` | Delivered `v1.0` audio order (`0%` fee, `30d` window, `$200` auto-cap), delivered `v2.0` high-value (`>$150`) order, saved addresses, Visa token, and `\$15.00` store credit. |
| **Liam Vance** | `liam@sightcart.demo` | `customer` | `prior_returns_90d = 3` (triggers `high_return_frequency` HITL escalation) + delivered `v2.0` workspace order. |
| **Morgan Reyes** | `ops@sightcart.demo` | `ops_reviewer` | Merchant Operations Reviewer with access to `?view=ops`, `/api/ops/*`, side-by-side evidence comparator, quarantine receive controls, and `Reload Runtime`. |

---

## Benchmarks & Measured Results

### 1. Visual Retrieval (30k ABO Colab Evaluation)

Evaluated on **1,301 held-out multi-view queries** against a **299-SKU gallery** ([full metrics](docs/retrieval-30k-metrics.json)):

| Metric | Frozen SigLIP 2 Base | + Trained Metric Adapter | Gain |
|---|---:|---:|---:|
| **Recall@1** | 71.18% | **74.40%** | +3.22% |
| **Recall@5** | 84.63% | **87.78%** | +3.15% |
| **MRR** | 0.7767 | **0.8036** | +0.0269 |

### 2. 5-Stage Offline RAG Ablation (40 Curated Queries)

Measured via `scripts/eval_rag_ablation.py` ([report](docs/rag-ablation-report.json)):

| Stage | MRR | Cross-Version Leakage | Citation Validity | Abstention Accuracy | Security Block Rate |
|---|---:|---:|---:|---:|---:|
| `bm25_only` | 0.7363 | 1.0000 | 0.6481 | 0.0000 | 0.0000 |
| `dense_only` | 0.6324 | 1.0000 | 0.6466 | 0.0000 | 0.0000 |
| `hybrid_rrf` | 0.7230 | 1.0000 | 0.6239 | 0.0000 | 0.0000 |
| `hybrid_flashrank` | 0.7510 | 1.0000 | 0.6818 | 0.0000 | 0.0000 |
| **`full_versioned_verified`** | **0.9706** | **0.0000** | **1.0000** | **0.8333** | **1.0000** |

### 3. Returns Reliability: Suite A (Chaos & Hard-Kill) & Suite B (`tau2-bench` `pass^k`)

- **Suite A (`scripts/eval_returns_suite_a.py`, 30 scenarios)** ([report](docs/returns-chaos-report.json)): **`30/30` passed (`100%`)**, including real subprocess `TerminateProcess` / `SIGKILL` crashes mid-interrupt and post-commit/pre-checkpoint (`duplicate_noop` replay with `0` duplicate ledger writes), concurrent approval/rejection `409` races, replacement stock-out blocks, catalog photo spoof detection, `v1.0`/`v2.0` boundaries, and prompt injection blocks.
- **Suite B (`scripts/eval_returns_tau2.py`, 16 multi-turn tasks × 4 trials)** ([report](docs/returns-tau2-report.json)): **`pass^1 = 1.0000`**, **`pass^2 = 1.0000`**, **`pass^3 = 1.0000`**, **`pass^4 = 1.0000`**.

---

## Interface Showcase

| Photo Search Popup (Over Home) | Live Visual Matches (`?view=visual`) |
|---|---|
| ![Photo Search Popup](docs/preview-photo-popup.webp) | ![Visual Search Results](docs/preview-visual-results.webp) |

| Enlarged Catalog Grid + View & Sort Controls | Live Visual Retrieval Pipeline Showcase |
|---|---|
| ![Catalog View](docs/preview-catalog.webp) | ![Visual Retrieval Showcase](docs/preview-visual-band.webp) |

<details>
<summary><strong>Mobile Views (390px)</strong></summary>

| Mobile Home | Mobile Photo Search |
|---|---|
| ![Mobile Home](docs/preview-mobile-home.webp) | ![Mobile Visual Search](docs/preview-mobile-visual.webp) |

</details>

---

## Quick Start (Local)

Requires **Python 3.11 or 3.12**. Downloaded weights, Qdrant indexes, SQLite databases, evidence vault files, and catalog images live under `artifacts/` (excluded from Git via `.gitignore`):

```powershell
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
.venv\Scripts\python.exe -m vendor.framefind.weights siglip2 --root artifacts
.venv\Scripts\python.exe -m scripts.prepare_preview
$env:SIGHTCART_DEMO_MODE = "1"
$env:SIGHTCART_EAGER_VISION = "0"
.venv\Scripts\python.exe -m uvicorn server:app --host 127.0.0.1 --port 8791
```

Open **[http://127.0.0.1:8791](http://127.0.0.1:8791)** (storefront), **[http://127.0.0.1:8791/?view=profile](http://127.0.0.1:8791/?view=profile)** (Profile Hub), **[http://127.0.0.1:8791/ops](http://127.0.0.1:8791/ops)** (Merchant Operations Console), or **[http://127.0.0.1:8791/docs](http://127.0.0.1:8791/docs)** (OpenAPI docs).

---

## Test, Lint & Benchmark Commands

```powershell
# Full offline unit, API, crash-replay, and SPA test suite
$env:SIGHTCART_EAGER_VISION = "0"
.venv\Scripts\python.exe -m pytest -p no:cacheprovider -v

# Ruff lint across all platform modules, evals, and tests
.venv\Scripts\ruff.exe check policy_catalog.py auth.py commerce.py demo_seed.py visual.py server.py ai returns scripts tests

# Native ES module syntax validation across all frontend JS files
Get-ChildItem web\app.js, web\js\*.js | ForEach-Object { Get-Content $_.FullName -Raw | node.exe --input-type=module --check }

# Offline 5-stage RAG ablation gate
.venv\Scripts\python.exe scripts\eval_rag_ablation.py

# Plan 3 Suite A (30 chaos / hard-kill / race scenarios) & Suite B (16 x 4 tau2-bench pass^k)
.venv\Scripts\python.exe scripts\eval_returns_suite_a.py
.venv\Scripts\python.exe scripts\eval_returns_tau2.py

# End-to-end HTTP + visual search + concurrency smoke test (against running loopback server)
.venv\Scripts\python.exe -m scripts.smoke --base http://127.0.0.1:8791 --photo
```

---

## Project Structure

```text
sightcart/
├── server.py                  # FastAPI storefront, visual-search RRF & router composition
├── auth.py                    # scrypt accounts, opaque sessions, dual-profile CSRF & RBAC
├── commerce.py                # SQLite v2 orders, guest merge, ledger, quarantine & receipts
├── policy_catalog.py          # Immutable v1.0 / v2.0 13-collection return & fee contract
├── visual.py                  # SigLIP 2 encoder, 30k metric adapter & SKU spoof/match triage
├── demo_seed.py               # Offline seeder for Ava, Liam, and Ops demo accounts
├── ai/                        # SecurityGate, Markdown chunker, Dual-Qdrant RAG, Copilot & /api/ai/*
├── returns/                   # Strict schemas, policy_engine, EvidenceVault, Smart Exchange, LangGraph & /api/returns/* + /api/ops/*
├── web/                       # Vanilla HTML/CSS/ES-Module SPA (Catalog, Profile, PDP, Copilot, Returns, Ops)
├── models/                    # Trained LightGBM rankers, pair rankers & 30k visual adapter (.npz)
├── vendor/                    # Pinned SigLIP 2 framefind encoder & Qdrant/LightGBM product_reranker
├── scripts/                   # Prep, smoke, RAG ablation, Suite A chaos, Suite B tau2 & CI eval gates
├── tests/                     # Unit, API, crash-replay, security & SPA tests (Plan 1 + 2 + 3)
└── docs/                      # Architecture specs, brand identity, benchmark JSON reports & previews
```

---

## Attribution & Docs

- [Platform requirements](docs/platform-requirements.md) · [System architecture](docs/platform-architecture.md) · [Training & metrics](docs/training.md) · [Brand identity](docs/identity.md) · [Photo credits](docs/photo-credits.md)
- Catalog uses 101 items from [Amazon Berkeley Objects](https://registry.opendata.aws/amazon-berkeley-objects/) (CC BY 4.0) and 149 development fixtures from Assembly's DummyJSON catalog. Prices, stock, and payments are simulated for sandbox testing.

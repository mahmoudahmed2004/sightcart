# Sightcart Plan 3 — Stateful Crash-Safe HITL Returns, `SigLIP 2` Visual Evidence, Smart Exchange & `/ops` Console Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Sightcart's crash-safe, version-aware LangGraph HITL returns workflow (`SqliteSaver`, `durability="sync"`, `interrupt()`), calibrated `SigLIP 2` SKU defect/spoof visual verification with authenticated evidence vault, `PairRankers.similar` Smart Exchanges waiving `v2.0`'s 10% open-box fee, atomic refund & `damaged_stock` quarantine settlement, Merchant `?view=ops` Console, and Suite A (30 Chaos/Hard-Kill cases) + Suite B (16-task `tau2-bench` `pass^1..pass^4`).

**Architecture:** Business records (`return_cases`, `return_evidence`, `turn_receipts`, `decisions`, `refund_ledger`, `damaged_stock`, `store_credit_ledger`) remain in `artifacts/store.sqlite3` under `CommerceService`, while `StatefulPolicyGraph` persists checkpoints exclusively in `artifacts/returns-checkpoints.sqlite3` serialized under `graph_lock` inside `asyncio.to_thread()`. On replay after a hard crash between SQLite ledger commit and checkpoint write, `commit_node` inspects `decisions` by `proposal_id` first and returns `duplicate_noop`.

**Tech Stack:** Python `>=3.11,<3.13`, `langgraph>=1.2,<2`, `langgraph-checkpoint-sqlite` (pinned cleanly alongside `langgraph-checkpoint`), `SigLIP 2` (`visual.py` + 30k metric adapter), `PairRankers.similar` (`models/v2-similar.txt`), FastAPI, native ES Modules, `pytest`.

**Spec:** [platform-requirements.md](file:///d:/.AI/sightcart/docs/platform-requirements.md) (`FR-3.1`–`FR-3.6`) & [platform-architecture.md](file:///d:/.AI/sightcart/docs/platform-architecture.md)

## Global Constraints

- Do NOT modify `d:\.AI\stateful-hitl-returns-agent`; adapt its proven contracts cleanly into `d:\.AI\sightcart` consuming `policy_catalog.py`, `commerce.py`, `auth.py`, `visual.py`, `ai/security_gate.py`, and `StoreEngine`.
- Keep `artifacts/returns-checkpoints.sqlite3` strictly separate from `artifacts/store.sqlite3`; commerce locks MUST NEVER wait on graph locks or vision/LLM calls.
- Reject `bool` (`True`/`False`) in all Pydantic integer cent/quantity fields via `@field_validator(..., mode="before")`.
- Visual uploads MUST enforce `<= 8 MiB` byte limit *before* multipart/PIL spooling and `<= 16 MP` before decode; store re-encoded clean WebP inside `artifacts/evidence-vault/` (never static-mounted), served only behind customer-owner or `ops_reviewer` authorization.
- All Suite A and Suite B evaluations MUST run 100% offline with zero network dependency.

## Review Focus

1. **Crash Between Ledger Commit & Checkpoint Save**: Subprocess hard-kill (`SIGKILL` / `TerminateProcess`) occurs right after `Commerce.commit_return_decision` commits `decisions` + `refund_ledger` in `store.sqlite3`, *before* `SqliteSaver` persists checkpoint — resuming `/api/ops/cases/{id}/decision` returns `duplicate_noop` with exactly `1` ledger row and `1` inventory/credit delta (pinned in `Task 4`, `test_post_commit_hard_kill_replay_is_duplicate_noop`).
2. **Replacement Stock Exhausted Before HITL Approval**: Customer chooses an in-stock exchange SKU, case waits in HITL, another buyer buys out remaining stock, then reviewer clicks Approve — `commit_return_decision` atomically rejects (`409 replacement_out_of_stock`) without deducting negative inventory or crediting refund (pinned in `Task 3`, `test_concurrent_stock_exhaustion_blocks_stale_exchange_approval`).
3. **Catalog Image Spoof Uploaded as Defect Proof**: Customer downloads Sightcart's own `/catalog-images/{id}.webp` and uploads it as "defect evidence" — `VisualIndex.verify_sku_photo` detects `exact_catalog_photo_id` and emits `exact_catalog_photo_warning` + forces HITL review (pinned in `Task 2`, `test_catalog_photo_spoof_triggers_exact_catalog_warning`).
4. **Conflicting Decision Race on Same `proposal_id`**: Two concurrent reviewers issue `approve` and `reject` on the same `proposal_id` — second conflicting call receives `409 Conflict` (`proposal_fingerprint` includes `human_decision`), while duplicate identical `approve` returns `duplicate_noop` (pinned in `Task 3`, `test_conflicting_human_decision_raises_409`).
5. **Pydantic `bool` coercion & Unauthorized `/ops` Access**: Sending `{"quantity": true}` or `customer`-role call to `/api/ops/queue` or `/api/returns/cases/{other_id}/evidence/{eid}` fails with `422` (`bool` rejected) and `403`/`404` respectively (pinned in `Task 1` & `Task 5`).

---

## File Structure

| File | Responsibility |
|---|---|
| `returns/__init__.py` *(create)* | Package exports. |
| `returns/schemas.py` *(create)* | Strict Pydantic v2 schemas (`bool` rejected on ints), `ReturnProposal`, `PolicyVerdict`, `VisualTriageResult`, `ExchangeOption`, `HumanReviewDecision`. |
| `returns/policy_engine.py` *(create)* | Version-aware pure `evaluate_return_policy` consuming `policy_catalog.py`, `compute_proposal_id`, `compute_proposal_fingerprint`. |
| `visual.py` *(modify)* | Add calibrated `VisualIndex.verify_sku_photo`, lazy-load flag (`SIGHTCART_EAGER_VISION=0`), and single-job inference lock. |
| `returns/evidence.py` *(create)* | Streaming pre-multipart/pre-decode size guard (`<= 8 MiB`), EXIF-stripped WebP storage under `artifacts/evidence-vault/`, and authenticated file reader. |
| `returns/exchange.py` *(create)* | `PairRankers.similar` Smart Exchange recommender filtering live `stock > 0`, compatibility, price bounds, and computing `v2.0` open-box fee savings. |
| `commerce.py` *(modify)* | Add `record_return_receipt`, `commit_return_decision`, `receive_returned_item` (`sellable` vs `damaged_stock` quarantine), and ops ledger queries. |
| `returns/graph.py` & `returns/runtime.py` *(create)* | `LangGraph` `StateGraph` + `SqliteSaver` (`artifacts/returns-checkpoints.sqlite3`), `graph_lock` worker thread serialization, crash-replay lookup, safe `reload_runtime()`. |
| `returns/routes.py` & `server.py` *(create/modify)* | Authenticated `/api/returns/*` & `ops_reviewer`-guarded `/api/ops/*` endpoints + `/ops` redirect. |
| `web/js/returns-drawer.js`, `web/js/ops-view.js`, `web/css/returns-ops.css` *(create)* | Customer guided return/photo/exchange `<dialog>` drawer and Merchant `?view=ops` reviewer & quarantine workspace. |
| `scripts/eval_returns_suite_a.py`, `eval_returns_tau2.py`, `docs/returns-chaos-report.json`, `docs/returns-tau2-report.json` *(create)* | Suite A 30-case crash/race/spoof suite & Suite B 16-task `tau2-bench` `pass^1..pass^4` suite + CI wiring. |

---

### Task 1: Strict Schemas & Version-Aware `evaluate_return_policy`

**Files:**
- Create: `d:\.AI\sightcart\returns\__init__.py`
- Create: `d:\.AI\sightcart\returns\schemas.py`
- Create: `d:\.AI\sightcart\returns\policy_engine.py`
- Test: `d:\.AI\sightcart\tests\test_returns_policy_engine.py`

**Interfaces:**
- Consumes: `policy_catalog.rule_for_item`, `policy_catalog.policy_spec`
- Produces:
  - `evaluate_return_policy(proposal, order, customer, reference_time, *, authenticated_customer_id, remaining_order_cents=None) -> PolicyVerdict`
  - `compute_proposal_id(thread_id, client_message_id, proposal_revision=1) -> str`
  - `compute_proposal_fingerprint(..., human_decision=None) -> str`

- [ ] **Step 1: Write failing boundary tests in `tests/test_returns_policy_engine.py`** covering: `v1.0` vs `v2.0` audio/electronics (`30d, 0 fee` vs `15d, 1000 bps fee waived on exchange`, `$200` vs `$150` HITL caps), `pantry` & opened `beauty` denials, `prior_returns_90d >= 3`, `inactive_payment_method`, missing defect photo, naive datetime rejection, and Pydantic `bool` rejection (`422`/`ValidationError`).
- [ ] **Step 2: Run test to verify failure** -> FAIL.
- [ ] **Step 3: Implement `returns/schemas.py` and `returns/policy_engine.py`**.
- [ ] **Step 4: Run test to verify pass** -> PASS.
- [ ] **Step 5: Commit**
  `git add returns/ tests/test_returns_policy_engine.py && git commit -m "feat(returns): add strict schemas and v1.0/v2.0 13-collection policy engine"`

---

### Task 2: Calibrated `SigLIP 2` Visual Evidence Triage & Protected Vault

**Files:**
- Modify: `d:\.AI\sightcart\visual.py` *(add `verify_sku_photo`, lazy encoder under `SIGHTCART_EAGER_VISION=0`, adapter version reporting)*
- Create: `d:\.AI\sightcart\returns\evidence.py`
- Test: `d:\.AI\sightcart\tests\test_visual_evidence_triage.py`

**Interfaces:**
- Consumes: `VisualIndex`, `decode_photo`, `photo_key`
- Produces:
  - `VisualIndex.verify_sku_photo(photo: Image.Image, purchased_product_id: int) -> VisualTriageResult`
  - `EvidenceVault.save_validated_upload(request_stream, ..., purchased_product_id, visual_index) -> EvidenceRecord`
  - `EvidenceVault.resolve_authorized_file(evidence_id, caller_user_id, caller_role) -> Path`

- [ ] **Step 1: Write failing tests in `tests/test_visual_evidence_triage.py`** including `test_catalog_photo_spoof_triggers_exact_catalog_warning`, `test_mismatched_sku_below_threshold_flags_visual_sku_mismatch`, `test_oversized_upload_rejected_before_decode`, and `test_unavailable_weights_returns_null_scores_without_crash`.
- [ ] **Step 2: Run test to verify failure** -> FAIL.
- [ ] **Step 3: Implement `VisualIndex.verify_sku_photo` and `returns/evidence.py`** (bounded upload reader + EXIF-stripped WebP saved under `artifacts/evidence-vault/`).
- [ ] **Step 4: Run test to verify pass** -> PASS.
- [ ] **Step 5: Commit**
  `git add visual.py returns/evidence.py tests/test_visual_evidence_triage.py && git commit -m "feat(vision): add calibrated SigLIP 2 evidence triage and protected vault"`

---

### Task 3: Smart Exchange Recommender (`PairRankers.similar`) & Atomic Settlement / Quarantine

**Files:**
- Create: `d:\.AI\sightcart\returns\exchange.py`
- Modify: `d:\.AI\sightcart\commerce.py` *(add `record_return_receipt`, `commit_return_decision`, `receive_returned_item`, `list_ops_queue`, `list_ledger`, `list_damaged_stock`)*
- Test: `d:\.AI\sightcart\tests\test_returns_settlement_and_exchange.py`

**Interfaces:**
- Consumes: `StoreEngine`, `PairRankers.similar`, `Commerce.transaction`, `PolicyVerdict`
- Produces:
  - `recommend_smart_exchanges(store: StoreEngine, live_stock: dict[int, int], anchor_product: Product, *, policy_version: str, opened: bool, is_defect: bool, limit: int = 3) -> list[ExchangeOption]`
  - `Commerce.commit_return_decision(proposal: ..., verdict: ..., human_decision: ...) -> SettlementResult`
  - `Commerce.receive_returned_item(case_id: str, disposition: Literal["sellable", "defective", "damaged_in_transit"], reviewer_id: str) -> dict`

- [ ] **Step 1: Write failing tests in `tests/test_returns_settlement_and_exchange.py`** including `test_smart_exchange_filters_live_stock_and_highlights_v2_fee_waiver`, `test_concurrent_stock_exhaustion_blocks_stale_exchange_approval`, `test_conflicting_human_decision_raises_409`, and `test_receive_routes_sellable_vs_damaged_stock_once`.
- [ ] **Step 2: Run test to verify failure** -> FAIL.
- [ ] **Step 3: Implement `returns/exchange.py` and atomic settlement/quarantine commands in `commerce.py`** (`decisions` without FK on `order_id`, `refund_ledger` with FK + `UNIQUE(proposal_id)`, `store_credit_ledger`, `damaged_stock`).
- [ ] **Step 4: Run test to verify pass** -> PASS.
- [ ] **Step 5: Commit**
  `git add returns/exchange.py commerce.py tests/test_returns_settlement_and_exchange.py && git commit -m "feat(returns): add PairRankers Smart Exchange and atomic settlement/quarantine"`

---

### Task 4: `StatefulPolicyGraph` `SqliteSaver` Runtime & Crash-Replay Safety

**Files:**
- Create: `d:\.AI\sightcart\returns\graph.py`
- Create: `d:\.AI\sightcart\returns\runtime.py`
- Test: `d:\.AI\sightcart\tests\test_returns_graph_and_crash_replay.py`

**Interfaces:**
- Consumes: `ai/security_gate.py`, `returns/policy_engine.py`, `returns/exchange.py`, `Commerce`
- Produces:
  - `ReturnsRuntime(checkpoint_db: Path, commerce: Commerce, store: StoreEngine, security: SecurityGate)`
  - `await runtime.process_turn(user, payload) -> TurnResponse`
  - `await runtime.resume_decision(reviewer, case_id, decision) -> TurnResponse`
  - `await runtime.reload_runtime() -> dict` *(drains `graph_lock` cleanly and reopens `SqliteSaver`)*

- [ ] **Step 1: Write failing tests in `tests/test_returns_graph_and_crash_replay.py`** including `test_turn_receipt_idempotency_and_conflicting_payload_409`, `test_hitl_interrupt_survives_runtime_reload`, and `test_post_commit_hard_kill_replay_is_duplicate_noop` (simulating DB commit followed by exception before checkpoint commit, then resuming cleanly).
- [ ] **Step 2: Run test to verify failure** -> FAIL.
- [ ] **Step 3: Implement `returns/graph.py` & `returns/runtime.py`** (`version="v2"`, `durability="sync"`, `check_same_thread=False`, `graph_lock` acquired inside `asyncio.to_thread()`).
- [ ] **Step 4: Run test to verify pass** -> PASS.
- [ ] **Step 5: Commit**
  `git add returns/graph.py returns/runtime.py tests/test_returns_graph_and_crash_replay.py && git commit -m "feat(agent): add LangGraph SqliteSaver HITL runtime with crash-replay guard"`

---

### Task 5: `/api/returns/*` & `/api/ops/*` RBAC Endpoints + Server Integration

**Files:**
- Create: `d:\.AI\sightcart\returns\routes.py`
- Modify: `d:\.AI\sightcart\server.py`
- Test: `d:\.AI\sightcart\tests\test_returns_and_ops_api.py`

**Interfaces:**
- Consumes: `auth.py`, `returns/runtime.py`, `returns/evidence.py`, `commerce.py`
- Produces: `/api/returns/turn`, `/api/returns/cases`, `/api/returns/cases/{id}`, `/api/returns/cases/{id}/evidence`, `/api/returns/cases/{id}/evidence/{eid}`, `/api/ops/queue`, `/api/ops/cases/{id}/decision`, `/api/ops/cases/{id}/receive`, `/api/ops/ledger`, `/api/ops/damaged-stock`, `/api/ops/runtime/reload`, `GET /ops` redirect.

- [ ] **Step 1: Write failing RBAC & upload guard tests in `tests/test_returns_and_ops_api.py`** (`customer` gets `403` on `/api/ops/*`, other customer gets `404` on foreign evidence image, `POST /api/returns/cases/{id}/evidence` rejects `> 8 MiB` before decode, `/api/returns/turn` runs `SecurityGate`).
- [ ] **Step 2: Run test to verify failure** -> FAIL.
- [ ] **Step 3: Implement `returns/routes.py` and mount in `server.py` lifespan** (honoring `SIGHTCART_EAGER_VISION=0`, clean closing of `ReturnsRuntime` at shutdown).
- [ ] **Step 4: Run test to verify pass** -> PASS.
- [ ] **Step 5: Commit**
  `git add returns/routes.py server.py tests/test_returns_and_ops_api.py && git commit -m "feat(api): add returns and ops reviewer endpoints with protected evidence vault"`

---

### Task 6: Guided Return/Exchange Drawer & Merchant `?view=ops` Console

**Files:**
- Create: `d:\.AI\sightcart\web\js\returns-drawer.js`
- Create: `d:\.AI\sightcart\web\js\ops-view.js`
- Create: `d:\.AI\sightcart\web\css\returns-ops.css`
- Modify: `d:\.AI\sightcart\web\app.js`, `web/js/profile-view.js`, `web/index.html`

- [ ] **Step 1: Write route & UI integration assertions in `tests/test_returns_and_ops_api.py`** checking `?view=ops`, `/ops`, drawer asset delivery, and safe DOM rendering.
- [ ] **Step 2: Implement `returns-drawer.js`** (line selector, reason/opened fields, photo upload with `SigLIP 2` triage pill, Smart Exchange waiver comparison cards, HITL pending tracker) and **`ops-view.js`** (HITL review queue, purchased vs evidence comparison, Approve/Override/Reject controls, Receive/Quarantine buttons, container-query Ledger & `damaged_stock` tables, demo `Reload Runtime` button).
- [ ] **Step 3: Wire `?view=ops` route & Profile/Orders return action triggers**.
- [ ] **Step 4: Verify existing smoke tests + new routes pass** -> PASS.
- [ ] **Step 5: Commit**
  `git add web/js/returns-drawer.js web/js/ops-view.js web/css/returns-ops.css web/app.js web/js/profile-view.js web/index.html && git commit -m "feat(ui): add guided return/exchange drawer and merchant /ops HITL console"`

---

### Task 7: Suite A (30 Chaos/Hard-Kill Cases) & Suite B (`tau2-bench` `pass^1..pass^4`) + Final CI Gate

**Files:**
- Create: `d:\.AI\sightcart\scripts\eval_returns_suite_a.py`
- Create: `d:\.AI\sightcart\scripts\eval_returns_tau2.py`
- Create: `d:\.AI\sightcart\docs\returns-chaos-report.json`
- Create: `d:\.AI\sightcart\docs\returns-tau2-report.json`
- Modify: `d:\.AI\sightcart\.github\workflows\checks.yml`

- [ ] **Step 1: Implement `scripts/eval_returns_suite_a.py`** covering `30` deterministic chaos/subprocess `SIGKILL`/`TerminateProcess` hard-kill, double-approve/reject race, exchange stock-out, catalog-photo spoof, `v1.0`/`v2.0` boundary, and prompt injection scenarios (`30/30` pass, `0` duplicate ledger writes).
- [ ] **Step 2: Implement `scripts/eval_returns_tau2.py`** executing 16 multi-turn tasks $\times 4$ trials computing `pass^1`, `pass^2`, `pass^3`, and `pass^4`.
- [ ] **Step 3: Run both suites locally on Sightcart runtime and commit generated JSON reports** (`docs/returns-chaos-report.json`, `docs/returns-tau2-report.json`).
- [ ] **Step 4: Update `.github/workflows/checks.yml` to run full Platform `pytest` suite + unmodified `scripts/smoke.py` + `eval_rag_ablation.py` + `eval_returns_suite_a.py` + `eval_returns_tau2.py`**.
- [ ] **Step 5: Commit**
  `git add scripts/eval_returns_suite_a.py scripts/eval_returns_tau2.py docs/returns-*.json .github/workflows/checks.yml && git commit -m "eval(returns): add Suite A chaos hard-kill harness and Suite B tau2 pass^k gates"`

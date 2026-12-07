# Sightcart architecture

[Back to Sightcart](../README.md) · [Evaluation](evaluation.md) · [Demo walkthrough](demo.md)

Sightcart is a single-process FastAPI application with a bilingual HTML, CSS, and JavaScript storefront. The application keeps **retrieval** (what looks or reads relevant), **policy** (what an order permits), and **settlement** (what gets recorded) separate. Product ranking can recommend a replacement. Order policy and transactional inventory checks decide whether that replacement can be issued.

```mermaid
flowchart LR
    UI["Storefront and merchant console"] --> API["FastAPI routes"]
    API --> Catalog["Catalog and visual search"]
    API --> Policy["Policy Copilot"]
    API --> Returns["LangGraph returns"]
    Catalog --> Q["Qdrant catalog index"]
    Catalog --> V["SigLIP 2 and local image vectors"]
    Policy --> K["Versioned policy and catalog indexes"]
    Policy --> DB["Commerce SQLite"]
    Returns --> DB
    Returns --> CP["SQLite graph checkpoints"]
    Returns --> Vault["Private evidence files"]
    Returns -. "Image triage" .-> V
```

## Discovery and ranking

| Path | Inputs and scoring | Output |
| --- | --- | --- |
| **English product text** | BM25 sparse retrieval and IBM Granite dense embeddings via Qdrant. Reciprocal rank fusion merges candidates. The storefront requests the LightGBM LambdaRank reranker. | Ranked in-stock products for a query |
| **Arabic product text** | Normalized Arabic spelling and digits, common synonyms, and lexical matching against Arabic product titles and descriptions. This path also retains model names written in Latin script. | Ranked in-stock products for a query |
| **Photo search** | The browser can crop the image before upload. The server decodes the image and uses SigLIP 2 Base plus the learned metric adapter. Optional words fuse the image ranking with the appropriate text ranking. | Visually similar products, with an exact-photo match indicator when an eligible indexed image matches |
| **Related products** | Separate LightGBM pair rankers score similar items and complements. Product compatibility and stock rules restrict candidates. | Product-detail suggestions and eligible exchange options |

The [visual index](../visual.py) keeps 768-dimensional product vectors. The [training notebook](../notebooks/sightcart_abo_30k_colab.ipynb) learns positive diagonal feature weights with the encoder frozen. Applying the same weights and normalization to the gallery and query changes the similarity metric while preserving the encoder. Product text, images, and model setup are separate so experiments can change a ranker without changing checkout behavior. [Catalog search](../vendor/product_reranker/store.py) · [Photo endpoint](../server.py) · [Training results](training.md)

## Versioned policy Copilot

```mermaid
sequenceDiagram
    participant U as Shopper
    participant A as Copilot API
    participant C as Commerce
    participant I as Knowledge index
    participant V as Answer and citation checks
    U->>A: Question and optional order ID
    opt Order provided
        A->>C: Resolve owner and stored policy version
        C-->>A: Authorized order snapshot
    end
    A->>A: Redact recognized sensitive data and screen input
    A->>I: Retrieve within the applicable source scope
    I-->>A: Ranked passages and source metadata
    A->>V: Generate or resolve answer from retrieved evidence
    V-->>U: Answer and citations, or abstention
```

- **Source scope.** Order questions use the version saved on the order. General questions use the active policy unless they explicitly ask to compare versions. The corpus is built from the Markdown policy documents and local product catalog.
- **Retrieval and verification.** Sparse and dense retrieval feed the local FlashRank reranker. The verifier checks citations against retrieved source references and enforces the allowed policy scope. Unsupported answers can abstain.
- **Language and providers.** English can use configured Groq, Gemini, or opt-in Ollama, with a deterministic local fallback. Supported Arabic questions use a rule-based answer path grounded in selected evidence. Citations preserve the source text. The chat transcript uses the sanitized form of the question.
- **Privacy boundary.** `SecurityGate` redacts recognized values before retrieval, and the telemetry path receives sanitized query text. These checks and the versioned retrieval behavior are evaluated on a bounded fixture set.

[API and ownership](../ai/routes.py) · [corpus](../ai/corpus.py) · [knowledge index](../ai/knowledge_index.py) · [provider routing](../ai/llm_router.py) · [Arabic answering](../ai/arabic.py) · [checked-in results](evaluation.md#policy-copilot)

## Returns and human review

```mermaid
flowchart TD
    R["Customer requests return or exchange"] --> P["Resolve order, items, and policy version"]
    P --> E["Evaluate policy, inventory, and available evidence"]
    E --> D{"Policy outcome"}
    D -->|"More information"| Q["Ask customer"]
    Q --> E
    D -->|"Human review"| H["Persist interrupt and queue case in Ops"]
    H --> U["Reviewer approves or rejects"]
    D -->|"Eligible or rejected automatically"| S["Record outcome"]
    U --> S
    S --> L["Update settlement and stock in one transaction"]
```

The [returns runtime](../returns/runtime.py) uses LangGraph interrupts and synchronous SQLite checkpointing. Turn receipts make retries addressable by conversation and client message. The commerce transaction looks up existing decisions before applying settlement, so replay after a commit can recover without posting a second refund. The [chaos suite](../scripts/eval_returns_suite_a.py) exercises that boundary and concurrent decisions.

For evidence, [SigLIP 2](../visual.py) compares the uploaded photo against catalog vectors and can flag a mismatch or possible catalog copy for review. Product similarity is a triage signal. The [return policy engine](../returns/policy_engine.py) decides eligibility, while a reviewer can evaluate ambiguous cases and evidence.

## State and services

| Boundary | Store | Responsibility |
| --- | --- | --- |
| Commerce | `artifacts/store.sqlite3` | Accounts, carts, orders, policy locks, return decisions, ledgers, and inventory changes |
| Workflow | `artifacts/returns-checkpoints.sqlite3` | LangGraph checkpoints for resumable conversations and reviewer interrupts |
| Retrieval | `artifacts/text-index/`, `artifacts/knowledge-index/`, `artifacts/product-vectors.npz` | Rebuildable catalog and document indexes |
| Evidence | `artifacts/evidence-vault/` | Uploaded evidence with metadata stripped and access mediated by the returns API |
| Browser | Local storage and session state | Preferred language, saved products, comparison selections, and sandbox delivery estimate |

Local Qdrant directories are owned by the running process. The app and offline evaluation scripts should use different storage or run sequentially. With `SIGHTCART_EAGER_VISION=0`, the photo encoder loads when first needed. The browser uses the [same-origin API](../web/js/api.js), and FastAPI exposes OpenAPI documentation at `/docs` in a running instance.

## Code map

| Area | Start here |
| --- | --- |
| Application setup and routes | [server.py](../server.py), [store_web.py](../vendor/product_reranker/store_web.py) |
| Commerce and identity | [commerce.py](../commerce.py), [auth.py](../auth.py), [policy_catalog.py](../policy_catalog.py) |
| AI and local evaluation | [ai/](../ai), [visual.py](../visual.py), [scripts/](../scripts), [evals/](../evals) |
| Return processing and operations | [returns/](../returns), [ops-view.js](../web/js/ops-view.js) |
| UI and localization | [web/](../web), [i18n.js](../web/js/i18n.js), [data/catalog-ar.json](../data/catalog-ar.json) |

[Original platform requirements](platform-requirements.md) · [Test and benchmark commands](evaluation.md#reproduce)

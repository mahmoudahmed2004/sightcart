# Sightcart

**A bilingual AI commerce demo that goes from a product photo to a policy-grounded return.** Sightcart combines visual retrieval, learned text ranking, versioned RAG, and a durable human-review workflow in one local app. The catalog has 250 products across 13 departments. Orders, payments, and shipping are simulated.

[Architecture](docs/platform-architecture.md) · [Evaluation reports](docs/evaluation.md) · [Training notebook](notebooks/sightcart_abo_30k_colab.ipynb) · [Demo walkthrough | شرح بالعربي](docs/demo.md)

![Sightcart desktop homepage with text search, photo search, and catalog departments](docs/images/storefront-en.webp)

## What the AI does

| System | Implementation | Code |
| --- | --- | --- |
| **Visual retrieval** | Crop an image in the browser, then rank catalog products with a frozen SigLIP 2 Base encoder and a learned diagonal metric adapter. Optional words can change the order of the visual results. | [Visual index](visual.py), [training](docs/training.md) |
| **Product search** | English queries use BM25 and IBM Granite embeddings in Qdrant, reciprocal rank fusion, then LightGBM LambdaRank. Arabic queries use normalized lexical matching over localized catalog data. | [Catalog ranker](vendor/product_reranker/store.py), [Arabic catalog](data/catalog-ar.json) |
| **Policy Copilot** | Redacts recognized sensitive data, retrieves from the policy version attached to the order, reranks with FlashRank, and verifies citations. Supported Arabic questions use a rule-based answer path with citations to the source documents. | [Copilot](ai/copilot.py), [knowledge index](ai/knowledge_index.py), [Arabic question handling](ai/arabic.py) |
| **Returns and exchanges** | A LangGraph state machine evaluates the order policy, uses vision to triage photo evidence, and pauses for human review when needed. SQLite checkpoints support recovery and transactional ledgers prevent repeated settlement on replay. | [Return graph](returns/graph.py), [runtime](returns/runtime.py), [settlement](commerce.py) |

![Arabic RTL Copilot showing a redacted email, the version locked to the order, and a citation](docs/images/copilot-ar.webp)

## Measured results

| Evaluation | Scope | Result |
| --- | --- | --- |
| [Visual metric adapter](docs/retrieval-30k-metrics.json) | 30,000 training images. 1,301 held-out catalog queries against a 299-SKU gallery. | Recall@1 **71.18% → 74.40%**, Recall@5 **84.63% → 87.78%**, MRR **0.7767 → 0.8036** |
| [Policy RAG ablation](docs/rag-ablation-report.json) | 40 curated questions, five pipeline configurations. | Full pipeline MRR **0.9706**, **100%** valid citations and **zero observed** cross-version leakage |
| [Returns crash and policy checks](docs/returns-chaos-report.json) | 30 scenarios, including interrupted review, process termination, replay, and concurrent settlement. | **30/30** passed |
| [Returns conversation checks](docs/returns-tau2-report.json) | 16 project-specific multi-turn tasks, four trials per task. | **1.0000** at pass^1 through pass^4 |

The visual benchmark uses alternative catalog photos. The policy and returns results are from curated local suites. See [evaluation methodology and limits](docs/evaluation.md) for baseline comparisons and reproduction commands.

## Run locally

Use Python 3.11 or 3.12 from the repository root. Initial provisioning downloads model weights and catalog photos as needed. Subsequent runs reuse the local artifacts under `artifacts/`. The demo works without a hosted LLM key.

<details open>
<summary>Windows PowerShell</summary>

```powershell
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements.txt
.venv\Scripts\python.exe -m vendor.framefind.weights siglip2 --root artifacts
.venv\Scripts\python.exe -m scripts.prepare_preview
$env:SIGHTCART_DEMO_MODE = "1"
$env:SIGHTCART_EAGER_VISION = "0"
.venv\Scripts\python.exe -m uvicorn server:app --host 127.0.0.1 --port 8791
```

</details>

<details>
<summary>Linux or macOS</summary>

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m vendor.framefind.weights siglip2 --root artifacts
.venv/bin/python -m scripts.prepare_preview
SIGHTCART_DEMO_MODE=1 SIGHTCART_EAGER_VISION=0 .venv/bin/python -m uvicorn server:app --host 127.0.0.1 --port 8791
```

</details>

Open the [English storefront](http://127.0.0.1:8791/?lang=en), [Arabic storefront](http://127.0.0.1:8791/?lang=ar), or [local API docs](http://127.0.0.1:8791/docs). Use **Try sample room photo** to exercise live retrieval. In **My account → Sign in / Demo**, try **Ava Lin** for an order-scoped policy question, **Liam Vance** to submit a return that needs review, and **Morgan Reyes** to review it in [Ops](http://127.0.0.1:8791/ops).

## Explore the repository

- [Architecture and request flows](docs/platform-architecture.md) explains retrieval, RAG, return recovery, and storage boundaries.
- [Demo walkthrough and screenshots](docs/demo.md) covers cropping, Arabic queries, saved-product comparisons, and the customer-to-merchant return flow.
- [Model training](docs/training.md) and [the Colab notebook](notebooks/sightcart_abo_30k_colab.ipynb) cover the frozen encoder and learned metric.
- [Evaluation methodology](docs/evaluation.md) links the run commands and JSON evidence. [GitHub Actions](.github/workflows) runs separate local-style checks and optional provider-backed release gates.

The catalog combines Amazon Berkeley Objects items with DummyJSON fixtures. See the [catalog attribution](data/catalog-license.txt) and [photography credits](docs/photo-credits.md). Product prices, stock, demo accounts, and payment flows are for the local sandbox.

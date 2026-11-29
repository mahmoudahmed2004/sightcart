# Sightcart

**Visual & Hybrid AI Product Discovery Storefront** — upload any room or product photo, refine matches with natural language, explore smart recommendations, and test atomic sandbox commerce over a 250-object local catalog across 13 departments.

![Sightcart Desktop Storefront](docs/preview-home.webp)

---

## What Problems Sightcart Solves

| Challenge | How Sightcart Solves It |
|---|---|
| **Hard to describe visual design in words** | One-click **Photo Search Popup** (`<dialog>`) over the storefront lets shoppers drop, upload, or paste (`Ctrl+V`) any photo and immediately retrieve exact or visually similar SKUs via **SigLIP 2 + a 30k-trained metric adapter**. |
| **Pure photo search ignores constraints (color, material, department)** | **Hybrid Photo + Text Reciprocal Rank Fusion (RRF)** merges visual similarity with text reranking so queries like *"navy velvet"* or *"brass lamp"* steer visual results cleanly. |
| **Keyword search misses intent; vector search misses exact SKU tokens** | **Hybrid Retrieval (`BM25` + `IBM Granite` embeddings)** stored in Qdrant, followed by a trained **LightGBM LambdaRank** reranker. |
| **Generic related-item carousels** | Dual **LightGBM Pair Rankers** score product pairs separately for **"Similar silhouettes"** and **"Complements & pairings"** with rule-checked compatibility. |
| **Inventory race conditions & duplicate checkout orders** | **Atomic SQLite transactions** reserve stock safely, isolate guest sessions by cookie, make retries idempotent via `request_id`, and handle Pay / Cancel / Refund transitions cleanly. |
| **Cramped, static catalog UI** | Architectural studio UI with enlarged seamless `1:1` product imagery, **Large / Grid / Detailed** view switcher, Quick View modal, native SPA **View Transitions**, and responsive layouts down to `320px`. |

---

## AI & ML Models Architecture

Sightcart combines **six specialized AI/ML components** across visual retrieval, semantic text search, learning-to-rank, and product recommendations:

| Component | Model / Algorithm | Role in Sightcart | Source |
|---|---|---|---|
| **Visual Encoder** | **Google SigLIP 2 Base** (`google/siglip2-base-patch16-224`) | Frozen 768-dim vision backbone encoding catalog SKUs and user query photos (`visual.py`), paired with SHA-256 pixel-hash exact-match detection. | [`visual.py`](visual.py) · [`vendor/framefind/weights.py`](vendor/framefind/weights.py) |
| **Visual Metric Adapter** | **Trained Diagonal Contrastive Metric** (`models/visual-adapter.npz`) | Trained on **30,000 deduplicated Amazon Berkeley Objects (ABO)** multi-view images (NVIDIA L4, symmetric contrastive loss) to project frozen SigLIP 2 embeddings with zero extra inference pass. | [`scripts/train_retrieval.py`](scripts/train_retrieval.py) · [`docs/training.md`](docs/training.md) |
| **Dense Text Encoder** | **IBM Granite Embedding Small English R2** (`ibm-granite/granite-embedding-small-english-r2`, FastEmbed ONNX) | Generates 384-dim semantic text vectors indexed in **Qdrant** for intent-aware catalog retrieval. | [`vendor/product_reranker/store.py`](vendor/product_reranker/store.py) |
| **Sparse Lexical Retrieval** | **BM25** (`Qdrant/bm25` + Snowball Stemmer) | Captures exact brand names, materials, dimensions, and SKU keywords alongside Granite vectors. | [`vendor/product_reranker/store.py`](vendor/product_reranker/store.py) |
| **Search Reranker** | **LightGBM LambdaRank** (`models/ranker.txt`) | Learning-to-rank gradient boosted trees (`ndcg@10`) re-ordering hybrid BM25 + Granite text candidates. | [`vendor/product_reranker/model.py`](vendor/product_reranker/model.py) |
| **Product Pair Recommendations** | **Dual LightGBM Pair Rankers** (`models/v2-similar.txt`, `models/v2-complements.txt`) | 10-feature pair rankers (char-trigram cosine, Jaccard, title/description coverage, brand match, accessory signals) powering *Similar silhouettes* and *Complements & pairings*. | [`vendor/product_reranker/relations.py`](vendor/product_reranker/relations.py) |
| **Multimodal Fusion** | **Reciprocal Rank Fusion (RRF)** | Combines visual similarity rankings with text reranker rankings (`1/(60 + r_visual) + 1/(60 + r_text)`) for photo + text queries. | [`server.py`](server.py) |

### Visual Retrieval Evaluation (30k ABO Colab Run)

Evaluated on **1,301 held-out multi-view queries** against a **299-SKU gallery** ([full metrics](docs/retrieval-30k-metrics.json)):

| Metric | Frozen SigLIP 2 Base | + Trained Metric Adapter | Gain |
|---|---:|---:|---:|
| **Recall@1** | 71.18% | **74.40%** | +3.22% |
| **Recall@5** | 84.63% | **87.78%** | +3.15% |
| **MRR** | 0.7767 | **0.8036** | +0.0269 |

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

Requires **Python 3.11+**. Large downloaded weights, Qdrant indexes, SQLite databases, and catalog images are generated locally inside `artifacts/` (excluded from Git via `.gitignore`):

```powershell
python -m venv .venv
.venv/Scripts/python.exe -m pip install -r requirements.txt
.venv/Scripts/python.exe -m vendor.framefind.weights siglip2 --root artifacts
.venv/Scripts/python.exe -m scripts.prepare_preview
.venv/Scripts/python.exe -m uvicorn server:app --host 127.0.0.1 --port 8791
```

Open **[http://127.0.0.1:8791](http://127.0.0.1:8791)** (storefront) or **[http://127.0.0.1:8791/docs](http://127.0.0.1:8791/docs)** (FastAPI OpenAPI docs).

Run the end-to-end HTTP + visual search + concurrency smoke test:

```powershell
.venv/Scripts/python.exe -m scripts.smoke --photo
```

---

## Project Structure

```text
sightcart/
├── server.py                  # FastAPI storefront, visual-search RRF & commerce endpoints
├── visual.py                  # Frozen SigLIP 2 encoder, metric adapter projection & vector index
├── commerce.py                # Atomic SQLite cart, inventory reservation & idempotent checkout
├── web/                       # Vanilla HTML/CSS/JS SPA (View Transitions, <dialog> modals)
├── models/                    # Lightweight trained LightGBM rankers & 30k visual adapter (.npz)
├── vendor/
│   ├── framefind/             # Pinned vision backbone loader & batched image encoder
│   └── product_reranker/      # Qdrant hybrid BM25 + Granite store, LambdaRank & pair rankers
├── scripts/                   # Catalog prep, visual adapter trainer & smoke tests
├── notebooks/                 # Self-contained Colab L4 notebook (30k ABO training run)
└── docs/                      # Architecture plan, brand identity, training metrics & previews
```

---

## Attribution & Docs

- [Product, model & commerce plan](docs/plan.md) · [Training & metrics](docs/training.md) · [Brand identity](docs/identity.md) · [Photo credits](docs/photo-credits.md)
- Catalog uses 101 items from [Amazon Berkeley Objects](https://registry.opendata.aws/amazon-berkeley-objects/) (CC BY 4.0) and 149 development fixtures from Assembly's DummyJSON catalog. Prices, stock, and payments are simulated for sandbox testing.

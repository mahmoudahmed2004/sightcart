# Sightcart

Sightcart combines visual product search, text reranking, recommendations and sandbox commerce. The local catalog contains 250 products across 13 departments. It includes 101 records and images from Amazon Berkeley Objects and 149 development fixtures from Assembly's DummyJSON catalog. Prices, stock and orders are simulated.

## Run locally

From this directory with Python 3.11:

```powershell
python -m venv .venv
.venv/Scripts/python.exe -m pip install -r requirements.txt
.venv/Scripts/python.exe -m vendor.framefind.weights siglip2 --root artifacts
.venv/Scripts/python.exe -m scripts.prepare_preview
.venv/Scripts/python.exe -m uvicorn server:app --host 127.0.0.1 --port 8791
```

Open [Sightcart](http://127.0.0.1:8791) and [API reference](http://127.0.0.1:8791/docs). The first launch downloads the text encoder and builds its index. The first image query loads the visual encoder into memory. Run one server process per local index directory.

Try text search for “table lamp”, or upload a product photo and optionally add text. Open a product, review similar items and complements, then add it to your bag. Place a sandbox order, simulate payment, and try the refund from the order page.

```powershell
.venv/Scripts/python.exe -m scripts.smoke --photo
```

## Search and commerce

- **Text:** Assembly's BM25 and Granite candidate retrieval, followed by its LambdaRank model.
- **Photo:** Framefind's frozen SigLIP 2 Base encoder with a trained metric and precomputed product vectors. A result labeled “Same catalog photo” is a unique decoded pixel match. Other results are ranked by similarity.
- **Photo and text:** reciprocal rank fusion. The sandbox uses text refinement as a ranking signal.
- **Orders:** SQLite transactions reserve inventory, enforce guest ownership, and make checkout retries and repeat status updates safe. The sandbox supports whole-order cancellation and refunds. Production payment, shipping, and line-item returns are part of the commercial integration plan.

## Sources and design

- [Product, model and commerce plan](docs/plan.md) · [Brand identity](docs/identity.md)
- [Design review](docs/store-design.html) · [Product photo credits](docs/photo-credits.md)
- [ABO listing and image manifest](data/abo-catalog.json) · [Assembly catalog source](data/catalog-license.txt)
- [Amazon Berkeley Objects dataset](https://registry.opendata.aws/amazon-berkeley-objects/) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

The catalog supplement uses Amazon.com images from Amazon Berkeley Objects. Dataset and benchmarks by Matthieu Guillaumin, Thomas Dideriksen, Kenan Deng, Himanshu Arora, Jasmine Collins and Jitendra Malik. Downloaded images are resized by the source and converted to WebP. The listing manifest records source IDs and attribution. The baseline reuses Assembly `dc7c675` and Framefind `77a721f`. See the plan for the proposed 30,000-image product-specific training run and evaluation.
## Baseline smoke results

The 250-item vector index was built locally from frozen SigLIP 2 Base, with one gallery image per SKU. In a two-example check using different ABO room photographs, cropped around the chair, Aiden ranked first and Willard ranked second. Neither was labeled a pixel-identical catalog photo. This is a functional check with selected examples.

The HTTP smoke test also covered text search, invalid uploads, concurrent reservations for the last available stock, checkout retry, guest isolation and idempotent sandbox payment and refund. The 30,000-image training run and phone-photo benchmark are tracked in the plan.

[Download a sample photograph to upload](web/sample-query.webp) · [Desktop storefront](docs/storefront-live.png) · [Mobile photo search](docs/photo-search-live.png)

[Training notebook, evaluation procedure and pilot results](docs/training.md).

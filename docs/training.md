# Training the product-search adapter

Use the self-contained [Colab notebook](../notebooks/sightcart_abo_30k_colab.ipynb) with a GPU runtime. It selects product views from the Amazon Berkeley Objects multiview split, reserves additional training views for deduplication, and trains a diagonal metric on 30,000 usable images. Up to 1,600 source photos per held-out split are selected. The experiment evaluates catalog-photo retrieval by SKU and reports the gallery size. Phone photos require a separate benchmark.

The encoder is frozen. Training learns feature weights with a symmetric contrastive loss on different photos of the same SKU. Validation selects an epoch and strength. An independently evaluated test comparison records whether the candidate is eligible for the local demo. Complete embedding shards resume from Google Drive. The notebook exports an NPZ, metrics and the source manifest.

The application loads a validated export from `artifacts/visual-adapter.npz` on startup. It applies the same transform to existing gallery vectors and new query vectors with no additional model pass. The health endpoint shows whether the adapter is active.

Dataset and images © Amazon.com, [Amazon Berkeley Objects](https://registry.opendata.aws/amazon-berkeley-objects/) under CC BY 4.0. The model starts from [SigLIP 2 Base](https://arxiv.org/abs/2502.14786).

## Local pilot

The CPU pilot fitted the adapter on 640 product photos, selected it on 200 validation photos and tested on 260 photos not seen during fitting. The test gallery contained 50 SKUs, with 210 query views. Eight epochs were run. The measured Recall@1 improved from 76.19% to 77.14%, Recall@5 from 93.33% to 93.81%, and MRR from 0.8371 to 0.8428. This limited catalog benchmark measures neither phone-photo accuracy nor results from the future Colab run.

The shipped pilot is used by default. A validated export in artifacts takes priority. [Pilot metrics](retrieval-pilot-metrics.json).

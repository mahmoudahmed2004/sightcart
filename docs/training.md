# Training the product-search adapter

Use the self-contained [Colab notebook](../notebooks/sightcart_abo_30k_colab.ipynb) with a GPU runtime. It selects product views from the Amazon Berkeley Objects multiview split, reserves additional training views for deduplication, and trains a diagonal metric on 30,000 usable images. Up to 1,600 source photos per held-out split are selected. The experiment evaluates catalog-photo retrieval by SKU and reports the gallery size. Phone photos require a separate benchmark.

The encoder is frozen. Training learns feature weights with a symmetric contrastive loss on different photos of the same SKU. Validation selects an epoch and strength. An independently evaluated test comparison records whether the candidate is eligible for the local demo. Complete embedding shards resume from Google Drive. The notebook exports an NPZ, metrics and the source manifest.

When the visual index initializes, the application uses a validated export from `artifacts/visual-adapter.npz` if available, otherwise it uses the bundled adapter in `models/`. It applies the same transform to gallery and query vectors with no additional encoder pass. The health endpoint reports whether the adapter is active.

Dataset and images © Amazon.com, [Amazon Berkeley Objects](https://registry.opendata.aws/amazon-berkeley-objects/) under CC BY 4.0. The model starts from [SigLIP 2 Base](https://arxiv.org/abs/2502.14786).

## Local pilot

The CPU pilot fitted the adapter on 640 product photos, selected it on 200 validation photos and tested on 260 photos not seen during fitting. The test gallery contained 50 SKUs, with 210 query views. Eight epochs were run. The measured Recall@1 improved from 76.19% to 77.14%, Recall@5 from 93.33% to 93.81%, and MRR from 0.8371 to 0.8428. This limited catalog benchmark measures neither phone-photo accuracy nor results from the future Colab run.

This pilot was the initial deployed adapter. A validated export in artifacts takes priority over the bundled adapter. [Pilot metrics](retrieval-pilot-metrics.json).

## Colab run on 30,000 training images

The completed NVIDIA L4 run used 30,000 training images after deduplication, 1,600 validation images and 1,600 test images from Amazon Berkeley Objects. The test contains 1,301 held-out catalog queries against a 299-SKU gallery. The source manifest was checked for overlap across group IDs, image IDs and SKUs.

| Test metric | Frozen SigLIP 2 Base | Trained adapter |
|---|---:|---:|
| Recall@1 | 71.18% | 74.40% |
| Recall@5 | 84.63% | 87.78% |
| MRR | 0.7767 | 0.8036 |

The Colab adapter replaces the pilot as Sightcart's default. Photo search applies it to both indexed SKU vectors and the query vector. The benchmark uses alternate catalog photographs. Phone-photo performance remains an independent measurement.

[Colab metrics](retrieval-30k-metrics.json) · [Notebook](../notebooks/sightcart_abo_30k_colab.ipynb)

Export SHA-256: `93fe141435d8edded5e639582936f55258fa17ae7c25707f6434854837e805fd`

Adapter SHA-256: `abacc0481a68e582299fc3135014e7d07d4d472309b83c3f17ab9c3eea6bc38a`

# Evaluation

[Back to Sightcart](../README.md) · [Architecture](platform-architecture.md) · [Run the demo](demo.md)

Sightcart uses three distinct evaluation sets. Catalog retrieval measures rank quality, the policy ablation measures grounding and version isolation, and the returns suites measure workflow outcomes and replay behavior.

## Visual retrieval

The [Colab run](training.md) freezes SigLIP 2 Base and learns one positive weight per embedding dimension on 30,000 deduplicated Amazon Berkeley Objects training images. Validation compares adapter strengths and epochs. The held-out test ranks 299 catalog SKUs for 1,301 alternate product-photo queries.

| Metric | Frozen encoder | With adapter |
| --- | --- | --- |
| Recall@1 | 71.18% | 74.40% |
| Recall@5 | 84.63% | 87.78% |
| Mean reciprocal rank | 0.7767 | 0.8036 |

The adapter increased Recall@1 by **3.22 percentage points** in this catalog-photo setting. The deployed demo catalog has 250 products and is a separate setting from the evaluation gallery. Phone photos, cluttered rooms, and the browser crop interaction have no formal benchmark in this run. [Notebook](../notebooks/sightcart_abo_30k_colab.ipynb) · [Raw report](retrieval-30k-metrics.json)

## Policy Copilot

The [40-case suite](../evals/rag_golden.jsonl) varies sparse retrieval, dense retrieval, rank fusion, FlashRank, and the full versioned verification path. The report counts an observed policy crossover and checks citations against the expected source version. The full pipeline adds several changes together, so the last row measures their combined effect.

| Pipeline | MRR | Cross-version leakage | Citation validity | Abstention accuracy |
| --- | --- | --- | --- | --- |
| BM25 | 0.7363 | 100% | 64.81% | 0% |
| Dense | 0.6324 | 100% | 64.66% | 0% |
| Hybrid with RRF | 0.7230 | 100% | 62.39% | 0% |
| Hybrid with FlashRank | 0.7510 | 100% | 68.18% | 0% |
| Full versioned verification | **0.9706** | **0%** | **100%** | **83.33%** |

These offline results describe the curated suite. Citation validity measures references and version constraints. Statement-level factual accuracy and performance on new questions require separate evaluation. Arabic behavior has separate API and catalog tests. [Ablation runner](../scripts/eval_rag_ablation.py) · [Raw report](rag-ablation-report.json) · [Arabic API tests](../tests/test_ai_ask_api.py)

## Returns reliability

- **Suite A** checks 30 scenarios such as interruption and recovery, process termination, post-commit replay, concurrent review, and stock handling. The checked-in run passed **30/30**. [Runner](../scripts/eval_returns_suite_a.py) · [Raw report](returns-chaos-report.json)
- **Suite B** applies a tau2-bench-style repeated-trial scoring protocol to **16 Sightcart-specific tasks**. The checked-in run reports **1.0000** for pass^1 through pass^4 over four trials per task. This score applies to these local scenarios. [Runner](../scripts/eval_returns_tau2.py) · [Raw report](returns-tau2-report.json)

## Reproduce

After setting up the environment in the [README](../README.md), activate the virtual environment and run the commands from the repository root. Stop the live app before running these offline suites if it is using the same local Qdrant storage.

```text
python -m pip install pytest==9.2.0 pytest-asyncio==1.5.0 asgi-lifespan==2.1.0
python -m pytest -q
python scripts/eval_rag_ablation.py --out artifacts/rag-ablation-report.json
python scripts/eval_returns_suite_a.py --output artifacts/returns-chaos-report.json
python scripts/eval_returns_tau2.py --output artifacts/returns-tau2-report.json
```

Run `python -m scripts.smoke --base http://127.0.0.1:8791 --photo` separately while the local demo server is running. The [regular workflow](../.github/workflows/checks.yml) runs the core checks and offline evals. The [release workflow](../.github/workflows/ai-evals.yml) also configures independent model-based judging, which needs a GitHub Actions secret. The results above use the checked-in local reports.

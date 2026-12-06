"""Tests for structure-aware Markdown chunker and 250-SKU + policy corpus builder."""

from __future__ import annotations

from pathlib import Path

from ai.chunker import chunk_markdown
from ai.corpus import build_knowledge_corpus

ROOT = Path(__file__).resolve().parent.parent


def test_markdown_chunker_preserves_tables_code_and_callouts_atomically():
    md = """# Return Policy

> [!IMPORTANT]
> Effective Cutoff: 2026-11-01T00:00:00Z.
> Orders keep their creation-time policy version.

## Matrix

| Tier | Window | Fee |
|---|---|---|
| Electronics | 15 days | 10% opened |
| Standard | 30 days | 0% |
| Beauty | 30 days sealed | 0% |
| Pantry | 7 days defect | 0% |

```json
{"policy_version": "v2.0", "auto_refund_cap_cents": 15000}
```

""" + ("Long prose paragraph explaining return steps and packaging instructions. " * 25)

    chunks = chunk_markdown(
        "test_policy.md",
        md,
        doc_kind="policy",
        policy_version="v2.0",
        max_chars=500,
    )
    assert len(chunks) >= 3
    assert all(c.policy_version == "v2.0" for c in chunks)
    assert all(c.doc_kind == "policy" for c in chunks)

    # Table must stay intact in a single chunk
    table_chunks = [c for c in chunks if "| Electronics | 15 days |" in c.text]
    assert len(table_chunks) == 1
    assert "| Pantry | 7 days defect |" in table_chunks[0].text

    # Callout must stay intact
    callout_chunks = [c for c in chunks if "[!IMPORTANT]" in c.text]
    assert len(callout_chunks) == 1
    assert "creation-time policy version" in callout_chunks[0].text

    # Fenced code block must stay intact
    code_chunks = [c for c in chunks if "```json" in c.text]
    assert len(code_chunks) == 1
    assert '"auto_refund_cap_cents": 15000' in code_chunks[0].text


def test_build_knowledge_corpus_covers_all_250_skus_and_policies_deterministically():
    corpus_a = build_knowledge_corpus(ROOT / "data" / "catalog.json", ROOT / "data" / "policies")
    corpus_b = build_knowledge_corpus(ROOT / "data" / "catalog.json", ROOT / "data" / "policies")

    assert [c.chunk_id for c in corpus_a] == [c.chunk_id for c in corpus_b]
    assert len({c.chunk_id for c in corpus_a}) == len(corpus_a)

    versions = {c.policy_version for c in corpus_a}
    assert {"v1.0", "v2.0", "diff", "active"}.issubset(versions)

    policy_chunks = [c for c in corpus_a if c.doc_kind == "policy"]
    assert any(c.policy_version == "v1.0" and "0%" in c.text for c in policy_chunks)
    assert any(c.policy_version == "v2.0" and "10%" in c.text for c in policy_chunks)
    assert any(c.policy_version == "diff" for c in policy_chunks)

    sku_chunks = [c for c in corpus_a if c.doc_kind == "sku_doc"]
    unique_skus = {c.product_id for c in sku_chunks if c.product_id is not None}
    assert len(unique_skus) == 250
    assert all(c.policy_version == "active" for c in sku_chunks)
    assert all(c.slug for c in sku_chunks)

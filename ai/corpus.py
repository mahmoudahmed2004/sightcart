"""Builds the unified KnowledgeChunk corpus from versioned policies and 250 catalog SKUs."""

from __future__ import annotations

from pathlib import Path

from ai.chunker import ChunkPolicyVersion, KnowledgeChunk, chunk_markdown
from policy_catalog import ACTIVE_POLICY_VERSION, product_policy_badge
from vendor.product_reranker.store import Product, read_catalog

_POLICY_FILES: tuple[tuple[str, ChunkPolicyVersion], ...] = (
    ("v1.0.md", "v1.0"),
    ("v2.0.md", "v2.0"),
    ("changelog_v1_to_v2.md", "diff"),
)


def _care_guidance(product: Product) -> str:
    col = product.collection.lower()
    if col in ("computers", "phones", "tablets", "audio"):
        return (
            "Retain original packaging, serial label, and bundled cables during the inspection window. "
            "Wipe exterior surfaces with a dry microfiber cloth; avoid abrasive solvents or moisture."
        )
    if col == "beauty":
        return (
            "Store in a cool, dry place away from direct sunlight. Keep factory safety seals intact "
            "until you intend to keep the item; opened personal-care products are non-returnable."
        )
    if col == "pantry":
        return (
            "Inspect packaging seals on delivery and store in a cool, dry pantry. "
            "Consumable goods are eligible for return only when defective or damaged in transit."
        )
    if col in ("home", "workspace", "kitchen"):
        return (
            "Dust wood, metal, and matte surfaces with a soft dry cloth. Follow included surface-care "
            "notes and retain original box inserts during the return window."
        )
    if col == "sports":
        return (
            "Inspect sizing and grip finish indoors before outdoor play. Clean equipment gently with "
            "a damp cloth and air dry away from direct heat."
        )
    return (
        "Keep original tags and protective packaging until fit, sizing, and finish are confirmed. "
        "Follow garment or material care labels."
    )


def format_sku_markdown(product: Product) -> str:
    """Render deterministic SKU Care, Sizing, Return & Device Compatibility Markdown."""
    badge = product_policy_badge(
        product.collection,
        active_version=ACTIVE_POLICY_VERSION,
        tags=product.tags,
        kind=product.kind,
    )
    price_dollars = f"${product.price_cents / 100:.2f}"
    compat = ", ".join(product.compatible_with) if product.compatible_with else "Standard universal fit"
    device = product.device or "N/A"
    tags = ", ".join(product.tags) if product.tags else product.collection

    lines = [
        f"# {product.title}",
        f"- **Brand:** {product.brand or 'Sightcart Studio'} | **Collection:** `{product.collection}` | "
        f"**Category:** `{product.kind}` | **Price:** {price_dollars} | **Slug:** `{product.slug}` | "
        f"**Product ID:** {product.id}",
        f"- **Overview:** {product.description.strip()}",
        f"- **Care & Handling:** {_care_guidance(product)}",
        f"- **Device Target:** {device} | **Compatible With:** {compat} | **Tags:** {tags}",
        (
            f"- **Active Return Policy ({badge['policy_version']}):** "
            f"{badge['badge_label']} — {badge['details']}"
        ),
    ]
    return "\n".join(lines)


def build_knowledge_corpus(catalog_path: Path, policies_dir: Path) -> list[KnowledgeChunk]:
    """Build deterministic KnowledgeChunks for versioned policies and all 250 catalog SKUs."""
    chunks: list[KnowledgeChunk] = []

    for filename, version in _POLICY_FILES:
        file_path = policies_dir / filename
        if not file_path.is_file():
            raise FileNotFoundError(f"Missing policy document: {file_path}")
        markdown = file_path.read_text(encoding="utf-8")
        chunks.extend(
            chunk_markdown(
                f"policies/{filename}",
                markdown,
                doc_kind="policy",
                policy_version=version,
            )
        )

    products = sorted(read_catalog(catalog_path), key=lambda p: p.id)
    for product in products:
        sku_md = format_sku_markdown(product)
        chunks.extend(
            chunk_markdown(
                f"sku/{product.slug}.md",
                sku_md,
                doc_kind="sku_doc",
                policy_version="active",
                collection=product.collection,
                product_id=product.id,
                slug=product.slug,
                kind=product.kind,
            )
        )

    return chunks

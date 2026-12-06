"""Immutable versioned return & exchange policy contract for Sightcart (v1.0 and v2.0)."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal

PolicyVersion = Literal["v1.0", "v2.0"]
PolicyTier = Literal["standard", "electronics", "personal_care", "consumable", "gift_card"]

ACTIVE_POLICY_VERSION: PolicyVersion = "v2.0"
POLICY_CUTOFF_ISO = "2026-11-01T00:00:00Z"
_POLICY_CUTOFF_DT = datetime(2026, 11, 1, 0, 0, 0, tzinfo=UTC)

COLLECTION_TIERS: dict[str, PolicyTier] = {
    "computers": "electronics",
    "phones": "electronics",
    "tablets": "electronics",
    "audio": "electronics",
    "beauty": "personal_care",
    "pantry": "consumable",
    "accessories": "standard",
    "workspace": "standard",
    "kitchen": "standard",
    "sports": "standard",
    "home": "standard",
    "style": "standard",
    "pets": "standard",
}


@dataclass(frozen=True, slots=True)
class PolicyVersionSpec:
    """Top-level thresholds and caps for a specific immutable policy version."""

    version: PolicyVersion
    effective_from_iso: str
    effective_until_iso: str | None
    auto_refund_cap_cents: int
    courtesy_credit_cap_cents: int
    frequent_return_threshold_90d: int
    summary: str


@dataclass(frozen=True, slots=True)
class CollectionReturnRule:
    """Resolved return/exchange rules for a single SKU context under a policy version."""

    version: PolicyVersion
    tier: PolicyTier
    collection: str
    returnable: bool
    window_days: int
    goodwill_days: int
    restocking_fee_bps: int
    exchange_waives_restocking_fee: bool
    sealed_required: bool
    defect_only: bool
    auto_reject_reason: str | None
    fact_id: str
    summary: str


POLICY_SPECS: dict[PolicyVersion, PolicyVersionSpec] = {
    "v1.0": PolicyVersionSpec(
        version="v1.0",
        effective_from_iso="2026-01-01T00:00:00Z",
        effective_until_iso=POLICY_CUTOFF_ISO,
        auto_refund_cap_cents=20_000,
        courtesy_credit_cap_cents=2_500,
        frequent_return_threshold_90d=3,
        summary=(
            "Orders placed before 2026-11-01T00:00:00Z: 30-day standard & electronics returns "
            "(37-day goodwill), 0% restocking fee, $200.00 auto-refund cap, 14-day defect-only pantry."
        ),
    ),
    "v2.0": PolicyVersionSpec(
        version="v2.0",
        effective_from_iso=POLICY_CUTOFF_ISO,
        effective_until_iso=None,
        auto_refund_cap_cents=15_000,
        courtesy_credit_cap_cents=2_500,
        frequent_return_threshold_90d=3,
        summary=(
            "Orders placed on/after 2026-11-01T00:00:00Z: 15-day non-defective electronics window "
            "(22-day goodwill; 30d/37d for defects), 10% opened electronics fee waived on Smart Exchange, "
            "$150.00 auto-refund cap, 7-day defect-only pantry."
        ),
    ),
}


def parse_utc_iso(timestamp_iso: str) -> datetime:
    """Parse an ISO-8601 timestamp with explicit timezone into UTC."""
    normalized = timestamp_iso.strip()
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    dt = datetime.fromisoformat(normalized)
    if dt.tzinfo is None:
        raise ValueError(f"Timestamp must be timezone-aware UTC ISO-8601: {timestamp_iso!r}")
    return dt.astimezone(UTC)


def resolve_policy_version(created_at_iso: str) -> PolicyVersion:
    """Resolve immutable policy version from order creation UTC timestamp."""
    dt = parse_utc_iso(created_at_iso)
    return "v1.0" if dt < _POLICY_CUTOFF_DT else "v2.0"


def policy_spec(version: str) -> PolicyVersionSpec:
    """Return the immutable PolicyVersionSpec for 'v1.0' or 'v2.0'."""
    if version not in POLICY_SPECS:
        raise ValueError(f"Unknown policy version: {version!r}")
    return POLICY_SPECS[version]


policy_for = policy_spec


def _is_gift_card(tags: Sequence[str], kind: str) -> bool:
    if kind.strip().lower().replace("-", "_") == "gift_card":
        return True
    return any(tag.strip().lower().replace("-", "_") == "gift_card" for tag in tags)


def collection_to_tier(
    collection: str,
    tags: Sequence[str] = (),
    kind: str = "",
) -> PolicyTier:
    """Map any of the 13 Sightcart collections (plus gift-card tags/kind) to a policy tier."""
    if collection not in COLLECTION_TIERS:
        raise ValueError(f"Unknown collection: {collection!r}")
    if _is_gift_card(tags, kind):
        return "gift_card"
    return COLLECTION_TIERS[collection]


def rule_for_item(
    version: str,
    collection: str,
    *,
    opened: bool,
    is_defect: bool,
    tags: Sequence[str] = (),
    kind: str = "",
) -> CollectionReturnRule:
    """Compute exact return eligibility, window, goodwill, and restocking fee for an item."""
    spec = policy_spec(version)
    tier = collection_to_tier(collection, tags=tags, kind=kind)
    v = spec.version

    if tier == "gift_card":
        return CollectionReturnRule(
            version=v,
            tier=tier,
            collection=collection,
            returnable=False,
            window_days=0,
            goodwill_days=0,
            restocking_fee_bps=0,
            exchange_waives_restocking_fee=False,
            sealed_required=False,
            defect_only=False,
            auto_reject_reason="non_returnable_gift_card",
            fact_id=f"{v}.gift_card",
            summary="Gift cards are always non-returnable and non-refundable.",
        )

    if tier == "personal_care":
        return CollectionReturnRule(
            version=v,
            tier=tier,
            collection=collection,
            returnable=not opened,
            window_days=30,
            goodwill_days=30,
            restocking_fee_bps=0,
            exchange_waives_restocking_fee=False,
            sealed_required=True,
            defect_only=False,
            auto_reject_reason="opened_personal_care" if opened else None,
            fact_id=f"{v}.personal_care",
            summary="Beauty & personal care items must be unopened and sealed within 30 days.",
        )

    if tier == "consumable":
        window = 14 if v == "v1.0" else 7
        return CollectionReturnRule(
            version=v,
            tier=tier,
            collection=collection,
            returnable=is_defect,
            window_days=window,
            goodwill_days=window,
            restocking_fee_bps=0,
            exchange_waives_restocking_fee=False,
            sealed_required=False,
            defect_only=True,
            auto_reject_reason=None if is_defect else "non_defective_consumable",
            fact_id=f"{v}.consumable",
            summary=(
                f"Pantry & consumable items are returnable within {window} days "
                "only when defective or damaged in transit."
            ),
        )

    if tier == "electronics":
        if v == "v1.0":
            return CollectionReturnRule(
                version=v,
                tier=tier,
                collection=collection,
                returnable=True,
                window_days=30,
                goodwill_days=37,
                restocking_fee_bps=0,
                exchange_waives_restocking_fee=False,
                sealed_required=False,
                defect_only=False,
                auto_reject_reason=None,
                fact_id="v1.0.electronics",
                summary="Electronics ordered under v1.0 have a 30-day return window (0% restocking fee).",
            )
        if is_defect:
            return CollectionReturnRule(
                version=v,
                tier=tier,
                collection=collection,
                returnable=True,
                window_days=30,
                goodwill_days=37,
                restocking_fee_bps=0,
                exchange_waives_restocking_fee=True,
                sealed_required=False,
                defect_only=False,
                auto_reject_reason=None,
                fact_id="v2.0.electronics.defect",
                summary=(
                    "Defective electronics under v2.0 qualify for a 30-day window "
                    "(37-day goodwill) with 0% restocking fee."
                ),
            )
        fee_bps = 1000 if opened else 0
        return CollectionReturnRule(
            version=v,
            tier=tier,
            collection=collection,
            returnable=True,
            window_days=15,
            goodwill_days=22,
            restocking_fee_bps=fee_bps,
            exchange_waives_restocking_fee=True,
            sealed_required=False,
            defect_only=False,
            auto_reject_reason=None,
            fact_id="v2.0.electronics.standard",
            summary=(
                "Non-defective electronics under v2.0 have a 15-day return window (22-day goodwill); "
                "opened cash returns incur a 10% (1000 bps) restocking fee, waived to 0% on Smart Exchange."
            ),
        )

    return CollectionReturnRule(
        version=v,
        tier="standard",
        collection=collection,
        returnable=True,
        window_days=30,
        goodwill_days=37,
        restocking_fee_bps=0,
        exchange_waives_restocking_fee=False,
        sealed_required=False,
        defect_only=False,
        auto_reject_reason=None,
        fact_id=f"{v}.standard",
        summary="Standard collection items include a 30-day return window (37-day goodwill) with 0% fee.",
    )


rule_for_collection = rule_for_item


def product_policy_badge(
    collection: str,
    *,
    active_version: str = ACTIVE_POLICY_VERSION,
    tags: Sequence[str] = (),
    kind: str = "",
) -> dict[str, object]:
    """Summarize return rules for storefront PDP display."""
    spec = policy_spec(active_version)
    sealed_rule = rule_for_item(spec.version, collection, opened=False, is_defect=False, tags=tags, kind=kind)
    opened_rule = rule_for_item(spec.version, collection, opened=True, is_defect=False, tags=tags, kind=kind)
    defect_rule = rule_for_item(spec.version, collection, opened=True, is_defect=True, tags=tags, kind=kind)

    if sealed_rule.tier == "gift_card":
        label = "Non-returnable"
        details = sealed_rule.summary
    elif sealed_rule.tier == "personal_care":
        label = f"{sealed_rule.window_days}-day sealed returns"
        details = "Eligible within 30 days if unopened and factory-sealed; opened items are non-returnable."
    elif sealed_rule.tier == "consumable":
        label = f"{defect_rule.window_days}-day defect-only"
        details = (
            f"Pantry consumables are eligible within {defect_rule.window_days} days only if defective "
            "or damaged in transit."
        )
    elif sealed_rule.tier == "electronics" and spec.version == "v2.0":
        label = f"{opened_rule.window_days}-day returns · 10% open-box fee waived on Smart Exchange"
        details = (
            "15-day return window (30 days for verified defects). Opened non-defective cash returns "
            "incur a 10% fee, waived to 0% when choosing a Smart Exchange."
        )
    else:
        label = f"{opened_rule.window_days}-day returns"
        details = opened_rule.summary

    return {
        "policy_version": spec.version,
        "tier": sealed_rule.tier,
        "collection": collection,
        "returnable": sealed_rule.returnable or defect_rule.returnable,
        "window_days": (
            defect_rule.window_days if sealed_rule.tier == "consumable" else sealed_rule.window_days
        ),
        "goodwill_days": (
            defect_rule.goodwill_days if sealed_rule.tier == "consumable" else sealed_rule.goodwill_days
        ),
        "opened_restocking_fee_bps": opened_rule.restocking_fee_bps,
        "exchange_waives_restocking_fee": opened_rule.exchange_waives_restocking_fee,
        "sealed_required": sealed_rule.sealed_required,
        "defect_only": sealed_rule.defect_only,
        "auto_refund_cap_cents": spec.auto_refund_cap_cents,
        "badge_label": label,
        "details": details,
    }


def authoritative_facts(version: str, collection: str | None = None) -> dict[str, object]:
    """Return structured authoritative policy facts for Copilot grounding and verification."""
    spec = policy_spec(version)
    facts: dict[str, object] = {
        "policy_version": spec.version,
        "effective_from_iso": spec.effective_from_iso,
        "effective_until_iso": spec.effective_until_iso,
        "auto_refund_cap_cents": spec.auto_refund_cap_cents,
        "courtesy_credit_cap_cents": spec.courtesy_credit_cap_cents,
        "frequent_return_threshold_90d": spec.frequent_return_threshold_90d,
    }
    if collection is not None:
        facts["collection_badge"] = product_policy_badge(collection, active_version=spec.version)
    return facts

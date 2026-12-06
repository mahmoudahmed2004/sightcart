"""Tests for immutable v1.0 / v2.0 13-collection policy catalog."""

import pytest

from policy_catalog import (
    POLICY_CUTOFF_ISO,
    collection_to_tier,
    policy_spec,
    product_policy_badge,
    resolve_policy_version,
    rule_for_item,
)
from vendor.product_reranker.store import COLLECTIONS


def test_all_13_collections_map_to_explicit_tiers():
    assert len(COLLECTIONS) == 13
    tiers = {c: collection_to_tier(c) for c in COLLECTIONS}
    assert set(tiers) == set(COLLECTIONS)
    for elec in ("computers", "phones", "tablets", "audio"):
        assert tiers[elec] == "electronics"
    assert tiers["beauty"] == "personal_care"
    assert tiers["pantry"] == "consumable"
    for std in ("accessories", "workspace", "kitchen", "sports", "home", "style", "pets"):
        assert tiers[std] == "standard"
    assert collection_to_tier("accessories", tags=["gift_card"], kind="gift-card") == "gift_card"
    assert collection_to_tier("home", tags=["Gift-Card"]) == "gift_card"


def test_unknown_collection_raises():
    with pytest.raises(ValueError, match="Unknown collection"):
        collection_to_tier("nonexistent")


def test_policy_version_effective_date_cutoff():
    assert POLICY_CUTOFF_ISO == "2026-11-01T00:00:00Z"
    assert resolve_policy_version("2026-10-31T23:59:59Z") == "v1.0"
    assert resolve_policy_version("2026-10-31T23:59:59+00:00") == "v1.0"
    assert resolve_policy_version(POLICY_CUTOFF_ISO) == "v2.0"
    assert resolve_policy_version("2026-11-15T12:00:00Z") == "v2.0"


def test_policy_version_caps_and_thresholds():
    v1 = policy_spec("v1.0")
    v2 = policy_spec("v2.0")
    assert v1.auto_refund_cap_cents == 20_000
    assert v2.auto_refund_cap_cents == 15_000
    assert v1.courtesy_credit_cap_cents == 2_500
    assert v2.courtesy_credit_cap_cents == 2_500
    assert v1.frequent_return_threshold_90d == 3
    assert v2.frequent_return_threshold_90d == 3


def test_v1_vs_v2_opened_electronics_fee_and_exchange_waiver():
    r_v1 = rule_for_item("v1.0", "audio", opened=True, is_defect=False)
    r_v2 = rule_for_item("v2.0", "audio", opened=True, is_defect=False)
    r_v2_unopened = rule_for_item("v2.0", "audio", opened=False, is_defect=False)
    r_v2_defect = rule_for_item("v2.0", "audio", opened=True, is_defect=True)

    assert (r_v1.window_days, r_v1.goodwill_days, r_v1.restocking_fee_bps) == (30, 37, 0)
    assert (r_v2.window_days, r_v2.goodwill_days, r_v2.restocking_fee_bps) == (15, 22, 1000)
    assert r_v2.exchange_waives_restocking_fee is True
    assert (r_v2_unopened.window_days, r_v2_unopened.restocking_fee_bps) == (15, 0)
    assert (r_v2_defect.window_days, r_v2_defect.goodwill_days, r_v2_defect.restocking_fee_bps) == (
        30,
        37,
        0,
    )


def test_beauty_pantry_and_gift_card_rules():
    beauty_sealed = rule_for_item("v2.0", "beauty", opened=False, is_defect=False)
    beauty_opened = rule_for_item("v2.0", "beauty", opened=True, is_defect=False)
    assert beauty_sealed.returnable is True
    assert beauty_sealed.window_days == 30
    assert beauty_sealed.sealed_required is True
    assert beauty_opened.returnable is False
    assert beauty_opened.auto_reject_reason == "opened_personal_care"

    pantry_v1_defect = rule_for_item("v1.0", "pantry", opened=True, is_defect=True)
    pantry_v2_defect = rule_for_item("v2.0", "pantry", opened=True, is_defect=True)
    pantry_v2_nondefect = rule_for_item("v2.0", "pantry", opened=False, is_defect=False)
    assert (pantry_v1_defect.returnable, pantry_v1_defect.window_days) == (True, 14)
    assert (pantry_v2_defect.returnable, pantry_v2_defect.window_days) == (True, 7)
    assert pantry_v2_nondefect.returnable is False
    assert pantry_v2_nondefect.auto_reject_reason == "non_defective_consumable"

    gc = rule_for_item("v2.0", "accessories", opened=False, is_defect=False, tags=["gift_card"])
    assert gc.returnable is False
    assert gc.auto_reject_reason == "non_returnable_gift_card"


def test_pdp_badge_summarizes_active_policy():
    badge_beauty = product_policy_badge("beauty")
    assert badge_beauty["policy_version"] == "v2.0"
    assert badge_beauty["window_days"] == 30
    assert badge_beauty["sealed_required"] is True

    badge_audio = product_policy_badge("audio")
    assert badge_audio["policy_version"] == "v2.0"
    assert badge_audio["window_days"] == 15
    assert badge_audio["opened_restocking_fee_bps"] == 1000
    assert badge_audio["exchange_waives_restocking_fee"] is True

    badge_gc = product_policy_badge("accessories", kind="gift-card")
    assert badge_gc["returnable"] is False

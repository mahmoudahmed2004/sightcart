"""Smart Exchange candidate recommendation using live stock, compatibility, and PairRankers.similar."""

from __future__ import annotations

from collections.abc import Mapping

from policy_catalog import rule_for_item
from returns.schemas import ExchangeOption
from vendor.product_reranker.relations import pair_features
from vendor.product_reranker.store import Product, StoreEngine, candidate_filter


def _is_exchange_candidate(
    anchor: Product,
    candidate: Product,
    live_stock: Mapping[int, int],
) -> tuple[bool, str]:
    if candidate.id == anchor.id:
        return False, ""
    if int(live_stock.get(candidate.id, 0)) <= 0:
        return False, ""

    min_price = int(anchor.price_cents * 0.50)
    max_price = int(anchor.price_cents * 1.35)
    if not (min_price <= candidate.price_cents <= max_price):
        return False, ""

    if candidate.kind == anchor.kind:
        return True, f"Direct {anchor.kind.replace('-', ' ')} swap"

    if anchor.device and anchor.device in candidate.compatible_with:
        return True, f"Compatible with {anchor.device}"

    if candidate.device and candidate.device in anchor.compatible_with:
        return True, f"Compatible with {candidate.device}"

    if (
        anchor.collection == candidate.collection
        and anchor.compatible_with
        and candidate.compatible_with
        and set(anchor.compatible_with) & set(candidate.compatible_with)
    ):
        shared = sorted(set(anchor.compatible_with) & set(candidate.compatible_with))[0]
        return True, f"Shared {shared} compatibility"

    return False, ""


def recommend_smart_exchanges(
    store: StoreEngine,
    live_stock: Mapping[int, int],
    anchor_product: Product,
    *,
    policy_version: str = "v2.0",
    opened: bool = False,
    is_defect: bool = False,
    limit: int = 3,
) -> list[ExchangeOption]:
    """Rank top in-stock Smart Exchange options using pair vectors + PairRankers.similar."""
    eligible: list[tuple[Product, str]] = []
    for prod in store.products.values():
        ok, note = _is_exchange_candidate(anchor_product, prod, live_stock)
        if ok:
            eligible.append((prod, note))

    if not eligible:
        return []

    note_by_id = {p.id: note for p, note in eligible}
    candidate_ids = [p.id for p, _ in eligible]

    # Step 1: Retrieve pair-vector cosine similarity from StoreEngine Qdrant under store.lock
    pair_scores: dict[int, float] = {}
    with store.lock:
        try:
            points = store._query_points(
                anchor_product.id,
                using="pair",
                where=candidate_filter(candidate_ids),
                limit=len(candidate_ids),
            )
            for pt in points:
                pair_scores[int(pt.id)] = float(pt.score)
        except Exception:
            pair_scores = {}

    ordered_ids = sorted(
        candidate_ids,
        key=lambda pid: (
            -pair_scores.get(pid, 0.0),
            abs(store.products[pid].price_cents - anchor_product.price_cents),
            pid,
        ),
    )

    # Step 2: Score with PairRankers.similar LightGBM booster under prediction_lock
    booster_scores: dict[int, float] = {}
    if store.relations is not None and len(ordered_ids) >= 1:
        matrix = pair_features(
            anchor_product.pair(),
            [store.products[pid].pair() for pid in ordered_ids],
        )
        with store.prediction_lock:
            preds = store.relations.similar.predict(matrix, num_threads=1)
        for pid, val in zip(ordered_ids, preds, strict=True):
            booster_scores[pid] = float(val)

    # Step 3: Fuse pair cosine rank and PairRankers.similar rank via RRF
    pos_pair = {pid: idx for idx, pid in enumerate(ordered_ids, 1)}
    if booster_scores:
        by_booster = sorted(ordered_ids, key=lambda pid: (-booster_scores[pid], pos_pair[pid]))
        pos_booster = {pid: idx for idx, pid in enumerate(by_booster, 1)}
        final_ids = sorted(
            ordered_ids,
            key=lambda pid: -(1.0 / (4 + pos_pair[pid]) + 1.0 / (4 + pos_booster[pid])),
        )
    else:
        final_ids = ordered_ids

    # Step 4: Compute v2.0 open-box fee waiver savings
    rule = rule_for_item(
        policy_version,
        anchor_product.collection,
        opened=opened,
        is_defect=is_defect,
        tags=anchor_product.tags,
        kind=anchor_product.kind,
    )
    fee_waived_cents = (
        (anchor_product.price_cents * rule.restocking_fee_bps) // 10_000
        if (rule.exchange_waives_restocking_fee and rule.restocking_fee_bps > 0)
        else 0
    )

    options: list[ExchangeOption] = []
    for pid in final_ids[:limit]:
        cand = store.products[pid]
        stock = int(live_stock.get(pid, 0))
        if stock <= 0:
            continue
        delta = cand.price_cents - anchor_product.price_cents
        compat = note_by_id[pid]
        if fee_waived_cents > 0:
            compat = f"{compat} · Waives ${fee_waived_cents / 100:.2f} {policy_version} open-box fee"
        combined_score = round(
            (1.0 / (4 + pos_pair[pid])) + (1.0 / (4 + pos_booster[pid]) if booster_scores else 0.0),
            6,
        )
        options.append(
            ExchangeOption(
                product_id=cand.id,
                slug=cand.slug,
                title=cand.title,
                title_ar=cand.title_ar,
                brand=cand.brand,
                collection=cand.collection,
                kind=cand.kind,
                price_cents=cand.price_cents,
                stock=stock,
                image=cand.image,
                compatibility_note=compat,
                net_delta_cents=delta,
                fee_waived_cents=fee_waived_cents,
                score=combined_score,
            )
        )
    return options


__all__ = ["recommend_smart_exchanges"]

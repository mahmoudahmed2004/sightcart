import re
from io import BytesIO
from pathlib import Path
from threading import Lock
from types import SimpleNamespace

import pytest
from fastapi import UploadFile
from PIL import Image

from vendor.product_reranker.store import StoreEngine, read_catalog

CATALOG_PATH = Path(__file__).resolve().parents[1] / "data/catalog.json"
ARABIC_LETTER = re.compile(r"[\u0621-\u064a]")


@pytest.fixture(scope="module")
def store():
    # Arabic search uses the localized catalog directly and needs no embedding models.
    engine = StoreEngine.__new__(StoreEngine)
    engine.products = {product.id: product for product in read_catalog(CATALOG_PATH)}
    return engine


def test_localization_covers_catalog_and_preserves_phone_model(store):
    assert len(store.products) == 250
    assert all(ARABIC_LETTER.search(product.title_ar or "") for product in store.products.values())
    assert all(ARABIC_LETTER.search(product.description_ar or "") for product in store.products.values())
    phone = store.products[123]
    assert phone.title == "iPhone 13 Pro"
    assert phone.slug == "iphone-13-pro"
    assert "iPhone 13 Pro" in phone.title_ar


@pytest.mark.parametrize(
    ("query", "kind", "expected_ids"),
    [
        ("كرسي جلد بني", "chair", {1001}),
        ("مِصْبَاح طَاوِلَة", "lamp", {47, 1033, 1034, 1036, 1039, 1040, 1043, 1044}),
        ("أباجورة ترابيزة", "lamp", {47, 1033, 1034, 1036, 1039, 1040, 1043, 1044}),
        ("موبايل iPhone ١٣ Pro", "phone", {123}),
        ("iPhone ١٣ Pro", "phone", {123}),
        ("ايفون ١٣ برو", "phone", {123}),
        ("لاب توب", "laptop", {78, 79, 80, 81, 82}),
        ("تابلت سامسونج", "tablet", {160, 161}),
        ("مقلاية", "pan", {52, 68}),
        ("كورة قدم", "soccer-ball", {147}),
    ],
)
def test_arabic_search_ranks_matching_product_first(store, query, kind, expected_ids):
    result = store.search(query)
    assert result[0].kind == kind
    assert result[0].id in expected_ids


def test_arabic_search_respects_collection_and_inventory(store):
    assert store.search("موبايل", "kitchen") == []
    assert [product.id for product in store.search("هاتف", live_stock={124: 3})] == [124]
    assert store.search("لؤلؤة فضائية") == []


def test_arabic_home_search_uses_matching_topic(store):
    collection, products = store.home_search("موبايل iPhone ١٣ Pro")
    assert collection == "phones"
    assert products[0].id == 123


def test_photo_refinement_uses_arabic_query(store, monkeypatch):
    import server

    inventory = {1000: 3, 1001: 3}
    monkeypatch.setattr(server.app.state, "store", store, raising=False)
    monkeypatch.setattr(server.app.state, "commerce", SimpleNamespace(stock=lambda: inventory), raising=False)
    monkeypatch.setattr(server.app.state, "visual_lock", Lock(), raising=False)
    monkeypatch.setattr(
        server.app.state, "visual", SimpleNamespace(search=lambda _photo, _eligible: ([1000, 1001], 1000)),
        raising=False,
    )
    photo = BytesIO()
    Image.new("RGB", (64, 64), "white").save(photo, format="PNG")
    photo.seek(0)

    result = server.visual_search(UploadFile(photo), "كرسي جلد بني")

    assert [product.id for product in result["products"]] == [1001, 1000]
    assert result["products"][0].title_ar == store.products[1001].title_ar
    assert result["same_photo_id"] is None


def test_exchange_option_preserves_arabic_title(store):
    from returns.exchange import recommend_smart_exchanges

    anchor = store.products[47]
    replacement = store.products[1035].model_copy(update={"price_cents": anchor.price_cents})
    exchange_store = SimpleNamespace(
        products={anchor.id: anchor, replacement.id: replacement},
        lock=Lock(),
        relations=None,
        _query_points=lambda *_args, **_kwargs: [],
    )

    [option] = recommend_smart_exchanges(exchange_store, {replacement.id: 1}, anchor)

    assert option.title_ar == replacement.title_ar
    assert option.title == replacement.title

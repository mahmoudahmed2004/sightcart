"""Sightcart's local storefront, retrieval and sandbox commerce API."""
import logging
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path
from threading import Lock, Thread
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field

from commerce import Commerce
from vendor.product_reranker.model import Ranker
from vendor.product_reranker.relations import PairRankers
from vendor.product_reranker.store import COLLECTIONS, StoreEngine
from vendor.product_reranker.store_web import StoreOptions, store_router
from visual import MAX_BYTES, VisualIndex, decode_photo

ROOT = Path(__file__).resolve().parent
ASSETS = ROOT / "artifacts"
WEB = ROOT / "web"
logger = logging.getLogger(__name__)


def prepare_visual(index):
    try:
        index.warm()
    except Exception:
        logger.exception("Visual warm-up failed")


@asynccontextmanager
async def lifespan(app):
    engine = StoreEngine(ROOT / "data/catalog.json", ASSETS / "text-index", ASSETS / "text-models",
                         Ranker.load(ROOT / "models"), Lock(), PairRankers.load(ROOT / "models"))
    try:
        for product in engine.products.values():
            product.image = f"/catalog-images/{product.id}.webp"
            product.images = [product.image]
        app.state.store = engine
        app.state.commerce = Commerce(Path(os.environ.get("SIGHTCART_DB", ASSETS / "store.sqlite3")), engine.products)
        app.state.visual = None
        app.state.visual_lock = Lock()
        if (ASSETS / "product-vectors.npz").is_file():
            index = VisualIndex(ASSETS)
            if set(index.ids) == set(engine.products):
                app.state.visual = index
                Thread(target=prepare_visual, args=(index,), daemon=True, name="sightcart-visual-warmup").start()
        yield
    finally:
        engine.close()


app = FastAPI(title="Sightcart", lifespan=lifespan)
options = StoreOptions(WEB)
app.include_router(store_router(options))
app.mount("/assets", StaticFiles(directory=WEB), name="assets")
app.mount("/catalog-images", StaticFiles(directory=ASSETS / "catalog-images", check_dir=False), name="catalog")


@app.middleware("http")
async def assign_guest(request: Request, call_next):
    if not request.url.path.startswith("/api/"):
        return await call_next(request)
    cookie = request.cookies.get("sightcart_guest", "")
    is_new = re.fullmatch(r"[0-9a-f]{32}", cookie) is None
    request.state.owner = uuid4().hex if is_new else cookie
    response = await call_next(request)
    if is_new:
        response.set_cookie("sightcart_guest", request.state.owner, max_age=86400 * 7,
                            httponly=True, samesite="lax", secure=request.url.scheme == "https")
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/", include_in_schema=False)
def index():
    return FileResponse(WEB / "index.html")


@app.get("/style.css", include_in_schema=False)
def stylesheet():
    return FileResponse(WEB / "style.css")


@app.get("/app.js", include_in_schema=False)
def javascript():
    return FileResponse(WEB / "app.js")


@app.get("/api/health")
def health():
    return {"status": "ok", "sandbox": True, "catalog_count": len(app.state.store.products),
            "image_search": app.state.visual is not None,
            "image_model_warm": app.state.visual is not None and app.state.visual.encoder is not None,
            "image_adapter": app.state.visual is not None and app.state.visual.weights is not None}


@app.post("/api/store/visual-search")
def visual_search(image: Annotated[UploadFile, File()], q: Annotated[str, Form(max_length=160)] = "",
                  collection: Annotated[str, Form(max_length=30)] = ""):
    if collection and collection not in COLLECTIONS:
        raise HTTPException(422, "Unknown collection.")
    content = image.file.read(MAX_BYTES + 1)
    if len(content) > MAX_BYTES:
        raise HTTPException(413, "Choose an image under 8 MiB.")
    try:
        photo = decode_photo(content)
    except (ValueError, UnidentifiedImageError, Image.DecompressionBombError, OSError) as exc:
        raise HTTPException(422, "Choose a valid JPEG, PNG or WebP under 16 megapixels.") from exc
    with app.state.visual_lock:
        if app.state.visual is None:
            if not (ASSETS / "product-vectors.npz").is_file():
                raise HTTPException(503, "The visual index is being prepared. Search by text in the meantime.")
            candidate = VisualIndex(ASSETS)
            if set(candidate.ids) != set(app.state.store.products):
                raise HTTPException(503, "The image index needs to be refreshed for this catalog.")
            app.state.visual = candidate
    store = app.state.store
    stock = app.state.commerce.stock()
    eligible = {p.id for p in store.catalog(collection) if stock.get(p.id, 0) > 0}
    ids, same_photo = app.state.visual.search(photo, eligible)
    if q.strip():
        ranks = {p.id: i for i, p in enumerate(store.search(q, collection, strategy="reranked"), 1)}
        visual = {product_id: i for i, product_id in enumerate(ids, 1)}
        ids.sort(key=lambda product_id: 1 / (60 + visual[product_id])
                 + (1 / (60 + ranks[product_id]) if product_id in ranks else 0), reverse=True)
        same_photo = None
    elif same_photo is not None:
        ids.remove(same_photo)
        ids.insert(0, same_photo)
    return {"products": [store.products[i].model_copy(update={"stock": stock[i]}) for i in ids[:36]],
            "same_photo_id": same_photo}


class CartItem(BaseModel):
    product_id: int = Field(gt=0)
    quantity: int = Field(ge=0, le=99)


class Checkout(BaseModel):
    request_id: str = Field(min_length=8, max_length=100, pattern=r"^[a-zA-Z0-9_-]+$")
    expected_total_cents: int = Field(ge=0)


@app.get("/api/cart")
def cart(request: Request):
    return app.state.commerce.cart(request.state.owner)


@app.post("/api/cart/items")
def set_item(request: Request, item: CartItem):
    return app.state.commerce.cart(request.state.owner, (item.product_id, item.quantity))


@app.post("/api/checkout")
def checkout(request: Request, checkout: Checkout):
    return app.state.commerce.checkout(request.state.owner, checkout.request_id, checkout.expected_total_cents)


@app.get("/api/orders")
def orders(request: Request):
    return app.state.commerce.orders(request.state.owner)


@app.get("/api/orders/{order_id}")
def order(request: Request, order_id: str):
    return app.state.commerce.orders(request.state.owner, order_id)


@app.post("/api/orders/{order_id}/{action}")
def order_action(request: Request, order_id: str, action: Literal["pay", "cancel", "refund"]):
    return app.state.commerce.orders(request.state.owner, order_id, action)

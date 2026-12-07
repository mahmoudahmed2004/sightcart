"""Sightcart's local storefront, retrieval and sandbox commerce API."""

from __future__ import annotations

import logging
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path
from threading import Lock, Thread
from typing import Annotated, Any, Literal

from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field

from ai.copilot import CopilotService
from ai.corpus import build_knowledge_corpus
from ai.knowledge_index import KnowledgeIndex
from ai.llm_router import LLMRouter
from ai.routes import ai_router
from ai.security_gate import SecurityGate
from ai.telemetry import PrincipalRateLimiter, TelemetryService
from auth import IdentityService, Principal, auth_middleware_handler, auth_router
from commerce import Commerce
from demo_seed import seed_demo_accounts
from returns.evidence import EvidenceVault, check_content_length_pre_multipart
from returns.routes import ops_router, returns_router
from returns.runtime import ReturnsRuntime
from vendor.product_reranker.model import Ranker
from vendor.product_reranker.relations import PairRankers
from vendor.product_reranker.store import COLLECTIONS, StoreEngine
from vendor.product_reranker.store_web import StoreOptions, store_router
from visual import MAX_BYTES, VisualIndex, decode_photo

ROOT = Path(__file__).resolve().parent
ASSETS = ROOT / "artifacts"
WEB = ROOT / "web"
logger = logging.getLogger(__name__)


def discover_local_gallery(product_id: int, images_dir: Path) -> list[str]:
    """Return local /catalog-images/{id}.webp and sorted /catalog-images/{id}-{n}.webp URLs."""
    urls = [f"/catalog-images/{product_id}.webp"]
    if not images_dir.is_dir():
        return urls
    pattern = re.compile(rf"^{product_id}-(\d+)\.webp$")
    extras: list[tuple[int, str]] = []
    for entry in images_dir.iterdir():
        if not entry.is_file():
            continue
        match = pattern.match(entry.name)
        if match:
            idx = int(match.group(1))
            if idx >= 2:
                extras.append((idx, f"/catalog-images/{entry.name}"))
    extras.sort(key=lambda pair: pair[0])
    urls.extend(url for _, url in extras)
    return urls


def prepare_visual(index):
    try:
        index.warm()
    except Exception:
        logger.exception("Visual warm-up failed")


@asynccontextmanager
async def lifespan(app: FastAPI):
    engine = StoreEngine(
        ROOT / "data/catalog.json",
        ASSETS / "text-index",
        ASSETS / "text-models",
        Ranker.load(ROOT / "models"),
        Lock(),
        PairRankers.load(ROOT / "models"),
    )
    knowledge_index: KnowledgeIndex | None = None
    returns_runtime: ReturnsRuntime | None = None
    try:
        images_dir = ASSETS / "catalog-images"
        for product in engine.products.values():
            gallery = discover_local_gallery(product.id, images_dir)
            product.image = gallery[0]
            product.images = gallery
        db_path = Path(os.environ.get("SIGHTCART_DB", ASSETS / "store.sqlite3"))
        commerce = Commerce(db_path, engine.products)
        identity = IdentityService(commerce)
        if identity.demo_mode:
            seed_demo_accounts(commerce)

        knowledge_dir = Path(
            os.environ.get("SIGHTCART_KNOWLEDGE_INDEX_DIR", ASSETS / "knowledge-index")
        )
        knowledge_index = KnowledgeIndex(
            knowledge_dir,
            ASSETS / "text-models" / "flashrank",
            engine,
        )
        knowledge_index.ensure_indexed(
            build_knowledge_corpus(ROOT / "data/catalog.json", ROOT / "data/policies")
        )
        security_gate = SecurityGate()
        copilot = CopilotService(knowledge_index, LLMRouter(), security_gate)

        default_ckpt = (
            db_path.with_name("returns-checkpoints.sqlite3")
            if "SIGHTCART_DB" in os.environ
            else ASSETS / "returns-checkpoints.sqlite3"
        )
        ckpt_path = Path(os.environ.get("SIGHTCART_RETURNS_CKPT_DB", default_ckpt))
        default_vault = (
            db_path.parent / "evidence-vault"
            if "SIGHTCART_DB" in os.environ
            else ASSETS / "evidence-vault"
        )
        vault_dir = Path(os.environ.get("SIGHTCART_EVIDENCE_DIR", default_vault))
        evidence_vault = EvidenceVault(vault_dir)
        returns_runtime = ReturnsRuntime(ckpt_path, commerce, engine, security_gate)

        app.state.assets_dir = ASSETS
        app.state.store = engine
        app.state.commerce = commerce
        app.state.identity = identity
        app.state.knowledge_index = knowledge_index
        app.state.security_gate = security_gate
        app.state.copilot = copilot
        app.state.evidence_vault = evidence_vault
        app.state.returns_runtime = returns_runtime
        app.state.telemetry = TelemetryService()
        app.state.ai_rate_limiter = PrincipalRateLimiter()
        app.state.visual = None
        app.state.visual_lock = Lock()
        eager_vision = os.environ.get("SIGHTCART_EAGER_VISION", "1") != "0"
        if eager_vision and (ASSETS / "product-vectors.npz").is_file():
            index = VisualIndex(ASSETS)
            if set(index.ids) == set(engine.products):
                app.state.visual = index
                Thread(
                    target=prepare_visual,
                    args=(index,),
                    daemon=True,
                    name="sightcart-visual-warmup",
                ).start()
        yield
    finally:
        if returns_runtime is not None:
            returns_runtime.close()
        if knowledge_index is not None:
            knowledge_index.close()
        engine.close()


app = FastAPI(title="Sightcart", lifespan=lifespan)
options = StoreOptions(WEB)
app.include_router(store_router(options))
app.include_router(auth_router())
app.include_router(ai_router())
app.include_router(returns_router())
app.include_router(ops_router())
app.mount("/assets", StaticFiles(directory=WEB), name="assets")
app.mount(
    "/catalog-images",
    StaticFiles(directory=ASSETS / "catalog-images", check_dir=False),
    name="catalog",
)


@app.middleware("http")
async def auth_and_csrf_middleware(request: Request, call_next):
    if request.method == "POST" and (
        request.url.path == "/api/store/visual-search"
        or (
            request.url.path.startswith("/api/returns/cases/")
            and request.url.path.endswith("/evidence")
        )
    ):
        try:
            check_content_length_pre_multipart(request, max_bytes=MAX_BYTES)
        except HTTPException as exc:
            from fastapi.responses import JSONResponse

            resp = JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
            resp.headers["Cache-Control"] = "no-store"
            return resp

    identity: IdentityService = request.app.state.identity
    return await auth_middleware_handler(request, call_next, identity)


@app.get("/", include_in_schema=False)
def index():
    return FileResponse(WEB / "index.html")


@app.get("/ops", include_in_schema=False)
def ops_redirect():
    return RedirectResponse("/?view=ops")


@app.get("/style.css", include_in_schema=False)
def stylesheet():
    return FileResponse(WEB / "style.css")


@app.get("/app.js", include_in_schema=False)
def javascript():
    return FileResponse(WEB / "app.js")


@app.get("/api/health")
def health():
    return {
        "status": "ok",
        "sandbox": True,
        "catalog_count": len(app.state.store.products),
        "image_search": app.state.visual is not None,
        "image_model_warm": app.state.visual is not None and app.state.visual.encoder is not None,
        "image_adapter": app.state.visual is not None and app.state.visual.weights is not None,
        "demo_mode": app.state.identity.demo_mode,
        "journal_mode": app.state.commerce.journal_mode,
    }


@app.post("/api/store/visual-search")
def visual_search(
    image: Annotated[UploadFile, File()],
    q: Annotated[str, Form(max_length=160)] = "",
    collection: Annotated[str, Form(max_length=30)] = "",
):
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
                raise HTTPException(
                    503, "The visual index is being prepared. Search by text in the meantime."
                )
            candidate = VisualIndex(ASSETS)
            if set(candidate.ids) != set(app.state.store.products):
                raise HTTPException(503, "The image index needs to be refreshed for this catalog.")
            app.state.visual = candidate
    store = app.state.store
    stock = app.state.commerce.stock()
    eligible = {p.id for p in store.catalog(collection) if stock.get(p.id, 0) > 0}
    ids, same_photo = app.state.visual.search(photo, eligible)
    if q.strip():
        ranks = {
            p.id: i
            for i, p in enumerate(
                store.search(q, collection, strategy="reranked", live_stock=stock),
                1,
            )
        }
        visual = {product_id: i for i, product_id in enumerate(ids, 1)}
        ids.sort(
            key=lambda product_id: 1 / (60 + visual[product_id])
            + (1 / (60 + ranks[product_id]) if product_id in ranks else 0),
            reverse=True,
        )
        same_photo = None
    elif same_photo is not None:
        ids.remove(same_photo)
        ids.insert(0, same_photo)
    return {
        "products": [store.products[i].model_copy(update={"stock": stock[i]}) for i in ids[:36]],
        "same_photo_id": same_photo,
    }


class CartItem(BaseModel):
    product_id: int = Field(gt=0)
    quantity: int = Field(ge=0, le=99)


class Checkout(BaseModel):
    request_id: str = Field(min_length=8, max_length=100, pattern=r"^[a-zA-Z0-9_-]+$")
    expected_total_cents: int = Field(ge=0)
    checkout_scope: str | None = Field(default=None, max_length=120)
    shipping_address: dict[str, Any] | None = None


class SimulateFulfillmentRequest(BaseModel):
    stage: Literal["ship", "deliver"]


class ProfileUpdateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class AddressCreateRequest(BaseModel):
    label: str = Field(min_length=1, max_length=60)
    recipient_name: str = Field(min_length=1, max_length=120)
    street_address: str = Field(min_length=1, max_length=200)
    city: str = Field(min_length=1, max_length=100)
    region: str = Field(default="", max_length=100)
    postal_code: str = Field(min_length=1, max_length=32)
    country: str = Field(default="US", min_length=2, max_length=60)
    is_default: bool = False


class AddressPatchRequest(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=60)
    recipient_name: str | None = Field(default=None, min_length=1, max_length=120)
    street_address: str | None = Field(default=None, min_length=1, max_length=200)
    city: str | None = Field(default=None, min_length=1, max_length=100)
    region: str | None = Field(default=None, max_length=100)
    postal_code: str | None = Field(default=None, min_length=1, max_length=32)
    country: str | None = Field(default=None, min_length=2, max_length=60)
    is_default: bool | None = None


class PaymentMethodCreateRequest(BaseModel):
    brand: str = Field(min_length=1, max_length=40)
    last4: str = Field(pattern=r"^\d{4}$")
    exp_month: int = Field(ge=1, le=12)
    exp_year: int = Field(ge=2024, le=2100)
    status: Literal["active", "expired"] = "active"
    is_default: bool = False


class PaymentMethodPatchRequest(BaseModel):
    status: Literal["active", "expired"] | None = None
    is_default: bool | None = None


@app.get("/api/cart")
def cart(principal: Annotated[Principal, Depends(IdentityService.require_principal)]):
    return app.state.commerce.cart(principal.owner)


@app.post("/api/cart/items")
def set_item(
    item: CartItem,
    principal: Annotated[Principal, Depends(IdentityService.require_principal)],
):
    return app.state.commerce.cart(principal.owner, (item.product_id, item.quantity))


@app.post("/api/checkout")
def checkout(
    body: Checkout,
    principal: Annotated[Principal, Depends(IdentityService.require_principal)],
):
    return app.state.commerce.checkout(
        principal.owner,
        body.request_id,
        body.expected_total_cents,
        checkout_scope=body.checkout_scope,
        shipping_address=body.shipping_address,
    )


@app.get("/api/orders")
def orders(principal: Annotated[Principal, Depends(IdentityService.require_principal)]):
    return app.state.commerce.orders(principal.owner)


@app.get("/api/orders/{order_id}")
def order(
    order_id: str,
    principal: Annotated[Principal, Depends(IdentityService.require_principal)],
):
    return app.state.commerce.orders(principal.owner, order_id)


@app.post("/api/orders/{order_id}/simulate-fulfillment")
def simulate_fulfillment(
    order_id: str,
    body: SimulateFulfillmentRequest,
    principal: Annotated[Principal, Depends(IdentityService.require_principal)],
):
    if not app.state.identity.demo_mode:
        raise HTTPException(404, "Sandbox fulfillment controls are disabled.")
    return app.state.commerce.simulate_fulfillment(principal.owner, order_id, body.stage)


@app.post("/api/orders/{order_id}/{action}")
def order_action(
    order_id: str,
    action: Literal["pay", "cancel", "refund"],
    principal: Annotated[Principal, Depends(IdentityService.require_principal)],
):
    return app.state.commerce.orders(principal.owner, order_id, action)


@app.get("/api/profile")
def get_profile(principal: Annotated[Principal, Depends(IdentityService.require_customer)]):
    profile = app.state.commerce.get_profile(principal.user_id)
    profile["orders"] = app.state.commerce.orders(principal.owner)
    return profile


@app.patch("/api/profile")
def patch_profile(
    body: ProfileUpdateRequest,
    principal: Annotated[Principal, Depends(IdentityService.require_customer)],
):
    return app.state.commerce.update_profile(principal.user_id, name=body.name)


@app.get("/api/profile/addresses")
def list_addresses(principal: Annotated[Principal, Depends(IdentityService.require_customer)]):
    return {"addresses": app.state.commerce.get_profile(principal.user_id)["addresses"]}


@app.post("/api/profile/addresses")
def create_address(
    body: AddressCreateRequest,
    principal: Annotated[Principal, Depends(IdentityService.require_customer)],
):
    return app.state.commerce.create_address(principal.user_id, body.model_dump())


@app.patch("/api/profile/addresses/{address_id}")
def update_address(
    address_id: str,
    body: AddressPatchRequest,
    principal: Annotated[Principal, Depends(IdentityService.require_customer)],
):
    return app.state.commerce.update_address(
        principal.user_id,
        address_id,
        body.model_dump(exclude_unset=True),
    )


@app.delete("/api/profile/addresses/{address_id}")
def delete_address(
    address_id: str,
    principal: Annotated[Principal, Depends(IdentityService.require_customer)],
):
    return app.state.commerce.delete_address(principal.user_id, address_id)


@app.get("/api/profile/payment-methods")
def list_payment_methods(principal: Annotated[Principal, Depends(IdentityService.require_customer)]):
    return {"payment_methods": app.state.commerce.get_profile(principal.user_id)["payment_methods"]}


@app.post("/api/profile/payment-methods")
def create_payment_method(
    body: PaymentMethodCreateRequest,
    principal: Annotated[Principal, Depends(IdentityService.require_customer)],
):
    return app.state.commerce.create_payment_method(principal.user_id, body.model_dump())


@app.patch("/api/profile/payment-methods/{method_id}")
def update_payment_method(
    method_id: str,
    body: PaymentMethodPatchRequest,
    principal: Annotated[Principal, Depends(IdentityService.require_customer)],
):
    return app.state.commerce.update_payment_method(
        principal.user_id,
        method_id,
        body.model_dump(exclude_unset=True),
    )

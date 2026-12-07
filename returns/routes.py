"""FastAPI routers for /api/returns/* (customer + vault) and /api/ops/* (ops_reviewer)."""

from __future__ import annotations

from pathlib import Path
from typing import Annotated, Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse
from PIL import Image, UnidentifiedImageError

from auth import IdentityService, Principal
from returns.evidence import EvidenceVault, check_content_length_pre_multipart, read_bounded_upload
from returns.exchange import recommend_smart_exchanges
from returns.policy_engine import DEFECT_REASONS
from returns.runtime import ReturnsRuntime
from returns.schemas import (
    ConflictError,
    DomainError,
    NotFoundError,
    OpsDecisionRequest,
    OpsReceiveRequest,
    PolicyValidationError,
    ReturnTurnRequest,
    RuntimeUnavailableError,
)
from visual import MAX_BYTES, VisualIndex


def _map_domain_error(exc: DomainError) -> HTTPException:
    if isinstance(exc, NotFoundError):
        return HTTPException(404, {"code": exc.code or "not_found", "message": str(exc)})
    if isinstance(exc, ConflictError):
        return HTTPException(409, {"code": exc.code or "conflict", "message": str(exc)})
    if isinstance(exc, PolicyValidationError):
        if exc.code == "prompt_injection_detected":
            return HTTPException(
                400,
                {
                    "code": exc.code,
                    "message": str(exc),
                    **exc.details,
                },
            )
        if exc.code == "forbidden":
            return HTTPException(403, {"code": exc.code, "message": str(exc)})
        return HTTPException(
            422,
            {"code": exc.code or "validation_error", "message": str(exc), **exc.details},
        )
    if isinstance(exc, RuntimeUnavailableError):
        return HTTPException(503, {"code": exc.code or "runtime_unavailable", "message": str(exc)})
    return HTTPException(400, {"code": exc.code or "domain_error", "message": str(exc)})


def _get_or_init_visual(request: Request) -> VisualIndex | None:
    visual = getattr(request.app.state, "visual", None)
    if visual is not None:
        return visual
    assets_dir: Path = request.app.state.assets_dir
    vectors_path = assets_dir / "product-vectors.npz"
    if not vectors_path.is_file():
        return None
    with request.app.state.visual_lock:
        visual = getattr(request.app.state, "visual", None)
        if visual is None and vectors_path.is_file():
            try:
                candidate = VisualIndex(assets_dir)
                if set(candidate.ids) == set(request.app.state.store.products):
                    request.app.state.visual = candidate
                    visual = candidate
            except Exception:
                return None
    return visual


def returns_router() -> APIRouter:
    """Create authenticated customer /api/returns/* endpoints."""
    router = APIRouter(prefix="/api/returns", tags=["Returns"])

    @router.post("/turn")
    async def returns_turn(
        request: Request,
        body: ReturnTurnRequest,
        principal: Annotated[Principal, Depends(IdentityService.require_customer)],
    ) -> dict[str, Any]:
        runtime: ReturnsRuntime = request.app.state.returns_runtime
        try:
            return await runtime.process_turn(principal, body)
        except DomainError as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/cases")
    def list_returns_cases(
        request: Request,
        principal: Annotated[Principal, Depends(IdentityService.require_customer)],
    ) -> dict[str, Any]:
        cases = request.app.state.commerce.list_return_cases(principal.user_id)
        return {"cases": cases}

    @router.get("/cases/{case_id}")
    def get_returns_case(
        case_id: str,
        request: Request,
        principal: Annotated[Principal, Depends(IdentityService.require_customer)],
    ) -> dict[str, Any]:
        try:
            return request.app.state.commerce.get_return_case(
                case_id,
                caller_user_id=principal.user_id,
                caller_role=principal.role,
            )
        except DomainError as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/exchanges/suggest")
    def suggest_smart_exchanges(
        request: Request,
        principal: Annotated[Principal, Depends(IdentityService.require_customer)],
        order_id: str = Query(..., min_length=1),
        product_id: int = Query(..., gt=0),
        opened: bool = Query(default=False),
        reason: str = Query(default=""),
    ) -> dict[str, Any]:
        commerce = request.app.state.commerce
        store = request.app.state.store
        order = commerce.orders(principal.owner, order_id)
        if not any(int(it["product_id"]) == product_id for it in order.get("order_items", [])):
            raise HTTPException(404, "Item not found in order.")
        anchor = store.products.get(product_id)
        if anchor is None:
            raise HTTPException(404, "Product not found.")
        live_stock = commerce.stock()
        options = recommend_smart_exchanges(
            store,
            live_stock,
            anchor,
            policy_version=order.get("policy_version", "v2.0"),
            opened=opened,
            is_defect=(reason.strip().lower() in DEFECT_REASONS),
            limit=3,
        )
        return {
            "order_id": order_id,
            "policy_version": order.get("policy_version", "v2.0"),
            "options": [opt.model_dump() for opt in options],
        }

    @router.post("/cases/{case_id}/evidence")
    def upload_case_evidence(
        case_id: str,
        request: Request,
        principal: Annotated[Principal, Depends(IdentityService.require_customer)],
        image: Annotated[UploadFile, File()],
        order_id: Annotated[str, Form(min_length=1, max_length=120)],
        purchased_product_id: Annotated[int | None, Form(gt=0)] = None,
    ) -> dict[str, Any]:
        check_content_length_pre_multipart(request, max_bytes=MAX_BYTES)
        commerce = request.app.state.commerce
        vault: EvidenceVault = request.app.state.evidence_vault

        try:
            order = commerce.orders(principal.owner, order_id)
        except HTTPException:
            raise
        order_items = order.get("order_items", [])
        if not order_items:
            raise HTTPException(404, "Order has no line items.")

        if purchased_product_id is None:
            resolved_pid = int(order_items[0]["product_id"])
        else:
            if not any(int(it["product_id"]) == purchased_product_id for it in order_items):
                raise HTTPException(422, "purchased_product_id does not belong to this order.")
            resolved_pid = purchased_product_id

        try:
            commerce.ensure_draft_return_case(case_id, order_id, str(principal.user_id))
        except DomainError as exc:
            raise _map_domain_error(exc) from exc

        try:
            content = read_bounded_upload(image.file, max_bytes=MAX_BYTES)
        except ValueError as exc:
            raise HTTPException(413, str(exc)) from exc

        visual_index = _get_or_init_visual(request)
        try:
            record, triage = vault.save_validated_upload(
                content=content,
                case_id=case_id,
                user_id=str(principal.user_id),
                purchased_product_id=resolved_pid,
                commerce=commerce,
                visual_index=visual_index,
                visual_lock=request.app.state.visual_lock,
            )
        except (ValueError, UnidentifiedImageError, Image.DecompressionBombError, OSError) as exc:
            raise HTTPException(422, "Choose a valid JPEG, PNG or WebP image under 16 megapixels.") from exc
        except DomainError as exc:
            raise _map_domain_error(exc) from exc

        return {
            "evidence": record,
            "visual_triage": triage.model_dump(),
        }

    @router.get("/cases/{case_id}/evidence/{evidence_id}")
    def get_case_evidence_file(
        case_id: str,
        evidence_id: str,
        request: Request,
        principal: Annotated[Principal, Depends(IdentityService.require_customer)],
    ):
        vault: EvidenceVault = request.app.state.evidence_vault
        try:
            path = vault.resolve_authorized_file(
                evidence_id,
                case_id=case_id,
                caller_user_id=str(principal.user_id),
                caller_role=principal.role,
                commerce=request.app.state.commerce,
            )
        except DomainError as exc:
            raise _map_domain_error(exc) from exc

        return FileResponse(
            path,
            media_type="image/webp",
            headers={
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        )

    return router


def ops_router() -> APIRouter:
    """Create ops_reviewer-only /api/ops/* endpoints."""
    router = APIRouter(prefix="/api/ops", tags=["Operations"])

    @router.get("/queue")
    def get_ops_queue(
        request: Request,
        principal: Annotated[Principal, Depends(IdentityService.require_ops_reviewer)],
    ) -> dict[str, Any]:
        store = request.app.state.store
        queue = request.app.state.commerce.list_ops_queue()
        for item in queue:
            sku_preview = None
            prop = (item.get("active_proposal") or {}).get("proposal") or {}
            ev_list = item.get("evidence") or []
            pid = int(ev_list[0]["purchased_product_id"]) if ev_list else None
            if pid is None and prop.get("item_ids"):
                order_snap_items = request.app.state.commerce.get_return_evaluation_context(
                    item["order_id"], item["user_id"]
                )[0]
                if order_snap_items and order_snap_items.items:
                    pid = order_snap_items.items[0].product_id
            if pid is not None and pid in store.products:
                p = store.products[pid]
                sku_preview = {
                    "product_id": p.id,
                    "title": p.title,
                    "title_ar": p.title_ar,
                    "slug": p.slug,
                    "image": p.image,
                    "price_cents": p.price_cents,
                }
            item["purchased_sku"] = sku_preview
            exch_pid = (item.get("active_proposal") or {}).get("exchange_product_id")
            if exch_pid and int(exch_pid) in store.products:
                ep = store.products[int(exch_pid)]
                item["exchange_sku"] = {
                    "product_id": ep.id,
                    "title": ep.title,
                    "title_ar": ep.title_ar,
                    "slug": ep.slug,
                    "image": ep.image,
                    "price_cents": ep.price_cents,
                    "stock": request.app.state.commerce.stock().get(ep.id, 0),
                }
        return {"queue": queue}

    @router.post("/cases/{case_id}/decision")
    async def post_ops_decision(
        case_id: str,
        body: OpsDecisionRequest,
        request: Request,
        principal: Annotated[Principal, Depends(IdentityService.require_ops_reviewer)],
    ) -> dict[str, Any]:
        runtime: ReturnsRuntime = request.app.state.returns_runtime
        try:
            return await runtime.resume_decision(principal, case_id, body)
        except DomainError as exc:
            raise _map_domain_error(exc) from exc

    @router.post("/cases/{case_id}/receive")
    def post_ops_receive(
        case_id: str,
        body: OpsReceiveRequest,
        request: Request,
        principal: Annotated[Principal, Depends(IdentityService.require_ops_reviewer)],
    ) -> dict[str, Any]:
        try:
            return request.app.state.commerce.receive_returned_item(
                case_id, body.disposition, str(principal.user_id)
            )
        except DomainError as exc:
            raise _map_domain_error(exc) from exc

    @router.get("/ledger")
    def get_ops_ledger(
        request: Request,
        principal: Annotated[Principal, Depends(IdentityService.require_ops_reviewer)],
    ) -> dict[str, Any]:
        commerce = request.app.state.commerce
        return {
            "refund_ledger": commerce.list_ledger(),
            "decisions": commerce.list_decisions(),
        }

    @router.get("/damaged-stock")
    def get_ops_damaged_stock(
        request: Request,
        principal: Annotated[Principal, Depends(IdentityService.require_ops_reviewer)],
    ) -> dict[str, Any]:
        return {"damaged_stock": request.app.state.commerce.list_damaged_stock()}

    @router.post("/runtime/reload")
    async def reload_ops_runtime(
        request: Request,
        principal: Annotated[Principal, Depends(IdentityService.require_ops_reviewer)],
    ) -> dict[str, Any]:
        runtime: ReturnsRuntime = request.app.state.returns_runtime
        try:
            return await runtime.reload_runtime()
        except DomainError as exc:
            raise _map_domain_error(exc) from exc

    return router


__all__ = ["ops_router", "returns_router"]

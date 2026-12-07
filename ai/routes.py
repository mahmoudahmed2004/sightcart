"""FastAPI routes for /api/ai/ask and /api/ai/policies."""

from __future__ import annotations

import time
from dataclasses import asdict
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from ai.arabic import Language
from ai.copilot import CopilotService, OrderSnapshot
from ai.security_gate import SecurityGate
from ai.telemetry import PrincipalRateLimiter, TelemetryService
from auth import IdentityService, Principal
from policy_catalog import (
    ACTIVE_POLICY_VERSION,
    COLLECTION_TIERS,
    POLICY_CUTOFF_ISO,
    POLICY_SPECS,
    product_policy_badge,
)


class AskRequest(BaseModel):
    query: str = Field(min_length=1, max_length=2500)
    order_id: str | None = Field(default=None, max_length=120)
    product_slug: str | None = Field(default=None, max_length=160)
    language: Language | None = None
    # Accepted only so client-spoofed overrides on order queries can be explicitly ignored.
    policy_version: str | None = Field(default=None, max_length=20)


def ai_router() -> APIRouter:
    """Create /api/ai/* routes backed by app.state Copilot, SecurityGate, and Commerce."""
    router = APIRouter(prefix="/api/ai", tags=["Copilot AI"])

    @router.get("/policies")
    def get_policies() -> dict[str, Any]:
        return {
            "active_version": ACTIVE_POLICY_VERSION,
            "cutoff_iso": POLICY_CUTOFF_ISO,
            "versions": {k: asdict(v) for k, v in POLICY_SPECS.items()},
            "collections": {
                col: product_policy_badge(col, active_version=ACTIVE_POLICY_VERSION)
                for col in COLLECTION_TIERS
            },
        }

    @router.post("/ask")
    def ask_copilot(
        request: Request,
        body: AskRequest,
        principal: Annotated[Principal, Depends(IdentityService.require_principal)],
    ) -> dict[str, Any]:
        t0 = time.monotonic()
        limiter: PrincipalRateLimiter = request.app.state.ai_rate_limiter
        limiter.check(principal.owner)

        # Resolve order ownership FIRST via Commerce (404 on foreign or missing order).
        resolved_order: OrderSnapshot | None = None
        if body.order_id:
            order = request.app.state.commerce.orders(principal.owner, body.order_id)
            collections = tuple(
                str(item["collection"])
                for item in order.get("order_items", [])
                if item.get("collection")
            )
            resolved_order = OrderSnapshot(
                order_id=str(order["id"]),
                policy_version=order["policy_version"],
                status=str(order["status"]),
                collections=collections,
                created_at_iso=str(order.get("created_at_iso", "")),
                delivered_at_iso=order.get("delivered_at_iso"),
            )

        product = None
        if body.product_slug:
            product = request.app.state.store.by_slug.get(body.product_slug)
            if product is None:
                raise HTTPException(404, "Product not found.")

        security_gate: SecurityGate = request.app.state.security_gate
        telemetry: TelemetryService = request.app.state.telemetry
        sanitized = security_gate.sanitize(body.query, mode="copilot")

        if sanitized.blocked:
            latency_ms = (time.monotonic() - t0) * 1000.0
            telemetry.record_copilot_trace(
                principal_kind=principal.kind,
                principal_owner=principal.owner,
                sanitized_query=sanitized.sanitized_text,
                intent="blocked",
                policy_version_locked=(
                    resolved_order.policy_version if resolved_order is not None else None
                ),
                abstained=True,
                reason_code=sanitized.block_reason or "prompt_injection_detected",
                provider="security_gate",
                security_audit=sanitized.audit_summary,
                citation_count=0,
                latency_ms=latency_ms,
            )
            status = 422 if sanitized.block_reason == "security_gate_error" else 400
            raise HTTPException(
                status,
                {
                    "code": sanitized.block_reason or "prompt_injection_detected",
                    "message": (
                        "SecurityGate failed closed on input validation."
                        if status == 422
                        else (
                            "Your message was blocked by Sightcart SecurityGate "
                            "due to unsafe prompt content."
                        )
                    ),
                    "security": sanitized.audit_summary,
                },
            )

        copilot: CopilotService = request.app.state.copilot
        resp = copilot.ask_sanitized(
            sanitized,
            resolved_order=resolved_order,
            product=product,
            language=body.language,
        )
        latency_ms = (time.monotonic() - t0) * 1000.0
        telemetry.record_copilot_trace(
            principal_kind=principal.kind,
            principal_owner=principal.owner,
            sanitized_query=sanitized.sanitized_text,
            intent=resp.intent,
            policy_version_locked=resp.policy_version_locked,
            abstained=resp.abstained,
            reason_code=resp.reason_code,
            provider=resp.provider,
            security_audit=resp.security,
            citation_count=len(resp.citations),
            latency_ms=latency_ms,
        )
        return {**resp.to_dict(), "display_query": sanitized.sanitized_text}

    return router

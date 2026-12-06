"""Optional redacted Langfuse telemetry and per-principal sliding-window rate limiter."""

from __future__ import annotations

import hashlib
import logging
import os
import time
from collections import defaultdict, deque
from collections.abc import Callable
from threading import Lock
from typing import Any

from fastapi import HTTPException

logger = logging.getLogger(__name__)


class PrincipalRateLimiter:
    """Thread-safe per-principal sliding-window rate limiter."""

    def __init__(
        self,
        *,
        requests_per_minute: int | None = None,
        window_seconds: float = 60.0,
    ) -> None:
        self.requests_per_minute = (
            requests_per_minute
            if requests_per_minute is not None
            else max(1, int(os.environ.get("SIGHTCART_AI_RPM", "30")))
        )
        self.window_seconds = window_seconds
        self._lock = Lock()
        self._buckets: dict[str, deque[float]] = defaultdict(deque)

    def check(self, principal_owner: str) -> None:
        now = time.monotonic()
        cutoff = now - self.window_seconds
        with self._lock:
            q = self._buckets[principal_owner]
            while q and q[0] <= cutoff:
                q.popleft()
            if len(q) >= self.requests_per_minute:
                raise HTTPException(
                    429,
                    {
                        "code": "rate_limit_exceeded",
                        "message": "Too many Copilot requests. Please wait a moment and try again.",
                    },
                )
            q.append(now)


class TelemetryService:
    """Optional redacted Langfuse + sink tracer (never records raw PII or user email/address)."""

    def __init__(self, *, sink: Callable[[dict[str, Any]], None] | None = None) -> None:
        self.sink = sink
        self._langfuse: Any | None = None
        pub = os.environ.get("LANGFUSE_PUBLIC_KEY", "").strip()
        sec = os.environ.get("LANGFUSE_SECRET_KEY", "").strip()
        if pub and sec:
            try:
                from langfuse import Langfuse  # type: ignore[import-not-found]

                self._langfuse = Langfuse(
                    public_key=pub,
                    secret_key=sec,
                    host=os.environ.get("LANGFUSE_HOST", "https://cloud.langfuse.com"),
                )
            except Exception:
                logger.warning("Langfuse configured but unavailable; telemetry stays local.")
                self._langfuse = None

    def record_copilot_trace(
        self,
        *,
        principal_kind: str,
        principal_owner: str,
        sanitized_query: str,
        intent: str,
        policy_version_locked: str | None,
        abstained: bool,
        reason_code: str,
        provider: str,
        security_audit: dict[str, object],
        citation_count: int,
        latency_ms: float,
    ) -> None:
        owner_hash = hashlib.sha256(principal_owner.encode("utf-8")).hexdigest()[:12]
        payload: dict[str, Any] = {
            "event": "copilot_ask",
            "principal_kind": principal_kind,
            "owner_hash": owner_hash,
            "sanitized_query": sanitized_query,
            "intent": intent,
            "policy_version_locked": policy_version_locked,
            "abstained": abstained,
            "reason_code": reason_code,
            "provider": provider,
            "security": dict(security_audit),
            "citation_count": citation_count,
            "latency_ms": round(latency_ms, 2),
        }

        if self.sink is not None:
            try:
                self.sink(payload)
            except Exception:
                logger.exception("Telemetry sink error ignored")

        if self._langfuse is not None:
            try:
                trace = self._langfuse.trace(
                    name="copilot_ask",
                    user_id=owner_hash,
                    input={"query": sanitized_query, "intent": intent},
                    metadata={
                        "policy_version_locked": policy_version_locked,
                        "abstained": abstained,
                        "reason_code": reason_code,
                        "provider": provider,
                        "security": dict(security_audit),
                        "citation_count": citation_count,
                        "latency_ms": round(latency_ms, 2),
                    },
                )
                if hasattr(trace, "update"):
                    trace.update(output={"abstained": abstained, "reason_code": reason_code})
            except Exception:
                logger.warning("Langfuse trace failed; ignoring telemetry error.")

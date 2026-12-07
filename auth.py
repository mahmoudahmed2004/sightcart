"""Authentication, scrypt password hashing, opaque sessions, dual-profile CSRF, and RBAC."""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
from dataclasses import dataclass
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from commerce import Commerce, epoch_to_iso

SESSION_COOKIE = "sightcart_session"
GUEST_COOKIE = "sightcart_guest"
CSRF_HEADER = "X-Sightcart-CSRF"
SESSION_TTL_SECONDS = 7 * 86400

_SCRYPT_N = 16384
_SCRYPT_R = 8
_SCRYPT_P = 1
_SCRYPT_DKLEN = 32

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "testserver", "testclient"})
_PROXY_HEADERS = ("x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded")
_SMOKE_EXEMPT_RE = re.compile(
    r"^/(?:api/cart/items|api/checkout|api/orders/[a-zA-Z0-9_-]+/(?:pay|cancel|refund))$"
)


def hash_password(password: str) -> str:
    """Hash a password with scrypt(n=16384, r=8, p=1, dklen=32) and 16-byte CSPRNG salt."""
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=_SCRYPT_N,
        r=_SCRYPT_R,
        p=_SCRYPT_P,
        dklen=_SCRYPT_DKLEN,
    )
    return f"scrypt${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}${salt.hex()}${digest.hex()}"


def verify_password(password: str, encoded: str) -> bool:
    """Constant-time verification against a stored scrypt password hash."""
    try:
        scheme, n_s, r_s, p_s, salt_hex, digest_hex = encoded.split("$")
        if scheme != "scrypt":
            return False
        n, r, p = int(n_s), int(r_s), int(p_s)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(digest_hex)
    except (ValueError, TypeError):
        return False

    derived = hashlib.scrypt(
        password.encode("utf-8"),
        salt=salt,
        n=n,
        r=r,
        p=p,
        dklen=len(expected),
    )
    return hmac.compare_digest(derived, expected)


def token_digest(raw_token: str) -> str:
    """Compute SHA-256 hex digest of an opaque cookie token."""
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def new_opaque_token() -> str:
    """Generate a high-entropy URL-safe opaque session token."""
    return secrets.token_urlsafe(32)


def compute_csrf_token(session_digest: str, secret: str) -> str:
    """Derive an HMAC-SHA256 CSRF token bound to the session digest."""
    return hmac.new(
        secret.encode("utf-8"),
        session_digest.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


@dataclass(frozen=True, slots=True)
class Principal:
    """Resolved request identity (guest or authenticated account)."""

    kind: Literal["guest", "user"]
    owner: str
    user_id: str | None
    guest_id: str | None
    email: str | None
    name: str | None
    role: Literal["guest", "customer", "ops_reviewer"]
    prior_returns_90d: int
    csrf_token: str
    token_digest: str

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "authenticated": self.kind == "user",
            "kind": self.kind,
            "role": self.role,
            "user": (
                {
                    "user_id": self.user_id,
                    "email": self.email,
                    "name": self.name,
                    "role": self.role,
                    "prior_returns_90d": self.prior_returns_90d,
                }
                if self.kind == "user"
                else None
            ),
            "csrf_token": self.csrf_token,
        }


class IdentityService:
    """Manages scrypt accounts, opaque sessions, atomic guest merge, CSRF, and RBAC."""

    def __init__(
        self,
        commerce: Commerce,
        *,
        demo_mode: bool | None = None,
        csrf_mode: Literal["strict", "smoke_compat"] | None = None,
        guest_csrf_secret: str | None = None,
    ) -> None:
        self.commerce = commerce
        self.demo_mode = (
            demo_mode if demo_mode is not None else os.environ.get("SIGHTCART_DEMO_MODE") == "1"
        )
        if csrf_mode is not None:
            self.csrf_mode = csrf_mode
        else:
            env_csrf = os.environ.get("SIGHTCART_CSRF_MODE", "").strip().lower()
            if env_csrf == "strict":
                self.csrf_mode = "strict"
            elif os.environ.get("SIGHTCART_LOOPBACK_SMOKE_COMPAT") == "1":
                self.csrf_mode = "smoke_compat"
            else:
                self.csrf_mode = "strict"

        self.guest_csrf_secret = guest_csrf_secret or os.environ.get(
            "SIGHTCART_CSRF_SECRET"
        ) or commerce.get_or_create_app_secret(
            "guest_csrf_secret",
            lambda: secrets.token_hex(32),
        )

    def issue_guest_session(self) -> tuple[Principal, str]:
        raw_token = new_opaque_token()
        digest = token_digest(raw_token)
        guest_id = uuid4().hex
        expires_at = self.commerce.now_fn() + SESSION_TTL_SECONDS
        self.commerce.create_guest_session(digest, guest_id, expires_at)
        csrf = compute_csrf_token(digest, self.guest_csrf_secret)
        principal = Principal(
            kind="guest",
            owner=f"guest:{guest_id}",
            user_id=None,
            guest_id=guest_id,
            email=None,
            name=None,
            role="guest",
            prior_returns_90d=0,
            csrf_token=csrf,
            token_digest=digest,
        )
        return principal, raw_token

    def resolve_principal(
        self, request: Request, *, create_guest: bool = True
    ) -> tuple[Principal | None, str | None]:
        """Resolve authenticated or guest principal from request cookies.

        Fails closed with 401 on invalid/expired/revoked sightcart_session,
        and 409 guest_claimed_refresh on claimed sightcart_guest.
        """
        now = self.commerce.now_fn()
        raw_session = request.cookies.get(SESSION_COOKIE, "")
        if raw_session:
            digest = token_digest(raw_session)
            row = self.commerce.get_auth_session_with_user(digest)
            if row is None or row["revoked_at"] is not None or float(row["expires_at"]) <= now:
                raise HTTPException(
                    401,
                    {"code": "invalid_session", "message": "Session is invalid or expired."},
                )
            csrf = compute_csrf_token(digest, str(row["csrf_secret"]))
            principal = Principal(
                kind="user",
                owner=f"user:{row['user_id']}",
                user_id=str(row["user_id"]),
                guest_id=None,
                email=str(row["email"]),
                name=str(row["name"]),
                role=row["role"],
                prior_returns_90d=int(row["prior_returns_90d"]),
                csrf_token=csrf,
                token_digest=digest,
            )
            return principal, None

        raw_guest = request.cookies.get(GUEST_COOKIE, "")
        if raw_guest:
            digest = token_digest(raw_guest)
            guest_row = self.commerce.get_guest_session(digest)
            if guest_row is not None:
                if guest_row["claimed_by_user_id"] is not None:
                    raise HTTPException(
                        409,
                        {
                            "code": "guest_claimed_refresh",
                            "message": "Guest session was claimed by sign-in. Refresh session.",
                        },
                    )
                if float(guest_row["expires_at"]) > now:
                    csrf = compute_csrf_token(digest, self.guest_csrf_secret)
                    principal = Principal(
                        kind="guest",
                        owner=f"guest:{guest_row['guest_id']}",
                        user_id=None,
                        guest_id=str(guest_row["guest_id"]),
                        email=None,
                        name=None,
                        role="guest",
                        prior_returns_90d=0,
                        csrf_token=csrf,
                        token_digest=digest,
                    )
                    return principal, None

        if not create_guest:
            return None, None
        principal, new_raw = self.issue_guest_session()
        return principal, new_raw

    def validate_csrf(self, request: Request, principal: Principal | None) -> None:
        """Enforce origin/fetch-site checks and dual-profile CSRF header verification."""
        if request.method in ("GET", "HEAD", "OPTIONS"):
            return
        if request.url.path == "/api/store/visual-search" and request.method == "POST":
            return

        sec_fetch = request.headers.get("sec-fetch-site", "").strip().lower()
        if sec_fetch == "cross-site":
            raise HTTPException(403, {"code": "csrf_cross_site", "message": "Cross-site request blocked."})

        expected_origin = f"{request.url.scheme}://{request.url.netloc}".lower()
        origin = request.headers.get("origin")
        if origin is not None:
            norm_origin = origin.strip().lower().rstrip("/")
            if norm_origin == "null" or norm_origin != expected_origin:
                raise HTTPException(403, {"code": "csrf_bad_origin", "message": "Origin mismatch."})

        referer = request.headers.get("referer")
        if referer is not None:
            parts = urlsplit(referer)
            ref_origin = f"{parts.scheme}://{parts.netloc}".lower()
            if not parts.scheme or not parts.netloc or ref_origin != expected_origin:
                raise HTTPException(403, {"code": "csrf_bad_referer", "message": "Referer mismatch."})

        provided_csrf = request.headers.get("x-sightcart-csrf")

        if self.csrf_mode == "smoke_compat" and provided_csrf is None:
            has_proxy_hdr = any(hdr in request.headers for hdr in _PROXY_HEADERS)
            hostname = (request.url.hostname or "").lower()
            client_host = (request.client.host if request.client else "").lower()
            is_loopback = hostname in _LOOPBACK_HOSTS and client_host in _LOOPBACK_HOSTS
            no_browser_origin_headers = (
                "origin" not in request.headers
                and "referer" not in request.headers
                and "sec-fetch-site" not in request.headers
            )
            if (
                not has_proxy_hdr
                and is_loopback
                and no_browser_origin_headers
                and principal is not None
                and principal.kind == "guest"
                and _SMOKE_EXEMPT_RE.match(request.url.path)
            ):
                return

        if principal is None or not provided_csrf or not hmac.compare_digest(
            provided_csrf, principal.csrf_token
        ):
            raise HTTPException(403, {"code": "csrf_invalid", "message": "Missing or invalid CSRF token."})

    def signup(
        self,
        email: str,
        name: str,
        password: str,
        *,
        guest_token_digest: str | None,
    ) -> tuple[Principal, str, str, dict[str, Any]]:
        clean_email = email.strip().lower()
        clean_name = name.strip()
        if not clean_email or "@" not in clean_email:
            raise HTTPException(422, "Enter a valid email address.")
        if not clean_name:
            raise HTTPException(422, "Enter your name.")
        if len(password) < 8:
            raise HTTPException(422, "Password must be at least 8 characters.")

        pw_hash = hash_password(password)
        user_id = uuid4().hex
        raw_session = new_opaque_token()
        sess_digest = token_digest(raw_session)
        csrf_secret = secrets.token_hex(32)

        with self.commerce.transaction() as db:
            now = self.commerce.now_fn()
            now_iso = epoch_to_iso(now)
            existing = db.execute("SELECT 1 FROM users WHERE email=?", (clean_email,)).fetchone()
            if existing is not None:
                raise HTTPException(409, "An account with this email already exists.")
            db.execute(
                """
                INSERT INTO users (user_id, email, name, password_hash, role, prior_returns_90d, created_at)
                VALUES (?, ?, ?, ?, 'customer', 0, ?)
                """,
                (user_id, clean_email, clean_name, pw_hash, now_iso),
            )
            db.execute(
                """
                INSERT INTO auth_sessions (
                    token_digest, user_id, csrf_secret, expires_at, revoked_at, created_at
                ) VALUES (?, ?, ?, ?, NULL, ?)
                """,
                (sess_digest, user_id, csrf_secret, now + SESSION_TTL_SECONDS, now_iso),
            )
            merge_summary = self.commerce.claim_guest_tx(db, user_id, guest_token_digest, now, now_iso)

        csrf = compute_csrf_token(sess_digest, csrf_secret)
        principal = Principal(
            kind="user",
            owner=f"user:{user_id}",
            user_id=user_id,
            guest_id=None,
            email=clean_email,
            name=clean_name,
            role="customer",
            prior_returns_90d=0,
            csrf_token=csrf,
            token_digest=sess_digest,
        )
        return principal, raw_session, csrf, merge_summary

    def login(
        self,
        email: str,
        password: str,
        *,
        guest_token_digest: str | None,
    ) -> tuple[Principal, str, str, dict[str, Any]]:
        clean_email = email.strip().lower()
        user = self.commerce.get_user_by_email(clean_email)
        if user is None:
            # Constant-work dummy verify to avoid timing leaks
            verify_password(password, hash_password("dummy-timing-check"))
            raise HTTPException(401, "Invalid email or password.")

        if not verify_password(password, str(user["password_hash"])):
            raise HTTPException(401, "Invalid email or password.")

        raw_session = new_opaque_token()
        sess_digest = token_digest(raw_session)
        csrf_secret = secrets.token_hex(32)
        user_id = str(user["user_id"])

        with self.commerce.transaction() as db:
            now = self.commerce.now_fn()
            now_iso = epoch_to_iso(now)
            db.execute(
                """
                INSERT INTO auth_sessions (
                    token_digest, user_id, csrf_secret, expires_at, revoked_at, created_at
                ) VALUES (?, ?, ?, ?, NULL, ?)
                """,
                (sess_digest, user_id, csrf_secret, now + SESSION_TTL_SECONDS, now_iso),
            )
            merge_summary = self.commerce.claim_guest_tx(db, user_id, guest_token_digest, now, now_iso)

        csrf = compute_csrf_token(sess_digest, csrf_secret)
        principal = Principal(
            kind="user",
            owner=f"user:{user_id}",
            user_id=user_id,
            guest_id=None,
            email=str(user["email"]),
            name=str(user["name"]),
            role=user["role"],
            prior_returns_90d=int(user["prior_returns_90d"]),
            csrf_token=csrf,
            token_digest=sess_digest,
        )
        return principal, raw_session, csrf, merge_summary

    def switch_demo_persona(
        self,
        email: str,
        *,
        current_session_digest: str | None = None,
    ) -> tuple[Principal, str, str]:
        if not self.demo_mode:
            raise HTTPException(404, "Demo persona switching is disabled.")
        user = self.commerce.get_user_by_email(email)
        if user is None:
            raise HTTPException(404, "Demo account not found.")

        raw_session = new_opaque_token()
        sess_digest = token_digest(raw_session)
        csrf_secret = secrets.token_hex(32)
        user_id = str(user["user_id"])

        with self.commerce.transaction() as db:
            now = self.commerce.now_fn()
            now_iso = epoch_to_iso(now)
            if current_session_digest:
                db.execute(
                    "UPDATE auth_sessions SET revoked_at=? WHERE token_digest=? AND revoked_at IS NULL",
                    (now_iso, current_session_digest),
                )
            db.execute(
                """
                INSERT INTO auth_sessions (
                    token_digest, user_id, csrf_secret, expires_at, revoked_at, created_at
                ) VALUES (?, ?, ?, ?, NULL, ?)
                """,
                (sess_digest, user_id, csrf_secret, now + SESSION_TTL_SECONDS, now_iso),
            )

        csrf = compute_csrf_token(sess_digest, csrf_secret)
        principal = Principal(
            kind="user",
            owner=f"user:{user_id}",
            user_id=user_id,
            guest_id=None,
            email=str(user["email"]),
            name=str(user["name"]),
            role=user["role"],
            prior_returns_90d=int(user["prior_returns_90d"]),
            csrf_token=csrf,
            token_digest=sess_digest,
        )
        return principal, raw_session, csrf

    def logout(self, current_session_digest: str | None) -> tuple[Principal, str]:
        if current_session_digest:
            self.commerce.revoke_auth_session(current_session_digest)
        return self.issue_guest_session()

    # FastAPI Dependencies
    require_principal = staticmethod(lambda request: _require_principal_impl(request))


def _require_principal_impl(request: Request) -> Principal:
    principal = getattr(request.state, "principal", None)
    if principal is None:
        raise HTTPException(401, "Session required.")
    return principal


def require_principal(request: Request) -> Principal:
    return _require_principal_impl(request)


def require_customer(principal: Annotated[Principal, Depends(require_principal)]) -> Principal:
    if principal.kind != "user" or principal.user_id is None:
        raise HTTPException(401, "Sign in required.")
    return principal


def require_ops_reviewer(principal: Annotated[Principal, Depends(require_principal)]) -> Principal:
    if principal.kind != "user" or principal.user_id is None:
        raise HTTPException(401, "Sign in required.")
    if principal.role != "ops_reviewer":
        raise HTTPException(403, "Operations reviewer role required.")
    return principal


IdentityService.require_principal = staticmethod(require_principal)  # type: ignore[method-assign]
IdentityService.require_customer = staticmethod(require_customer)  # type: ignore[method-assign]
IdentityService.require_ops_reviewer = staticmethod(require_ops_reviewer)  # type: ignore[method-assign]


def set_cookie_secure(response: Response, request: Request, key: str, value: str) -> None:
    response.set_cookie(
        key,
        value,
        max_age=SESSION_TTL_SECONDS,
        httponly=True,
        samesite="lax",
        secure=request.url.scheme == "https",
    )


async def auth_middleware_handler(request: Request, call_next, identity: IdentityService):
    """Attach Principal to /api/* requests, enforce CSRF on mutations, and manage session cookies."""
    if not request.url.path.startswith("/api/"):
        return await call_next(request)

    if request.url.path == "/api/store/visual-search" and request.method == "POST":
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    is_read = request.method in ("GET", "HEAD", "OPTIONS")
    try:
        principal, new_guest_raw = identity.resolve_principal(request, create_guest=is_read)
    except HTTPException as exc:
        resp = JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
        if exc.status_code == 401:
            resp.delete_cookie(SESSION_COOKIE)
        elif exc.status_code == 409:
            resp.delete_cookie(GUEST_COOKIE)
        resp.headers["Cache-Control"] = "no-store"
        return resp

    if not is_read:
        try:
            identity.validate_csrf(request, principal)
        except HTTPException as exc:
            resp = JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
            resp.headers["Cache-Control"] = "no-store"
            return resp

    request.state.principal = principal
    request.state.owner = principal.owner if principal is not None else ""
    response = await call_next(request)

    if new_guest_raw and not getattr(request.state, "session_cookie_managed", False):
        set_cookie_secure(response, request, GUEST_COOKIE, new_guest_raw)

    response.headers["Cache-Control"] = "no-store"
    return response


class SignupRequest(BaseModel):
    email: str = Field(min_length=3, max_length=160)
    name: str = Field(min_length=1, max_length=120)
    password: str = Field(min_length=8, max_length=200)


class LoginRequest(BaseModel):
    email: str = Field(min_length=3, max_length=160)
    password: str = Field(min_length=1, max_length=200)


class DemoSwitchRequest(BaseModel):
    email: str = Field(min_length=3, max_length=160)


def auth_router() -> APIRouter:
    """Create /api/auth/* routes reading IdentityService from app.state.identity."""
    router = APIRouter(prefix="/api/auth", tags=["Auth"])

    def _guest_digest_from_request(request: Request, principal: Principal) -> str | None:
        if principal.kind == "guest":
            return principal.token_digest
        raw_guest = request.cookies.get(GUEST_COOKIE, "")
        return token_digest(raw_guest) if raw_guest else None

    @router.get("/me")
    def me(request: Request):
        principal: Principal = request.state.principal
        identity: IdentityService = request.app.state.identity
        payload = principal.to_public_dict()
        payload["demo_mode"] = identity.demo_mode
        if identity.demo_mode:
            payload["demo_personas"] = [
                {"email": "ava@sightcart.demo", "name": "Ava Lin", "role": "customer"},
                {"email": "liam@sightcart.demo", "name": "Liam Vance", "role": "customer"},
                {"email": "ops@sightcart.demo", "name": "Morgan Reyes", "role": "ops_reviewer"},
            ]
        return payload

    @router.post("/signup")
    def signup(request: Request, response: Response, body: SignupRequest):
        identity: IdentityService = request.app.state.identity
        principal: Principal = request.state.principal
        guest_dig = _guest_digest_from_request(request, principal)
        sess_dig = principal.token_digest if principal.kind == "user" else None
        new_p, raw_sess, _csrf, merge_summary = identity.signup(
            body.email,
            body.name,
            body.password,
            guest_token_digest=guest_dig,
        )
        if sess_dig:
            identity.logout(sess_dig)
        request.state.session_cookie_managed = True
        set_cookie_secure(response, request, SESSION_COOKIE, raw_sess)
        response.delete_cookie(GUEST_COOKIE)
        out = new_p.to_public_dict()
        out["merge_summary"] = merge_summary
        return out

    @router.post("/login")
    def login(request: Request, response: Response, body: LoginRequest):
        identity: IdentityService = request.app.state.identity
        principal: Principal = request.state.principal
        guest_dig = _guest_digest_from_request(request, principal)
        sess_dig = principal.token_digest if principal.kind == "user" else None
        new_p, raw_sess, _csrf, merge_summary = identity.login(
            body.email,
            body.password,
            guest_token_digest=guest_dig,
        )
        if sess_dig:
            identity.logout(sess_dig)
        request.state.session_cookie_managed = True
        set_cookie_secure(response, request, SESSION_COOKIE, raw_sess)
        response.delete_cookie(GUEST_COOKIE)
        out = new_p.to_public_dict()
        out["merge_summary"] = merge_summary
        return out

    @router.post("/logout")
    def logout(request: Request, response: Response):
        identity: IdentityService = request.app.state.identity
        principal: Principal = request.state.principal
        sess_dig = principal.token_digest if principal.kind == "user" else None
        guest_p, raw_guest = identity.logout(sess_dig)
        request.state.session_cookie_managed = True
        response.delete_cookie(SESSION_COOKIE)
        set_cookie_secure(response, request, GUEST_COOKIE, raw_guest)
        return guest_p.to_public_dict()

    @router.post("/demo-switch")
    def demo_switch(request: Request, response: Response, body: DemoSwitchRequest):
        identity: IdentityService = request.app.state.identity
        principal: Principal = request.state.principal
        sess_dig = principal.token_digest if principal.kind == "user" else None
        new_p, raw_sess, _csrf = identity.switch_demo_persona(
            body.email,
            current_session_digest=sess_dig,
        )
        request.state.session_cookie_managed = True
        set_cookie_secure(response, request, SESSION_COOKIE, raw_sess)
        response.delete_cookie(GUEST_COOKIE)
        out = new_p.to_public_dict()
        out["demo_mode"] = identity.demo_mode
        return out

    return router

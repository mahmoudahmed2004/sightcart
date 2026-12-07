"""Bounded upload admission, EXIF-stripped WebP vault, and owner/ops RBAC file resolution."""

from __future__ import annotations

import hashlib
from io import BytesIO
from pathlib import Path
from threading import Lock
from typing import Any, BinaryIO
from uuid import uuid4

from fastapi import HTTPException, Request

from returns.schemas import NotFoundError, VisualTriageResult
from visual import MAX_BYTES, VisualIndex, decode_photo

MULTIPART_OVERHEAD_ALLOWANCE = 65_536


def check_content_length_pre_multipart(request: Request, *, max_bytes: int = MAX_BYTES) -> None:
    """Reject oversized Content-Length before multipart form parsing or PIL decoding."""
    raw_len = request.headers.get("content-length")
    if not raw_len:
        return
    try:
        content_len = int(raw_len)
    except ValueError as exc:
        raise HTTPException(400, "Invalid Content-Length header.") from exc
    if content_len > max_bytes + MULTIPART_OVERHEAD_ALLOWANCE:
        raise HTTPException(413, "Choose an image under 8 MiB.")


def read_bounded_upload(stream: BinaryIO, *, max_bytes: int = MAX_BYTES) -> bytes:
    """Read upload stream in 64 KiB chunks and fail immediately above max_bytes."""
    chunks: list[bytes] = []
    total = 0
    chunk_size = 65_536
    while True:
        chunk = stream.read(chunk_size)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise ValueError("Choose an image under 8 MiB.")
        chunks.append(chunk)
    return b"".join(chunks)


class EvidenceVault:
    """Private EXIF-stripped WebP storage under artifacts/evidence-vault/."""

    def __init__(self, vault_dir: Path | str) -> None:
        self.vault_dir = Path(vault_dir).resolve()
        self.vault_dir.mkdir(parents=True, exist_ok=True)

    def _safe_case_dir(self, case_id: str) -> Path:
        clean_case = case_id.strip()
        if not clean_case or "/" in clean_case or "\\" in clean_case or ".." in clean_case:
            raise NotFoundError("Invalid evidence case identifier.")
        target = (self.vault_dir / clean_case).resolve()
        if target.parent != self.vault_dir:
            raise NotFoundError("Invalid evidence case path.")
        return target

    def save_validated_upload(
        self,
        *,
        content: bytes,
        case_id: str,
        user_id: str,
        purchased_product_id: int,
        commerce: Any,
        visual_index: VisualIndex | None = None,
        visual_lock: Lock | None = None,
    ) -> tuple[dict[str, Any], VisualTriageResult]:
        """Decode (<= 16 MP), strip EXIF, verify with SigLIP 2, and store clean WebP."""
        if len(content) > MAX_BYTES:
            raise ValueError("Choose an image under 8 MiB.")

        photo = decode_photo(content)

        if visual_index is not None:
            if visual_lock is not None:
                with visual_lock:
                    triage = visual_index.verify_sku_photo(photo, purchased_product_id)
            else:
                triage = visual_index.verify_sku_photo(photo, purchased_product_id)
        else:
            triage = VisualIndex.unavailable_triage(purchased_product_id)

        out_buf = BytesIO()
        photo.save(out_buf, format="WEBP", quality=88)
        clean_bytes = out_buf.getvalue()
        sha256_hex = hashlib.sha256(clean_bytes).hexdigest()

        evidence_id = f"ev-{uuid4().hex[:16]}"
        case_dir = self._safe_case_dir(case_id)
        case_dir.mkdir(parents=True, exist_ok=True)
        dest = (case_dir / f"{evidence_id}.webp").resolve()
        if dest.parent != case_dir:
            raise NotFoundError("Invalid evidence path.")

        tmp = dest.with_suffix(".part")
        tmp.write_bytes(clean_bytes)
        tmp.replace(dest)

        file_relpath = f"{case_dir.name}/{evidence_id}.webp"
        record = commerce.add_return_evidence(
            evidence_id=evidence_id,
            case_id=case_id,
            user_id=user_id,
            purchased_product_id=purchased_product_id,
            file_relpath=file_relpath,
            sha256=sha256_hex,
            triage_status=triage.status,
            purchased_sku_cosine=triage.purchased_sku_cosine,
            top1_product_id=triage.top1_product_id,
            top1_cosine=triage.top1_cosine,
            margin=triage.margin,
            exact_catalog_photo_id=triage.exact_catalog_photo_id,
        )
        return record, triage

    def resolve_authorized_file(
        self,
        evidence_id: str,
        *,
        case_id: str,
        caller_user_id: str,
        caller_role: str,
        commerce: Any,
    ) -> Path:
        """Authorize owner or ops_reviewer (returning 404 NotFoundError otherwise) and resolve safe path."""
        row = commerce.get_return_evidence(case_id, evidence_id)
        if row is None:
            raise NotFoundError("Evidence file not found.")
        if caller_role != "ops_reviewer" and str(row["user_id"]) != str(caller_user_id):
            raise NotFoundError("Evidence file not found.")

        candidate = (self.vault_dir / str(row["file_relpath"])).resolve()
        if self.vault_dir not in candidate.parents or not candidate.is_file():
            raise NotFoundError("Evidence file not found.")
        return candidate


__all__ = [
    "EvidenceVault",
    "MULTIPART_OVERHEAD_ALLOWANCE",
    "check_content_length_pre_multipart",
    "read_bounded_upload",
]

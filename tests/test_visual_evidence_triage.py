"""Tests for calibrated SigLIP 2 SKU visual evidence triage and protected vault."""

from __future__ import annotations

from io import BytesIO
from pathlib import Path

import numpy as np
import pytest
from PIL import Image

from returns.evidence import EvidenceVault, read_bounded_upload
from returns.schemas import NotFoundError
from visual import MAX_BYTES, VisualIndex, decode_photo


def _make_webp_bytes(color: tuple[int, int, int] = (40, 90, 200), size: tuple[int, int] = (64, 64)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", size, color).save(buf, format="WEBP")
    return buf.getvalue()


def _make_synthetic_index(tmp_path: Path, *, with_adapter: bool = False) -> VisualIndex:
    ids = np.array([101, 102, 103], dtype=np.int64)
    v101 = np.zeros(768, dtype=np.float32)
    v101[0] = 1.0
    v102 = np.zeros(768, dtype=np.float32)
    v102[1] = 1.0
    v103 = np.zeros(768, dtype=np.float32)
    v103[2] = 1.0
    vectors = np.stack([v101, v102, v103])
    keys = ["cat-key-101", "cat-key-102", "cat-key-103"]
    np.savez(
        tmp_path / "product-vectors.npz",
        model="siglip2",
        ids=ids,
        vectors=vectors,
        keys=np.array(keys),
    )
    if with_adapter:
        from vendor.framefind.weights import BACKBONES

        np.savez(
            tmp_path / "visual-adapter.npz",
            model="siglip2",
            revision=BACKBONES["siglip2"][1],
            weights=np.ones(768, dtype=np.float32),
            promoted=True,
        )
    return VisualIndex(tmp_path)


class _StubEncoder:
    def __init__(self, vec: np.ndarray) -> None:
        self._vec = vec.astype(np.float32)

    def images(self, images):
        return np.stack([self._vec for _ in images])


class _FailingEncoderIndex(VisualIndex):
    def warm(self) -> None:
        raise FileNotFoundError("weights missing")


def test_catalog_photo_spoof_triggers_exact_catalog_warning(tmp_path):
    idx = _make_synthetic_index(tmp_path)
    spoof_img = Image.new("RGB", (48, 48), (10, 20, 30))
    from visual import photo_key

    spoof_key = photo_key(spoof_img)
    idx.exact[spoof_key] = [101]

    res = idx.verify_sku_photo(spoof_img, purchased_product_id=101)
    assert res.status == "exact_catalog_photo_warning"
    assert res.exact_catalog_photo_id == 101
    assert res.purchased_sku_cosine == pytest.approx(1.0, abs=1e-4)


def test_mismatched_sku_below_threshold_flags_visual_sku_mismatch(tmp_path):
    idx = _make_synthetic_index(tmp_path, with_adapter=True)
    # Query aligns 0.90 with SKU 102 and only 0.10 with purchased SKU 101
    q = np.zeros(768, dtype=np.float32)
    q[0] = 0.10
    q[1] = 0.90
    q = q / np.linalg.norm(q)
    idx.encoder = _StubEncoder(q)

    photo = Image.new("RGB", (48, 48), (120, 130, 140))
    res = idx.verify_sku_photo(photo, purchased_product_id=101)
    assert res.status == "visual_sku_mismatch"
    assert res.top1_product_id == 102
    assert res.purchased_sku_cosine is not None and res.purchased_sku_cosine < 0.28
    assert res.margin is not None and res.margin >= 0.08
    assert res.adapter_version is not None


def test_verified_sku_match_and_inconclusive_low_confidence(tmp_path):
    idx = _make_synthetic_index(tmp_path)
    q_match = np.zeros(768, dtype=np.float32)
    q_match[0] = 0.95
    q_match[1] = 0.05
    q_match /= np.linalg.norm(q_match)
    idx.encoder = _StubEncoder(q_match)

    res_match = idx.verify_sku_photo(Image.new("RGB", (32, 32), (1, 2, 3)), purchased_product_id=101)
    assert res_match.status == "verified_sku_match"
    assert res_match.top1_product_id == 101

    # Low confidence across all SKUs (margin < 0.08) -> inconclusive_low_confidence
    q_low = np.zeros(768, dtype=np.float32)
    q_low[0] = 0.20
    q_low[1] = 0.22
    q_low[10] = 0.95
    q_low /= np.linalg.norm(q_low)
    idx.encoder = _StubEncoder(q_low)

    res_low = idx.verify_sku_photo(Image.new("RGB", (32, 32), (4, 5, 6)), purchased_product_id=101)
    assert res_low.status == "inconclusive_low_confidence"


def test_unavailable_weights_returns_null_scores_without_crash(tmp_path):
    ids = np.array([101], dtype=np.int64)
    vecs = np.ones((1, 768), dtype=np.float32) / np.sqrt(768.0)
    np.savez(
        tmp_path / "product-vectors.npz",
        model="siglip2",
        ids=ids,
        vectors=vecs,
        keys=np.array(["k1"]),
    )
    idx = _FailingEncoderIndex(tmp_path)
    res = idx.verify_sku_photo(Image.new("RGB", (32, 32), (200, 100, 50)), purchased_product_id=101)
    assert res.status == "unavailable"
    assert res.purchased_sku_cosine is None
    assert res.top1_product_id is None
    assert res.top1_cosine is None
    assert res.margin is None


def test_oversized_upload_rejected_before_decode_and_exif_stripped_vault(tmp_path, monkeypatch):
    # 1. Bounded reader stops before reading oversized payloads into decode_photo
    oversized = BytesIO(b"x" * (MAX_BYTES + 1024))
    with pytest.raises(ValueError, match="8 MiB"):
        read_bounded_upload(oversized, max_bytes=MAX_BYTES)

    # 2. > 16 MP decompression guard in decode_photo
    huge_buf = BytesIO()
    Image.new("RGB", (4500, 4500), (10, 10, 10)).save(huge_buf, format="PNG")
    with pytest.raises(ValueError, match="16 megapixels"):
        decode_photo(huge_buf.getvalue())

    # 3. EvidenceVault strips EXIF, writes clean WebP, and enforces owner/ops RBAC
    vault = EvidenceVault(tmp_path / "vault")
    img_with_exif = Image.new("RGB", (64, 64), (50, 100, 150))
    exif = img_with_exif.getexif()
    exif[271] = "SecretCameraMake"
    raw_buf = BytesIO()
    img_with_exif.save(raw_buf, format="JPEG", exif=exif)

    class _FakeCommerce:
        def __init__(self):
            self.rows = {}

        def add_return_evidence(self, **kwargs):
            self.rows[kwargs["evidence_id"]] = kwargs
            return kwargs

        def get_return_evidence(self, case_id, evidence_id):
            row = self.rows.get(evidence_id)
            if row and row["case_id"] == case_id:
                return row
            return None

    comm = _FakeCommerce()
    saved, triage = vault.save_validated_upload(
        content=raw_buf.getvalue(),
        case_id="case-1",
        user_id="user-ava",
        purchased_product_id=101,
        commerce=comm,
        visual_index=None,
    )
    assert triage.status == "unavailable"
    stored_path = vault.resolve_authorized_file(
        saved["evidence_id"],
        case_id="case-1",
        caller_user_id="user-ava",
        caller_role="customer",
        commerce=comm,
    )
    assert stored_path.is_file()
    with Image.open(stored_path) as clean:
        assert clean.format == "WEBP"
        assert len(clean.getexif()) == 0

    # ops_reviewer can read, other customer gets NotFoundError (404)
    assert (
        vault.resolve_authorized_file(
            saved["evidence_id"],
            case_id="case-1",
            caller_user_id="user-ops",
            caller_role="ops_reviewer",
            commerce=comm,
        )
        == stored_path
    )
    with pytest.raises(NotFoundError):
        vault.resolve_authorized_file(
            saved["evidence_id"],
            case_id="case-1",
            caller_user_id="user-liam",
            caller_role="customer",
            commerce=comm,
        )

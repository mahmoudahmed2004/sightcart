"""The preview's frozen visual encoder and immutable product vector index."""

import hashlib
from io import BytesIO
from pathlib import Path
from threading import Lock

import numpy as np
from PIL import Image, ImageOps

from vendor.framefind.weights import BACKBONES

MODEL = "siglip2"
MAX_BYTES = 8 * 1024 * 1024
MAX_PIXELS = 16_000_000
LOW_SKU_THRESHOLD = 0.28
MISMATCH_MARGIN = 0.08


def decode_photo(content: bytes) -> Image.Image:
    with Image.open(BytesIO(content)) as image:
        if image.format not in {"JPEG", "PNG", "WEBP"} or getattr(image, "n_frames", 1) != 1:
            raise ValueError("Choose a single JPEG, PNG, or WebP image.")
        if image.width * image.height > MAX_PIXELS:
            raise ValueError("Choose an image under 16 megapixels.")
        foreground = ImageOps.exif_transpose(image).convert("RGBA")
        background = Image.new("RGBA", foreground.size, "white")
        return Image.alpha_composite(background, foreground).convert("RGB")


def photo_key(photo: Image.Image) -> str:
    digest = hashlib.sha256(f"{photo.width}x{photo.height}:".encode())
    digest.update(photo.tobytes())
    return digest.hexdigest()


class VisualIndex:
    def __init__(self, root: Path, device: str = "cpu"):
        self.root, self.device = root, device
        self.encoder = None
        self.lock = Lock()
        with np.load(root / "product-vectors.npz", allow_pickle=False) as data:
            self.ids = data["ids"].tolist()
            self.vectors = data["vectors"].astype(np.float32, copy=False)
            hashes = data["keys"].tolist()
            if data["model"].item() != MODEL:
                raise ValueError("The image index was built for another encoder.")
        if len(set(self.ids)) != len(self.ids) or self.vectors.shape != (len(self.ids), 768):
            raise ValueError("The preview index has an invalid ID or vector shape.")
        self.weights = None
        self.adapter_version: str | None = None
        adapter = root / "visual-adapter.npz"
        if not adapter.is_file():
            adapter = Path(__file__).resolve().parent / "models" / "visual-adapter.npz"
        if adapter.is_file():
            with np.load(adapter, allow_pickle=False) as trained:
                weights = trained["weights"].astype(np.float32)
                if (trained["model"].item() != MODEL or trained["revision"].item() != BACKBONES[MODEL][1]
                        or weights.shape != (self.vectors.shape[1],)
                        or not np.isfinite(weights).all() or np.any(weights <= 0)):
                    raise ValueError("The visual adapter is invalid or was trained for another encoder.")
                if bool(trained["promoted"].item()):
                    self.weights = weights
                    self.adapter_version = f"{trained['model'].item()}:{trained['revision'].item()}"
        if self.weights is not None:
            self.vectors = self.project(self.vectors)
        self.slots = {product_id: slot for slot, product_id in enumerate(self.ids)}
        self.exact = {}
        for key, item in zip(hashes, self.ids, strict=True):
            self.exact.setdefault(key, []).append(item)

    def project(self, vectors: np.ndarray) -> np.ndarray:
        values = vectors * self.weights
        return values / np.maximum(np.linalg.norm(values, axis=-1, keepdims=True), 1e-12)

    def warm(self) -> None:
        with self.lock:
            if self.encoder is None:
                from vendor.framefind.encode import Encoder

                self.encoder = Encoder(MODEL, self.root, self.device)

    def search(self, photo: Image.Image, eligible_ids: set[int]) -> tuple[list[int], int | None]:
        indexed_matches = self.exact.get(photo_key(photo), [])
        same_photo = indexed_matches[0] if len(indexed_matches) == 1 else None
        if same_photo is not None:
            query = self.vectors[self.slots[same_photo]]
        else:
            self.warm()
            with self.lock:
                query = self.encoder.images([photo])[0]
            if self.weights is not None:
                query = self.project(query)
        order = np.argsort(-(self.vectors @ query), kind="stable")
        ranked = [self.ids[slot] for slot in order if self.ids[slot] in eligible_ids]
        return ranked, same_photo if same_photo in eligible_ids else None

    @staticmethod
    def unavailable_triage(
        purchased_product_id: int,
        *,
        adapter_version: str | None = None,
        notes: str = "Visual verification index unavailable in this environment.",
    ):
        from returns.schemas import VisualTriageResult

        return VisualTriageResult(
            status="unavailable",
            purchased_product_id=purchased_product_id,
            purchased_sku_cosine=None,
            top1_product_id=None,
            top1_cosine=None,
            margin=None,
            exact_catalog_photo_id=None,
            model_version=MODEL,
            adapter_version=adapter_version,
            notes=notes,
        )

    def verify_sku_photo(self, photo: Image.Image, purchased_product_id: int):
        """Compare uploaded customer photo against catalog vectors and exact-hash spoof table."""
        from returns.schemas import VisualTriageResult

        if purchased_product_id not in self.slots:
            return self.unavailable_triage(
                purchased_product_id,
                adapter_version=self.adapter_version,
                notes="Purchased SKU is not present in the visual index.",
            )

        indexed_matches = self.exact.get(photo_key(photo), [])
        exact_catalog_photo_id = indexed_matches[0] if indexed_matches else None

        if exact_catalog_photo_id is not None:
            query = self.vectors[self.slots[exact_catalog_photo_id]]
        else:
            try:
                self.warm()
            except Exception:
                return self.unavailable_triage(
                    purchased_product_id,
                    adapter_version=self.adapter_version,
                    notes="SigLIP 2 weights unavailable; escalated for human review.",
                )
            with self.lock:
                if self.encoder is None:
                    return self.unavailable_triage(
                        purchased_product_id,
                        adapter_version=self.adapter_version,
                    )
                query = self.encoder.images([photo])[0]
            if self.weights is not None:
                query = self.project(query)

        cosines = self.vectors @ query
        purchased_slot = self.slots[purchased_product_id]
        purchased_sku_cosine = float(round(float(cosines[purchased_slot]), 6))
        top1_slot = int(np.argmax(cosines))
        top1_product_id = int(self.ids[top1_slot])
        top1_cosine = float(round(float(cosines[top1_slot]), 6))
        margin = float(round(top1_cosine - purchased_sku_cosine, 6))

        if exact_catalog_photo_id is not None:
            status = "exact_catalog_photo_warning"
            notes = (
                f"Uploaded image matches catalog SKU #{exact_catalog_photo_id} pixel hash; "
                "escalated for human review."
            )
        elif (
            purchased_sku_cosine < LOW_SKU_THRESHOLD
            and top1_product_id != purchased_product_id
            and margin >= MISMATCH_MARGIN
        ):
            status = "visual_sku_mismatch"
            notes = (
                f"Photo resembles SKU #{top1_product_id} ({top1_cosine:.3f}) more strongly than "
                f"purchased SKU #{purchased_product_id} ({purchased_sku_cosine:.3f})."
            )
        elif purchased_sku_cosine < LOW_SKU_THRESHOLD or (
            top1_product_id != purchased_product_id and margin >= MISMATCH_MARGIN
        ):
            status = "inconclusive_low_confidence"
            notes = (
                f"Low visual confidence for SKU #{purchased_product_id} "
                f"(cosine {purchased_sku_cosine:.3f}); escalated for human review."
            )
        else:
            status = "verified_sku_match"
            notes = f"Visual match verified for SKU #{purchased_product_id} ({purchased_sku_cosine:.3f})."

        return VisualTriageResult(
            status=status,  # type: ignore[arg-type]
            purchased_product_id=purchased_product_id,
            purchased_sku_cosine=purchased_sku_cosine,
            top1_product_id=top1_product_id,
            top1_cosine=top1_cosine,
            margin=margin,
            exact_catalog_photo_id=exact_catalog_photo_id,
            model_version=MODEL,
            adapter_version=self.adapter_version,
            notes=notes,
        )

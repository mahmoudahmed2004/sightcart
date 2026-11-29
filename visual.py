"""The preview's frozen visual encoder and immutable product vector index."""

import hashlib
from io import BytesIO
from pathlib import Path
from threading import Lock

import numpy as np
from PIL import Image, ImageOps

from vendor.framefind.encode import Encoder
from vendor.framefind.weights import BACKBONES

MODEL = "siglip2"
MAX_BYTES = 8 * 1024 * 1024
MAX_PIXELS = 16_000_000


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

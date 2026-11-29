"""The preview's frozen visual encoder and immutable product vector index."""

import hashlib
from io import BytesIO
from pathlib import Path
from threading import Lock

import numpy as np
from PIL import Image, ImageOps

from vendor.framefind.encode import Encoder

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
        self.exact = {}
        for key, item in zip(hashes, self.ids, strict=True):
            self.exact.setdefault(key, []).append(item)

    def warm(self) -> None:
        with self.lock:
            if self.encoder is None:
                self.encoder = Encoder(MODEL, self.root, self.device)

    def search(self, photo: Image.Image, eligible_ids: set[int]) -> tuple[list[int], int | None]:
        indexed_matches = self.exact.get(photo_key(photo), [])
        same_photo = indexed_matches[0] if len(indexed_matches) == 1 else None
        self.warm()
        with self.lock:
            query = self.encoder.images([photo])[0]
        order = np.argsort(-(self.vectors @ query), kind="stable")
        ranked = [self.ids[slot] for slot in order if self.ids[slot] in eligible_ids]
        return ranked, same_photo if same_photo in eligible_ids else None

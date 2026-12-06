"""Cache the fixture catalog photos and encode them without training new weights."""

import argparse
import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlsplit

import numpy as np
import requests

from vendor.framefind.encode import Encoder
from visual import MAX_BYTES, MODEL, decode_photo, photo_key

ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT / "artifacts"


def _download_image(url: str, destination: Path) -> Path:
    if destination.is_file():
        return destination
    origin = urlsplit(url)
    if origin.scheme != "https" or origin.hostname not in {
        "cdn.dummyjson.com",
        "amazon-berkeley-objects.s3.us-east-1.amazonaws.com",
    }:
        raise ValueError(f"Unexpected fixture image source: {url}")
    for attempt in range(3):
        try:
            with requests.get(url, stream=True, timeout=(8, 25), allow_redirects=False) as response:
                response.raise_for_status()
                content = response.raw.read(MAX_BYTES + 1)
            if len(content) > MAX_BYTES:
                raise ValueError("Fixture image exceeds the size limit.")
            photo = decode_photo(content)
            temporary = destination.with_suffix(".part")
            if origin.hostname == "cdn.dummyjson.com":
                temporary.write_bytes(content)
            else:
                photo.save(temporary, format="WEBP", quality=90)
            temporary.replace(destination)
            return destination
        except requests.RequestException:
            if attempt == 2:
                raise
    raise RuntimeError("Image download did not finish.")


def load_image(row: dict) -> Path:
    destination = ARTIFACTS / "catalog-images" / f"{row['id']}.webp"
    return _download_image(row["image"], destination)


def load_gallery_images(row: dict) -> list[Path]:
    saved = [load_image(row)]
    extra_urls = [u for u in row.get("images", []) if u != row["image"]]
    for idx, url in enumerate(extra_urls, start=2):
        destination = ARTIFACTS / "catalog-images" / f"{row['id']}-{idx}.webp"
        saved.append(_download_image(url, destination))
    return saved


def prepare(device: str, photos_only: bool, gallery: bool = False):
    rows = json.loads((ROOT / "data/catalog.json").read_text(encoding="utf-8"))["products"]
    (ARTIFACTS / "catalog-images").mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(max_workers=10) as workers:
        if gallery:
            gallery_lists = list(workers.map(load_gallery_images, rows))
            files = [paths[0] for paths in gallery_lists]
        else:
            files = list(workers.map(load_image, rows))
    print(f"Ready catalog photos: {len(files)}", flush=True)
    if photos_only:
        return
    target = ARTIFACTS / "product-vectors.npz"
    cached = {}
    if target.is_file():
        with np.load(target, allow_pickle=False) as prior:
            if prior["model"].item() == MODEL:
                cached = dict(zip(prior["keys"].tolist(), prior["vectors"], strict=True))
    encoder = None
    batches, keys = [], []
    for offset in range(0, len(files), 8):
        images = [decode_photo(path.read_bytes()) for path in files[offset:offset + 8]]
        batch_keys = [photo_key(image) for image in images]
        missing = [(key, image) for key, image in zip(batch_keys, images, strict=True) if key not in cached]
        if missing:
            if encoder is None:
                encoder = Encoder(MODEL, ARTIFACTS, device)
            fresh = encoder.images([image for _, image in missing])
            cached.update((pair[0], vector) for pair, vector in zip(missing, fresh, strict=True))
        batches.append(np.stack([cached[key] for key in batch_keys]))
        keys.extend(batch_keys)
        print(f"Encoded {len(keys)}/{len(files)} product photos", flush=True)
    temporary = target.with_suffix(".part")
    with temporary.open("wb") as stream:
        np.savez(stream, model=MODEL, ids=[row["id"] for row in rows],
                 vectors=np.concatenate(batches), keys=keys)
    temporary.replace(target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    parser.add_argument("--photos-only", action="store_true")
    parser.add_argument("--gallery", action="store_true")
    prepare(**vars(parser.parse_args()))

"""Encode COCO images and captions once for training, evaluation and search."""

import argparse
import hashlib
import json
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import torch
from PIL import Image, ImageOps
from torch.nn.functional import normalize

from .weights import BACKBONES


class Encoder:
    def __init__(self, name: str, root: Path, device: str = "auto", mixed_precision: bool = False):
        from transformers import CLIPModel, CLIPProcessor, SiglipModel, SiglipProcessor

        self.name = name
        self.device = torch.device(
            ("cuda" if torch.cuda.is_available() else "cpu") if device == "auto" else device
        )
        torch.set_num_threads(min(4, torch.get_num_threads()))
        self.clip = name == "clip"
        model, processor = (CLIPModel, CLIPProcessor) if self.clip else (SiglipModel, SiglipProcessor)
        path = root / "weights" / name
        self.mixed_precision = mixed_precision and self.device.type == "cuda"
        self.processor = processor.from_pretrained(path, local_files_only=True, use_fast=True)
        load_options = (
            {"torch_dtype": torch.float16}
            if name == "siglip2-so400m" and self.device.type == "cpu" else {}
        )
        self.model = model.from_pretrained(path, local_files_only=True, **load_options)
        self.model = self.model.eval().to(self.device)

    @staticmethod
    def vectors(result):
        values = result if isinstance(result, torch.Tensor) else result.pooler_output
        return normalize(values.float(), dim=-1).cpu().numpy()

    @torch.inference_mode()
    def images(self, images: list[Image.Image]) -> np.ndarray:
        inputs = self.processor(images=images, return_tensors="pt").to(self.device)
        inputs["pixel_values"] = inputs["pixel_values"].to(dtype=self.model.dtype)
        with torch.autocast(self.device.type, dtype=torch.float16, enabled=self.mixed_precision):
            return self.vectors(self.model.get_image_features(**inputs))

    @torch.inference_mode()
    def text(self, captions: list[str]) -> np.ndarray:
        if not self.clip:
            captions = [caption.lower() for caption in captions]
        options = (
            {"padding": "max_length", "max_length": 64}
            if not self.clip
            else {
                "padding": True,
                "max_length": 77,
            }
        )
        inputs = self.processor(
            text=captions,
            truncation=True,
            return_tensors="pt",
            **options,
        ).to(self.device)
        with torch.autocast(self.device.type, dtype=torch.float16, enabled=self.mixed_precision):
            return self.vectors(self.model.get_text_features(**inputs))


def open_image(path: Path) -> Image.Image:
    with Image.open(path) as original:
        return ImageOps.exif_transpose(original).convert("RGB")


def layout(rows: list[dict]) -> tuple[list[dict], list[dict], np.ndarray]:
    captions = {}
    pairs = []
    for image, row in enumerate(rows):
        for caption in row["captions"]:
            key = (row["split"], caption["key"])
            if key not in captions:
                captions[key] = {**caption, "split": row["split"], "index": len(captions)}
            pairs.append((image, captions[key]["index"]))
    return rows, list(captions.values()), np.array(pairs, dtype=np.int32)


def catalog(manifest: Path):
    data = manifest.read_bytes()
    rows = sorted(json.loads(data)["images"], key=lambda row: row["id"])
    images, texts, pairs = layout(rows)
    return images, texts, pairs, hashlib.sha256(data).hexdigest()


def cache_vectors(path, name, kind, items, batch, transform, chunk_size=4096):
    chunks = []
    for start in range(0, len(items), chunk_size):
        stop = min(start + chunk_size, len(items))
        shard = path / f"{kind}-{start:06d}.npy"
        if not shard.is_file():
            vectors = [
                transform(items[index : min(index + batch, stop)])
                for index in range(start, stop, batch)
            ]
            temporary = shard.with_suffix(".part")
            with temporary.open("wb") as stream:
                np.save(stream, np.concatenate(vectors).astype(np.float16))
            temporary.replace(shard)
        chunks.append(shard)
        print(f"{name}: {kind} {stop:,}/{len(items):,}", flush=True)
    width = np.load(chunks[0], mmap_mode="r").shape[1]
    output = np.lib.format.open_memmap(
        path / f"{kind}.npy", mode="w+", dtype=np.float16, shape=(len(items), width)
    )
    for start, shard in zip(range(0, len(items), chunk_size), chunks, strict=True):
        values = np.load(shard, mmap_mode="r")
        output[start : start + len(values)] = values
    output.flush()
    return output


def encode(
    name: str, root: Path, device: str = "auto", batch: int = 16, mixed_precision: bool = False
) -> Path:
    if batch < 1:
        raise ValueError("Batch size must be positive.")
    images, texts, pairs, digest = catalog(root / "manifest.json")
    destination = root / "embeddings" / f"{name}.npz"
    if destination.is_file():
        with np.load(destination, allow_pickle=False) as saved:
            if saved["manifest"].item() == digest and saved["revision"].item() == BACKBONES[name][1]:
                if ("mixed_precision" in saved and saved["mixed_precision"].item() == mixed_precision):
                    return destination
    encoder = Encoder(name, root, device, mixed_precision)
    start = time.perf_counter()
    revision = BACKBONES[name][1]
    cache = destination.parent / f"{name}-{revision[:10]}-{digest[:12]}-amp{int(mixed_precision)}"
    cache.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(max_workers=4) as pool:
        def encode_images(rows):
            return encoder.images(list(pool.map(open_image, (root / r["file"] for r in rows))))

        image_vectors = cache_vectors(cache, name, "images", images, batch, encode_images)
    text_vectors = cache_vectors(
        cache, name, "texts", texts, min(batch * 2, 128),
        lambda rows: encoder.text([caption["text"] for caption in rows]),
    )
    temporary = destination.with_suffix(".part")
    with temporary.open("wb") as stream:
        np.savez(
            stream,
            images=image_vectors,
            texts=text_vectors,
            pairs=pairs,
            manifest=digest,
            name=name,
            revision=revision,
            mixed_precision=mixed_precision,
            seconds=time.perf_counter() - start,
        )
    temporary.replace(destination)
    return destination


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name", choices=list(BACKBONES))
    parser.add_argument("--root", type=Path, default=Path("data"))
    parser.add_argument("--device", choices=("cuda", "cpu", "auto"), default="auto")
    parser.add_argument("--batch", type=int, default=16)
    parser.add_argument("--mixed-precision", action="store_true")
    args = parser.parse_args()
    print(encode(**vars(args)), flush=True)

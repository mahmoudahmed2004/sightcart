"""Adapt SigLIP 2 on the official ABO multi-view product retrieval split."""
import argparse
import csv
import hashlib
import io
import json
import lzma
import random
import threading
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import requests
import torch
import torch.nn.functional as F
from PIL import Image
from transformers import AutoImageProcessor, AutoModel

SOURCE = "https://amazon-berkeley-objects.s3.us-east-1.amazonaws.com/"
ENCODER = "google/siglip2-base-patch16-224"
REVISION = "75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2"
CONNECTION = threading.local()


def fetch(path):
    if not hasattr(CONNECTION, "http"):
        CONNECTION.http = requests.Session()
    for attempt in range(4):
        try:
            response = CONNECTION.http.get(SOURCE + path, timeout=(8, 30))
            response.raise_for_status()
            return response.content
        except requests.RequestException:
            if attempt == 3:
                raise


def select_rows(cache, counts):
    path = cache / "abo-mvr.csv.xz"
    if not path.exists():
        path.write_bytes(fetch("benchmarks/abo-mvr.csv.xz"))
    groups = defaultdict(lambda: defaultdict(list))
    with lzma.open(path, "rt", encoding="utf-8", newline="") as stream:
        for row in csv.DictReader(stream):
            if row["image_type"] == "image":
                groups[row["split_set"].removesuffix("-target")][row["group_id"]].append(row)
    print("Source splits:", {split: sum(map(len, g.values())) for split, g in groups.items()}, flush=True)
    result = {}
    for split, limit in zip(("train", "val", "test"), counts, strict=True):
        eligible = list(groups[split].values())
        random.Random(923).shuffle(eligible)
        selected = []
        for group in eligible:
            # A shared photo can identify a family without identifying one variant.
            exact = defaultdict(list)
            for row in group:
                sku, _, role = row["meta"].rpartition(":")
                if sku and "+" not in sku:
                    exact[sku].append((role, row))
            pairs = [sorted(rows, key=lambda item: item[0] != "main")
                     for rows in exact.values() if len(rows) >= 2]
            if not pairs:
                continue
            rows = [row for _, row in max(pairs, key=len)]
            remaining = limit - len(selected)
            if remaining == 1:
                # Keep complete query-gallery pairs. Move the spare slot to an earlier group.
                for earlier in eligible:
                    used = {row["image_id"] for row in selected}
                    for row in earlier:
                        if (row["group_id"] == selected[-1]["group_id"]
                                and row["meta"].split(":")[0] == selected[-1]["meta"].split(":")[0]
                                and row["image_id"] not in used):
                            selected.append(row)
                            break
                    if len(selected) == limit:
                        break
                break
            selected.extend(rows[:remaining])
            if len(selected) == limit:
                break
        if len(selected) < limit - 1:
            raise ValueError(f"Needed {limit} {split} images, selected {len(selected)}")
        result[split] = selected
    assert len({r["image_id"] for rows in result.values() for r in rows}) == sum(map(len, result.values()))
    assert len({r["group_id"] for rows in result.values() for r in rows}) == sum(
        len({r["group_id"] for r in rows}) for rows in result.values())
    return result


def image(row):
    content = fetch("images/small/" + row["path"])
    with Image.open(io.BytesIO(content)) as photo:
        rgb = photo.convert("RGB")
    return rgb, hashlib.sha256(rgb.tobytes() + str(rgb.size).encode()).hexdigest()


def encode(rows, cache, device):
    model = processor = None
    with ThreadPoolExecutor(max_workers=24) as pool:
        for offset in range(0, len(rows), 128):
            batch = rows[offset:offset + 128]
            batch_ids = "\n".join(row["image_id"] for row in batch)
            fingerprint = hashlib.sha256((REVISION + batch_ids).encode()).hexdigest()[:24]
            shard = cache / f"{fingerprint}.npz"
            if not shard.exists():
                if model is None:
                    local = Path("artifacts/weights/siglip2")
                    source = str(local) if (local / "model.safetensors").is_file() else ENCODER
                    processor = AutoImageProcessor.from_pretrained(source, revision=REVISION)
                    model = AutoModel.from_pretrained(source, revision=REVISION).eval().to(device)
                decoded = list(pool.map(image, batch))
                vectors = []
                for base in range(0, len(decoded), 32):
                    photos = [p for p, _ in decoded[base:base + 32]]
                    inputs = processor(images=photos, return_tensors="pt").to(device)
                    with torch.inference_mode(), torch.autocast(device.type, enabled=device.type == "cuda"):
                        output = model.get_image_features(**inputs)
                        output = output if isinstance(output, torch.Tensor) else output.pooler_output
                        vectors.append(F.normalize(output.float(), dim=-1).cpu().numpy())
                with shard.with_suffix(".part").open("wb") as output:
                    np.savez(output, vectors=np.concatenate(vectors), keys=[key for _, key in decoded])
                shard.with_suffix(".part").replace(shard)
            with np.load(shard, allow_pickle=False) as data:
                yield data["vectors"], data["keys"].tolist()
            print(f"Encoded {min(offset+128,len(rows))}/{len(rows)}", flush=True)


def build_arrays(manifest, cache, device):
    arrays, seen = {}, set()
    # Assign duplicate pixels to the held-out test before validation and training.
    for split in ("test", "val", "train"):
        vectors, keys = zip(*encode(manifest[split], cache, device), strict=True)
        groups = defaultdict(list)
        for row, vector, key in zip(manifest[split], np.concatenate(vectors), sum(keys, []), strict=True):
            if key not in seen:
                groups[row["group_id"]].append(vector)
                seen.add(key)
        arrays[split] = [
            torch.tensor(np.stack(group), device=device) for group in groups.values() if len(group) >= 2
        ]
    return arrays


def measure(groups, weights):
    gallery = F.normalize(torch.stack([g[0] for g in groups]) * weights, dim=-1)
    queries = F.normalize(torch.cat([g[1:] for g in groups]) * weights, dim=-1)
    targets = torch.repeat_interleave(torch.arange(len(groups), device=weights.device),
                                     torch.tensor([len(g)-1 for g in groups], device=weights.device))
    ranks = []
    for block in range(0, len(queries), 256):
        scores = queries[block:block+256] @ gallery.T
        expected = targets[block:block+len(scores)]
        target_score = scores[torch.arange(len(scores), device=weights.device), expected]
        ranks.append((scores > target_score[:, None] + 1e-7).sum(dim=1) + 1)
    ranks = torch.cat(ranks).float()
    return {"queries": len(ranks), "gallery": len(groups), "recall_at_1": float((ranks <= 1).float().mean()),
            "recall_at_5": float((ranks <= 5).float().mean()), "mrr": float((1 / ranks).mean())}


def fit(arrays, device, epochs):
    train, val = arrays["train"], arrays["val"]
    scores = {}
    log_scale = torch.nn.Parameter(torch.zeros(train[0].shape[-1], device=device))
    identity = torch.ones_like(log_scale)
    baseline = measure(val, identity)
    best = (-1, identity)
    optimizer = torch.optim.AdamW([log_scale], lr=.012)
    generator = random.Random(240)
    for epoch in range(epochs):
        order = list(range(len(train)))
        generator.shuffle(order)
        for offset in range(0, len(order), 128):
            groups = [train[index] for index in order[offset:offset+128]]
            if len(groups) < 2:
                continue
            pairs = [generator.sample(range(len(g)), 2) for g in groups]
            a = torch.stack([g[p[0]] for g, p in zip(groups, pairs, strict=True)])
            b = torch.stack([g[p[1]] for g, p in zip(groups, pairs, strict=True)])
            scale = log_scale.clamp(-1.0, 1.0).exp()
            logits = F.normalize(a * scale, dim=-1) @ F.normalize(b * scale, dim=-1).T / .06
            labels = torch.arange(len(groups), device=device)
            loss = (F.cross_entropy(logits, labels) + F.cross_entropy(logits.T, labels)) / 2
            loss = loss + .05 * log_scale.square().mean()
            optimizer.zero_grad()
            loss.backward()
            optimizer.step()
        with torch.no_grad():
            for strength in (.25, .5, 1.0):
                weights = (log_scale.clamp(-1, 1) * strength).exp()
                metric = measure(val, weights)
                scores[f"epoch_{epoch+1}_strength_{strength}"] = metric
                if metric["mrr"] > best[0]:
                    best = (metric["mrr"], weights.clone())
    return best[1], scores, baseline


def cap_training(groups, limit):
    retained, remaining = [], limit
    for group in groups:
        if remaining == 1:
            donor = next((i for i, kept in enumerate(retained) if len(kept) >= 3), None)
            if donor is None:
                continue
            retained[donor] = retained[donor][:-1]
            retained.append(group[:2])
            return retained
        retained.append(group[:remaining])
        remaining -= len(retained[-1])
        if remaining == 0:
            return retained
    return retained


def run(cache, output, train_images, val_images, test_images, epochs, device, reserve_images=0):
    torch.set_num_threads(min(4, torch.get_num_threads()))
    cache.mkdir(parents=True, exist_ok=True)
    output.mkdir(parents=True, exist_ok=True)
    device = torch.device(device)
    manifest = select_rows(cache, (train_images + reserve_images, val_images, test_images))
    (output / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    arrays = build_arrays(manifest, cache, device)
    if reserve_images:
        arrays["train"] = cap_training(arrays["train"], train_images)
        if sum(map(len, arrays["train"])) != train_images:
            raise ValueError("Increase the image reserve to reach the post-deduplication training budget.")
    weights, validation_runs, base_val = fit(arrays, device, epochs)
    base_test = measure(arrays["test"], torch.ones_like(weights))
    adapted = measure(arrays["test"], weights)
    best_validation_mrr = max(metrics["mrr"] for metrics in validation_runs.values())
    promoted = best_validation_mrr > base_val["mrr"] and adapted["mrr"] > base_test["mrr"]
    report = {
        "encoder_revision": REVISION,
        "device": str(device),
        "selected": {split: len(rows) for split, rows in manifest.items()},
        "usable": {split: sum(map(len, groups)) for split, groups in arrays.items()},
        "validation_baseline": base_val,
        "validation_runs": validation_runs,
        "test_baseline": base_test,
        "test_adapted": adapted,
        "promoted": promoted,
    }
    np.savez(output / "visual-adapter.npz", model="siglip2", revision=REVISION,
             weights=weights.cpu().numpy(), promoted=promoted)
    (output / "metrics.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({key:value for key,value in report.items() if key != "validation_runs"}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=Path("artifacts/retrieval-cache"))
    parser.add_argument("--output", type=Path, default=Path("artifacts/retrieval-run"))
    parser.add_argument("--train-images", type=int, default=30000)
    parser.add_argument("--val-images", type=int, default=1600)
    parser.add_argument("--test-images", type=int, default=1600)
    parser.add_argument("--epochs", type=int, default=8)
    parser.add_argument("--device", default="cuda" if torch.cuda.is_available() else "cpu")
    run(**vars(parser.parse_args()))

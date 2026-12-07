"""Curate a repeatable ABO supplement for the sandbox catalog."""
import csv
import gzip
import json
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote

import requests

from visual import decode_photo

ROOT = Path(__file__).resolve().parents[1]
SOURCE = "https://amazon-berkeley-objects.s3.us-east-1.amazonaws.com/"
META = ROOT / "artifacts/abo"
PHOTOS = ROOT / "artifacts/catalog-images"
CATALOG = ROOT / "data/catalog.json"
CREDITS = ROOT / "data/abo-catalog.json"
GROUPS = [
    ("CHAIR", "home", "chair", 18, 20900),
    ("TABLE", "home", "side-table", 13, 14900),
    ("LAMP", "workspace", "lamp", 14, 6900),
    (("DRINKING_CUP", "KITCHEN", "FLATWARE"), "kitchen", "drinkware", 14, 1900),
    (("BACKPACK", "HANDBAG", "SUITCASE"), "style", "bag", 10, 4900),
    ("PET_SUPPLIES", "pets", "pet-supply", 7, 2400),
    ("SHOES", "style", "shoes", 15, 5900),
    ("RUG", "home", "rug", 10, 8900),
]
PREFERRED = {"B075X2WN27", "B07J2R9Y7F", "B07DBHCKJ5", "B0728NW8FP"}


def download(uri):
    for attempt in range(3):
        try:
            reply = requests.get(uri, timeout=(10, 55))
            reply.raise_for_status()
            return reply.content
        except requests.RequestException:
            if attempt == 2:
                raise


def cache(name):
    local = META / name.rsplit("/", 1)[-1]
    if not local.exists():
        local.write_bytes(download(SOURCE + name))
    return local


def values(row, key):
    return [entry["value"] for entry in row.get(key, [])
            if entry.get("language_tag", "en").startswith("en")]


def image_file(row):
    target = PHOTOS / f"{row['id']}.webp"
    if not target.exists():
        image = decode_photo(download(row["source"]))
        temporary = target.with_suffix(".part")
        image.save(temporary, format="WEBP", quality=90)
        temporary.replace(target)


def main():
    META.mkdir(exist_ok=True, parents=True)
    PHOTOS.mkdir(exist_ok=True, parents=True)
    with gzip.open(cache("images/metadata/images.csv.gz"), "rt", encoding="utf-8") as stream:
        lookup = {row["image_id"]: row["path"] for row in csv.DictReader(stream)}
    with gzip.open(cache("listings/metadata/listings_0.json.gz"), "rt", encoding="utf-8") as stream:
        items = sorted(map(json.loads, stream),
                       key=lambda row: (row["item_id"] not in PREFERRED, row["item_id"]))

    catalog = json.loads(CATALOG.read_text(encoding="utf-8"))
    products = [p for p in catalog["products"] if p["id"] < 1000]
    seen, seen_skus, credits = set(), set(), []
    for category, collection, kind, count, price in GROUPS:
        product_types = {category} if isinstance(category, str) else set(category)
        added = 0
        for row in items:
            key = row.get("main_image_id")
            names = values(row, "item_name")
            if not product_types.intersection(values(row, "product_type")):
                continue
            if not names or key not in lookup or key in seen:
                continue
            title = names[0].split(" – ", 1)[-1]
            normalized = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:95].rstrip("-")
            if not normalized or row["item_id"] in seen_skus:
                continue
            sku = row["item_id"]
            ident = 1000 + len(credits)
            source = SOURCE + "images/small/" + quote(lookup[key])
            credits.append({"id": ident, "asin": sku, "image_id": key, "source": source})
            attrs = values(row, "color") + values(row, "material") + values(row, "style")
            products.append({"id": ident, "slug": f"{normalized}-{sku.lower()}", "title": title,
                             "brand": next(iter(values(row, "brand")), ""), "description":
                             " ".join(values(row, "bullet_point")[:2])[:500] or title,
                             "price_cents": price + added * 100, "stock": 3 + added % 6,
                             "collection": collection, "kind": kind, "image": source, "images": [source],
                             "tags": [kind.replace("-", " "), *attrs], "featured": added})
            seen.add(key)
            seen_skus.add(sku)
            added += 1
            if added == count:
                break
        if added != count:
            raise RuntimeError(f"Only {added}/{count} images found for {category}.")
    with ThreadPoolExecutor(max_workers=12) as pool:
        list(pool.map(image_file, credits))
    CREDITS.write_text(json.dumps({"license": "CC BY 4.0", "dataset": SOURCE + "README.md",
                                   "credit": "Amazon.com", "items": credits},
                                  ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    catalog["products"] = products
    temporary = CATALOG.with_suffix(".part")
    temporary.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(CATALOG)
    print(f"{len(products)} products, including {len(credits)} ABO records.", flush=True)


if __name__ == "__main__":
    main()

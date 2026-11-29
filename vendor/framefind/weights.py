"""Fetch pinned vision-language backbones into the project data directory."""

import argparse
import json
from pathlib import Path

from huggingface_hub import snapshot_download

BACKBONES = {
    "clip": ("openai/clip-vit-base-patch32", "3d74acf9a28c67741b2f4f2ea7635f0aaf6f0268"),
    "siglip2": ("google/siglip2-base-patch16-224", "75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2"),
    "siglip2-so400m": (
        "google/siglip2-so400m-patch14-224",
        "78e403963a4f6a3640d07803284752326fdf4edf",
    ),
}

MODEL_NAMES = {"clip": "CLIP", "siglip2": "SigLIP 2 Base", "siglip2-so400m": "SigLIP 2 SO400M"}


def fetch(name: str, root: Path) -> Path:
    repo, revision = BACKBONES[name]
    destination = root / "weights" / name
    snapshot_download(
        repo,
        revision=revision,
        local_dir=destination,
        allow_patterns=[
            "*.json",
            "*.txt",
            "tokenizer.model",
            "pytorch_model.bin" if name == "clip" else "model.safetensors",
        ],
        max_workers=3,
    )
    return destination


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("name", choices=list(BACKBONES), nargs="?")
    parser.add_argument("--from-report", type=Path, help="Fetch all backbones in a benchmark report.")
    parser.add_argument("--root", type=Path, default=Path("data"))
    args = parser.parse_args()
    if bool(args.name) == bool(args.from_report):
        parser.error("Choose one model name or --from-report.")
    if args.from_report:
        report = json.loads(args.from_report.read_text(encoding="utf-8"))
        for name in report["backbones"]:
            print(fetch(name, args.root))
    else:
        print(fetch(args.name, args.root))

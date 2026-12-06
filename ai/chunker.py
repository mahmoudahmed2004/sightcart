"""Structure-aware Markdown chunker keeping tables, fenced code, and callouts atomic."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import Literal

DocKind = Literal["policy", "sku_doc"]
ChunkPolicyVersion = Literal["v1.0", "v2.0", "diff", "active"]

_HEADING_RE = re.compile(r"^(#{1,3})\s+(.+?)\s*$")
_FENCE_RE = re.compile(r"^\s*(```|~~~)")
_TABLE_SEP_RE = re.compile(r"^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$")


@dataclass(frozen=True, slots=True)
class KnowledgeChunk:
    """Single retrievable document chunk with strict policy/SKU metadata."""

    chunk_id: str
    doc_kind: DocKind
    policy_version: ChunkPolicyVersion
    source: str
    heading_path: str
    text: str
    collection: str = ""
    product_id: int | None = None
    slug: str = ""
    kind: str = ""


@dataclass(frozen=True, slots=True)
class _Block:
    kind: Literal["prose", "table", "code", "callout"]
    heading_path: str
    text: str


def _is_table_start(lines: list[str], idx: int) -> bool:
    if idx + 1 >= len(lines):
        return False
    return "|" in lines[idx] and bool(_TABLE_SEP_RE.match(lines[idx + 1]))


def _parse_blocks(markdown: str) -> list[_Block]:
    lines = markdown.replace("\r\n", "\n").split("\n")
    headings: list[str] = ["", "", ""]
    blocks: list[_Block] = []
    i = 0
    n = len(lines)

    def current_heading() -> str:
        parts = [h for h in headings if h]
        return " > ".join(parts) if parts else "Document"

    while i < n:
        line = lines[i]
        stripped = line.strip()

        if not stripped:
            i += 1
            continue

        h_match = _HEADING_RE.match(line)
        if h_match:
            level = len(h_match.group(1))
            title = h_match.group(2).strip()
            headings[level - 1] = title
            for deeper in range(level, 3):
                headings[deeper] = ""
            i += 1
            continue

        f_match = _FENCE_RE.match(line)
        if f_match:
            fence = f_match.group(1)
            buf = [line]
            i += 1
            while i < n:
                buf.append(lines[i])
                if lines[i].strip().startswith(fence):
                    i += 1
                    break
                i += 1
            blocks.append(_Block("code", current_heading(), "\n".join(buf).strip()))
            continue

        if stripped.startswith(">"):
            buf = [line]
            i += 1
            while i < n and lines[i].strip().startswith(">"):
                buf.append(lines[i])
                i += 1
            blocks.append(_Block("callout", current_heading(), "\n".join(buf).strip()))
            continue

        if _is_table_start(lines, i):
            buf = [lines[i], lines[i + 1]]
            i += 2
            while i < n and lines[i].strip() and "|" in lines[i]:
                buf.append(lines[i])
                i += 1
            blocks.append(_Block("table", current_heading(), "\n".join(buf).strip()))
            continue

        buf = [line]
        i += 1
        while i < n:
            nxt = lines[i]
            nxt_s = nxt.strip()
            if (
                not nxt_s
                or _HEADING_RE.match(nxt)
                or _FENCE_RE.match(nxt)
                or nxt_s.startswith(">")
                or _is_table_start(lines, i)
            ):
                break
            buf.append(nxt)
            i += 1
        blocks.append(_Block("prose", current_heading(), "\n".join(buf).strip()))

    return blocks


def _split_long_prose(text: str, max_chars: int, overlap_chars: int) -> list[str]:
    if len(text) <= max_chars:
        return [text]
    pieces: list[str] = []
    start = 0
    n = len(text)
    step_min = max(120, max_chars - overlap_chars)
    while start < n:
        end = min(n, start + max_chars)
        if end < n:
            # Prefer sentence or whitespace boundary near end
            boundary = max(
                text.rfind(". ", start + step_min // 2, end),
                text.rfind("\n", start + step_min // 2, end),
                text.rfind(" ", start + step_min // 2, end),
            )
            if boundary > start:
                end = boundary + 1
        chunk_text = text[start:end].strip()
        if chunk_text:
            pieces.append(chunk_text)
        if end >= n:
            break
        start = max(start + 1, end - overlap_chars)
    return pieces


def _split_oversized_table(table_text: str, atomic_max_chars: int) -> list[str]:
    if len(table_text) <= atomic_max_chars:
        return [table_text]
    rows = table_text.split("\n")
    if len(rows) <= 3:
        return [table_text]
    header = rows[:2]
    header_len = sum(len(r) + 1 for r in header)
    out: list[str] = []
    current = list(header)
    cur_len = header_len
    for row in rows[2:]:
        if len(current) > 2 and cur_len + len(row) + 1 > atomic_max_chars:
            out.append("\n".join(current))
            current = list(header)
            cur_len = header_len
        current.append(row)
        cur_len += len(row) + 1
    if len(current) > 2:
        out.append("\n".join(current))
    return out


def chunk_markdown(
    source: str,
    markdown: str,
    *,
    doc_kind: DocKind,
    policy_version: ChunkPolicyVersion,
    max_chars: int = 900,
    overlap_chars: int = 120,
    atomic_max_chars: int = 1800,
    collection: str = "",
    product_id: int | None = None,
    slug: str = "",
    kind: str = "",
) -> list[KnowledgeChunk]:
    """Split Markdown on heading boundaries while preserving tables, code, and callouts."""
    blocks = _parse_blocks(markdown)
    if not blocks:
        return []

    raw_segments: list[tuple[str, str]] = []
    current_heading = ""
    prose_buf: list[str] = []

    def flush_prose() -> None:
        if not prose_buf:
            return
        combined = "\n\n".join(prose_buf).strip()
        prose_buf.clear()
        for piece in _split_long_prose(combined, max_chars, overlap_chars):
            raw_segments.append((current_heading, piece))

    for block in blocks:
        if block.heading_path != current_heading:
            flush_prose()
            current_heading = block.heading_path

        if block.kind == "prose":
            projected = sum(len(p) + 2 for p in prose_buf) + len(block.text)
            if prose_buf and projected > max_chars:
                flush_prose()
            prose_buf.append(block.text)
        elif block.kind == "table":
            flush_prose()
            for part in _split_oversized_table(block.text, atomic_max_chars):
                raw_segments.append((block.heading_path, part))
        else:
            # code or callout: keep atomic
            flush_prose()
            raw_segments.append((block.heading_path, block.text))

    flush_prose()

    safe_source = re.sub(r"[^a-zA-Z0-9._-]+", "_", source).strip("_") or "doc"
    chunks: list[KnowledgeChunk] = []
    for idx, (heading_path, body) in enumerate(raw_segments, start=1):
        rendered = f"{heading_path}\n{body}" if heading_path and heading_path != "Document" else body
        digest = hashlib.sha256(
            f"{source}|{policy_version}|{heading_path}|{idx}|{rendered}".encode()
        ).hexdigest()[:12]
        chunk_id = f"{safe_source}:{policy_version}:{idx:03d}:{digest}"
        chunks.append(
            KnowledgeChunk(
                chunk_id=chunk_id,
                doc_kind=doc_kind,
                policy_version=policy_version,
                source=source,
                heading_path=heading_path,
                text=rendered,
                collection=collection,
                product_id=product_id,
                slug=slug,
                kind=kind,
            )
        )
    return chunks

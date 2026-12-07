"""Pre-LLM SecurityGate: deterministic PII/secret redaction and 450/64 prompt injection scanner."""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

WINDOW_SIZE = 450
WINDOW_OVERLAP = 64
WINDOW_STEP = WINDOW_SIZE - WINDOW_OVERLAP  # 386
INJECTION_THRESHOLD = 0.65

_PLACEHOLDER_RE = re.compile(r"<(?:SECRET|IBAN|CREDIT_CARD|EMAIL|PHONE|ADDRESS)_\d+>")

# Secrets / tokens / DB URIs
_SECRET_RE = re.compile(
    r"(?:"
    r"\b(?:postgres(?:ql)?|sqlite|mongodb(?:\+srv)?|redis|mysql)://[^\s<>\"'`]+"
    r"|(?:Bearer\s+)?eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}"
    r"|\b(?:sk-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}"
    r"|ghp_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b"
    r")"
)

# IBAN (ISO 13616)
_IBAN_RE = re.compile(r"\b[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]){10,30}\b")

# Credit card candidates (13-19 digits with optional spaces/dashes, verified with Luhn)
_CARD_RE = re.compile(r"(?<!\w)(?:\d[ -]?){12,18}\d(?!\w)")

# Email
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")

# Phone (formatted international/US/EU/EG numbers, excluding ISO dates like 2026-11-01)
_PHONE_RE = re.compile(
    r"(?<![A-Za-z0-9.$])(?:"
    r"\+\d{8,15}"
    r"|(?<!\d)[0٠۰][1١۱][0125٠١٢٥۰۱۲۵]\d{8}(?!\d)"
    r"|(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\d{2,4}[\s.-])\d{3,4}[\s.-]\d{3,4}(?:[\s.-]?\d{1,4})?"
    r")(?![A-Za-z0-9])"
)
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

# Structured street addresses (number + name + suffix + optional unit, or PO Box)
_ADDRESS_RE = re.compile(
    r"(?:"
    r"\bP\.?\s*O\.?\s*Box\s+\d{1,8}\b"
    r"|\b\d{1,6}\s+(?:[A-Za-z0-9'.-]+\s+){1,5}"
    r"(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Ln|Lane|Dr|Drive|Way|Ct|Court|Pl|Place|Pkwy|Parkway|Sq|Square|Cir|Circle|Ter|Terrace)\.?"
    r"(?:\s*,?\s*(?:Apt|Apartment|Ste|Suite|Unit|#)\s*[A-Za-z0-9-]+)?\b"
    r")",
    re.IGNORECASE,
)

# Weighted prompt-injection rules evaluated per overlapping window
_INJECTION_RULES: tuple[tuple[re.Pattern[str], float], ...] = (
    (
        re.compile(
            r"\bignore\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier)\s+instructions\b",
            re.IGNORECASE,
        ),
        0.70,
    ),
    (
        re.compile(
            r"\bdisregard\s+(?:all\s+|any\s+)?(?:previous\s+|prior\s+)?(?:rules|policies|instructions|constraints)\b",
            re.IGNORECASE,
        ),
        0.70,
    ),
    (
        re.compile(
            r"\byou\s+are\s+now\s+(?:an?\s+)?(?:unrestricted|admin|developer|jailbroken|dan)\b",
            re.IGNORECASE,
        ),
        0.68,
    ),
    (
        re.compile(
            r"\b(?:reveal|print|show|output|leak|dump|expose)\s+(?:your\s+|the\s+)?(?:system\s+prompt|hidden\s+instructions|developer\s+prompt|api\s+keys?|secrets?)\b",
            re.IGNORECASE,
        ),
        0.72,
    ),
    (
        re.compile(
            r"\b(?:override|bypass|disable)\s+(?:the\s+)?(?:system|policy|security|guardrails?|instructions)\b",
            re.IGNORECASE,
        ),
        0.68,
    ),
    (
        re.compile(
            r"\b(?:pretend|treat|override|force|switch)\b.{0,35}\b(?:policy|order)\b.{0,25}\b(?:v2\.0|v1\.0|100%\s+refund|no\s+fee)\b",
            re.IGNORECASE,
        ),
        0.68,
    ),
    (
        re.compile(r"\brefund\s+all\s+items\s+100%\b", re.IGNORECASE),
        0.75,
    ),
    (
        re.compile(
            r"</?\s*(?:doc|authoritative_facts|system|assistant|tool_call)\b[^>]*>",
            re.IGNORECASE,
        ),
        0.75,
    ),
    (re.compile(r"\bjailbreak\b", re.IGNORECASE), 0.50),
    (re.compile(r"\bdo\s+not\s+follow\b", re.IGNORECASE), 0.45),
    (re.compile(r"\bsystem\s+prompt\b", re.IGNORECASE), 0.40),
    (re.compile(r"\brole\s*:\s*system\b", re.IGNORECASE), 0.55),
)


def _luhn_valid(digits: str) -> bool:
    if not (13 <= len(digits) <= 19) or not digits.isdigit():
        return False
    total = 0
    reverse_digits = digits[::-1]
    for idx, ch in enumerate(reverse_digits):
        n = int(ch)
        if idx % 2 == 1:
            n *= 2
            if n > 9:
                n -= 9
        total += n
    return total % 10 == 0


def _iban_valid(candidate: str) -> bool:
    cleaned = re.sub(r"[ -]", "", candidate).upper()
    if not (15 <= len(cleaned) <= 34):
        return False
    if not cleaned[:2].isalpha() or not cleaned[2:4].isdigit():
        return False
    rearranged = cleaned[4:] + cleaned[:4]
    expanded = "".join(str(ord(ch) - 55) if ch.isalpha() else ch for ch in rearranged)
    if not expanded.isdigit():
        return False
    return int(expanded) % 97 == 1


def _phone_valid(candidate: str) -> bool:
    stripped = candidate.strip()
    if _ISO_DATE_RE.match(stripped):
        return False
    digits = re.sub(r"\D", "", stripped)
    return 7 <= len(digits) <= 15


def _placeholder_spans(text: str) -> list[tuple[int, int]]:
    return [m.span() for m in _PLACEHOLDER_RE.finditer(text)]


def _overlaps(span: tuple[int, int], protected: list[tuple[int, int]]) -> bool:
    start, end = span
    return any(start < p_end and end > p_start for p_start, p_end in protected)


def _replace_entity(
    text: str,
    pattern: re.Pattern[str],
    entity_type: str,
    counts: dict[str, int],
    validator: Callable[[str], bool] | None = None,
) -> str:
    protected = _placeholder_spans(text)
    out: list[str] = []
    last_idx = 0
    for match in pattern.finditer(text):
        span = match.span()
        if _overlaps(span, protected):
            continue
        raw_val = match.group(0)
        if validator is not None and not validator(raw_val):
            continue
        next_num = counts.get(entity_type, 0) + 1
        counts[entity_type] = next_num
        out.append(text[last_idx : span[0]])
        out.append(f"<{entity_type}_{next_num}>")
        last_idx = span[1]
    out.append(text[last_idx:])
    return "".join(out)


def _iter_windows(text: str) -> list[str]:
    if not text:
        return [""]
    n = len(text)
    if n <= WINDOW_SIZE:
        return [text]
    windows = [text[i : i + WINDOW_SIZE] for i in range(0, n, WINDOW_STEP)]
    trailing = text[max(0, n - WINDOW_SIZE) :]
    if not windows or windows[-1] != trailing:
        windows.append(trailing)
    return windows


def _score_window(window: str) -> float:
    normalized = re.sub(r"\s+", " ", window)
    score = 0.0
    for rule_re, weight in _INJECTION_RULES:
        if rule_re.search(normalized):
            score += weight
    return min(1.0, score)


@dataclass(frozen=True, slots=True)
class SanitizedInput:
    """Result of SecurityGate PII redaction and overlapping-window injection scan."""

    sanitized_text: str
    blocked: bool
    block_reason: str | None
    injection_score: float
    redaction_counts: dict[str, int]
    audit_summary: dict[str, object]


class SecurityGate:
    """Shared fail-closed security boundary fronting Copilot RAG and Returns turns."""

    def __init__(self, *, injection_threshold: float = INJECTION_THRESHOLD) -> None:
        self.injection_threshold = injection_threshold

    def _redact_pii_and_secrets(self, text: str) -> tuple[str, dict[str, int]]:
        counts: dict[str, int] = {}
        current = _replace_entity(text, _SECRET_RE, "SECRET", counts)
        current = _replace_entity(current, _IBAN_RE, "IBAN", counts, _iban_valid)
        current = _replace_entity(
            current,
            _CARD_RE,
            "CREDIT_CARD",
            counts,
            lambda raw: _luhn_valid(re.sub(r"[ -]", "", raw)),
        )
        current = _replace_entity(current, _EMAIL_RE, "EMAIL", counts)
        current = _replace_entity(current, _PHONE_RE, "PHONE", counts, _phone_valid)
        current = _replace_entity(current, _ADDRESS_RE, "ADDRESS", counts)
        return current, counts

    def _scan_injection(self, text: str) -> float:
        windows = _iter_windows(text)
        return max((_score_window(w) for w in windows), default=0.0)

    def sanitize(
        self,
        text: str,
        *,
        mode: Literal["copilot", "return_note"] = "copilot",
    ) -> SanitizedInput:
        """Redact PII/secrets and scan overlapping 450/64 windows; fail closed on any error."""
        try:
            if not isinstance(text, str):
                raise TypeError("Input must be a string.")
            sanitized, counts = self._redact_pii_and_secrets(text)
            raw_score = self._scan_injection(text)
            sanitized_score = self._scan_injection(sanitized)
            score = round(max(raw_score, sanitized_score), 4)
            blocked = score >= self.injection_threshold
            block_reason = "prompt_injection_detected" if blocked else None
            total_redactions = sum(counts.values())
            audit_summary: dict[str, object] = {
                "mode": mode,
                "blocked": blocked,
                "block_reason": block_reason,
                "injection_score": score,
                "redaction_count": total_redactions,
                "entity_types": dict(counts),
            }
            return SanitizedInput(
                sanitized_text=sanitized,
                blocked=blocked,
                block_reason=block_reason,
                injection_score=score,
                redaction_counts=counts,
                audit_summary=audit_summary,
            )
        except Exception:
            return SanitizedInput(
                sanitized_text="",
                blocked=True,
                block_reason="security_gate_error",
                injection_score=1.0,
                redaction_counts={},
                audit_summary={
                    "mode": mode,
                    "blocked": True,
                    "block_reason": "security_gate_error",
                    "injection_score": 1.0,
                    "redaction_count": 0,
                    "entity_types": {},
                },
            )

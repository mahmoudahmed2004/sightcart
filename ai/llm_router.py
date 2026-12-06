"""$0 failover LLM router: Groq -> Gemini Flash -> opt-in Ollama (keep_alive=0) -> DeterministicMock."""

from __future__ import annotations

import html
import json
import os
import re
import time
from dataclasses import dataclass
from typing import Any

import httpx

_DOC_BLOCK_RE = re.compile(
    r'<doc\s+id="([^"]+)"\s+version="([^"]+)"\s+kind="([^"]+)"\s+source="([^"]+)"\s+heading="([^"]*)">\s*(.*?)\s*</doc>',
    re.DOTALL,
)
_FACTS_BLOCK_RE = re.compile(
    r"<authoritative_facts[^>]*>\s*(.*?)\s*</authoritative_facts>",
    re.DOTALL,
)
_QUESTION_RE = re.compile(r"<question>\s*(.*?)\s*</question>", re.DOTALL)


@dataclass(frozen=True, slots=True)
class LLMResult:
    """Structured output returned by any provider in the failover chain."""

    provider: str
    answer: str
    citations: list[dict[str, str]]
    confidence: float
    abstained: bool
    reason_code: str
    raw_json: dict[str, Any]


def _extract_json_object(text: str) -> dict[str, Any]:
    raw = text.strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw, flags=re.DOTALL).strip()
    start = raw.find("{")
    end = raw.rfind("}")
    if start != -1 and end != -1 and end > start:
        raw = raw[start : end + 1]
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("LLM response JSON must be an object.")
    return parsed


def _normalize_llm_payload(provider: str, data: dict[str, Any]) -> LLMResult:
    answer = str(data.get("answer", "")).strip()
    abstained = bool(data.get("abstained", False))
    reason_code = str(data.get("reason_code", "grounded" if not abstained else "insufficient_evidence"))
    try:
        confidence = float(data.get("confidence", 0.5))
    except (TypeError, ValueError):
        confidence = 0.5
    confidence = max(0.0, min(1.0, confidence))

    citations: list[dict[str, str]] = []
    raw_cits = data.get("citations") or []
    if isinstance(raw_cits, list):
        for item in raw_cits:
            if isinstance(item, dict) and item.get("doc_id"):
                citations.append(
                    {
                        "doc_id": str(item["doc_id"]).strip(),
                        "version": str(item.get("version", "")).strip(),
                        "snippet": str(item.get("snippet", "")).strip()[:240],
                    }
                )
    return LLMResult(
        provider=provider,
        answer=answer,
        citations=citations,
        confidence=confidence,
        abstained=abstained,
        reason_code=reason_code,
        raw_json=data,
    )


def _tokenize(text: str) -> set[str]:
    return {
        tok
        for tok in re.findall(r"[a-z0-9%.$-]+", text.lower())
        if len(tok) > 1
        and tok
        not in {
            "the",
            "and",
            "for",
            "with",
            "what",
            "when",
            "does",
            "this",
            "that",
            "from",
            "into",
        }
    }


def _deterministic_mock_generate(user_prompt: str) -> LLMResult:
    """Offline $0 extractive grounded synthesizer over XML-escaped <doc> & <authoritative_facts>."""
    q_match = _QUESTION_RE.search(user_prompt)
    question = html.unescape(q_match.group(1)).strip() if q_match else user_prompt
    q_tokens = _tokenize(question)

    docs: list[dict[str, str]] = []
    for m in _DOC_BLOCK_RE.finditer(user_prompt):
        docs.append(
            {
                "doc_id": html.unescape(m.group(1)),
                "version": html.unescape(m.group(2)),
                "kind": html.unescape(m.group(3)),
                "source": html.unescape(m.group(4)),
                "heading": html.unescape(m.group(5)),
                "text": html.unescape(m.group(6)).strip(),
            }
        )

    facts: dict[str, Any] | None = None
    f_match = _FACTS_BLOCK_RE.search(user_prompt)
    if f_match:
        try:
            facts = json.loads(html.unescape(f_match.group(1)))
        except json.JSONDecodeError:
            facts = None

    if not docs:
        msg = "I don't have verified policy or SKU documentation for that claim."
        return LLMResult(
            provider="deterministic_mock",
            answer=msg,
            citations=[],
            confidence=0.0,
            abstained=True,
            reason_code="no_supporting_docs",
            raw_json={
                "answer": msg,
                "citations": [],
                "confidence": 0.0,
                "abstained": True,
                "reason_code": "no_supporting_docs",
            },
        )

    scored_lines: list[tuple[int, int, str, dict[str, str]]] = []
    for doc_idx, doc in enumerate(docs):
        raw_lines = [ln.strip(" -*\t") for ln in doc["text"].splitlines() if ln.strip()]
        for ln in raw_lines:
            if ln.startswith("|---") or ln == doc["heading"]:
                continue
            clean_ln = re.sub(r"\s*\|\s*", " · ", ln.strip("| ")).strip()
            if not clean_ln or len(clean_ln) < 8:
                continue
            l_tokens = _tokenize(clean_ln)
            overlap = len(q_tokens & l_tokens)
            # Prioritize first-listed docs slightly when overlap ties
            scored_lines.append((overlap, -doc_idx, clean_ln, doc))

    scored_lines.sort(key=lambda item: (item[0], item[1]), reverse=True)

    chosen_parts: list[str] = []
    citations: list[dict[str, str]] = []
    seen_doc_ids: set[str] = set()
    seen_versions: set[str] = set()

    # If comparison query (docs span v1.0 and v2.0), pick best line from each version first
    has_v1 = any(d["version"] == "v1.0" for d in docs)
    has_v2 = any(d["version"] == "v2.0" for d in docs)
    if has_v1 and has_v2:
        for target_v in ("v1.0", "v2.0", "diff"):
            match_item = next(
                (item for item in scored_lines if item[3]["version"] == target_v),
                None,
            )
            if match_item is not None:
                _, _, clean_ln, doc = match_item
                if clean_ln not in chosen_parts:
                    chosen_parts.append(f"[{doc['version']}] {clean_ln}")
                if doc["doc_id"] not in seen_doc_ids:
                    seen_doc_ids.add(doc["doc_id"])
                    seen_versions.add(doc["version"])
                    citations.append(
                        {"doc_id": doc["doc_id"], "version": doc["version"], "snippet": clean_ln[:200]}
                    )

    for _, _, clean_ln, doc in scored_lines:
        if len(chosen_parts) >= 3:
            break
        prefix = f"[{doc['version']}] " if (has_v1 and has_v2 and doc["version"] in ("v1.0", "v2.0")) else ""
        candidate_line = f"{prefix}{clean_ln}"
        if candidate_line not in chosen_parts and clean_ln not in chosen_parts:
            chosen_parts.append(candidate_line)
        if doc["doc_id"] not in seen_doc_ids:
            seen_doc_ids.add(doc["doc_id"])
            citations.append(
                {"doc_id": doc["doc_id"], "version": doc["version"], "snippet": clean_ln[:200]}
            )

    if not chosen_parts:
        top_doc = docs[0]
        fallback_line = top_doc["text"].splitlines()[0][:240]
        chosen_parts.append(fallback_line)
        citations.append(
            {
                "doc_id": top_doc["doc_id"],
                "version": top_doc["version"],
                "snippet": fallback_line[:200],
            }
        )

    fact_note = ""
    if facts and facts.get("policy_version"):
        ver = str(facts["policy_version"])
        cap_dollars = int(facts.get("auto_refund_cap_cents", 0)) / 100
        badge = facts.get("collection_badge")
        if isinstance(badge, dict) and badge.get("badge_label"):
            fact_note = (
                f" Verified {ver} contract: {badge['badge_label']} "
                f"(auto-refund cap ${cap_dollars:.2f})."
            )
        else:
            fact_note = f" Verified {ver} auto-refund approval cap: ${cap_dollars:.2f}."

    answer = " ".join(chosen_parts) + fact_note
    payload = {
        "answer": answer.strip(),
        "citations": citations,
        "confidence": 0.82,
        "abstained": False,
        "reason_code": "grounded",
    }
    return LLMResult(
        provider="deterministic_mock",
        answer=payload["answer"],
        citations=citations,
        confidence=0.82,
        abstained=False,
        reason_code="grounded",
        raw_json=payload,
    )


class LLMRouter:
    """$0 failover chain: Groq -> Gemini Flash -> opt-in Ollama -> DeterministicMock."""

    def __init__(
        self,
        *,
        http_client: httpx.Client | None = None,
        deadline_seconds: float = 12.0,
    ) -> None:
        self.http_client = http_client
        self.deadline_seconds = deadline_seconds

    @staticmethod
    def _is_retryable_status(status_code: int) -> bool:
        return status_code == 429 or 500 <= status_code < 600

    def _post_json(
        self,
        url: str,
        *,
        headers: dict[str, str],
        payload: dict[str, Any],
        deadline: float,
    ) -> dict[str, Any]:
        last_exc: Exception | None = None
        for attempt in range(2):
            remaining = deadline - time.monotonic()
            if remaining <= 0.25:
                raise TimeoutError("Shared LLM deadline exceeded.")
            timeout = min(6.0, remaining)
            try:
                if self.http_client is not None:
                    resp = self.http_client.post(url, headers=headers, json=payload, timeout=timeout)
                else:
                    with httpx.Client(timeout=timeout) as client:
                        resp = client.post(url, headers=headers, json=payload)
                if resp.status_code == 200:
                    return resp.json()
                if self._is_retryable_status(resp.status_code) and attempt == 0:
                    remaining_after = deadline - time.monotonic()
                    if remaining_after > 0.6:
                        time.sleep(min(0.15, remaining_after * 0.1))
                        continue
                raise httpx.HTTPStatusError(
                    f"Provider returned HTTP {resp.status_code}",
                    request=resp.request,
                    response=resp,
                )
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                last_exc = exc
                if attempt == 0 and (deadline - time.monotonic()) > 0.6:
                    time.sleep(0.1)
                    continue
                raise
        raise last_exc or RuntimeError("LLM provider request failed.")

    def _call_groq(self, system_prompt: str, user_prompt: str, deadline: float) -> LLMResult:
        api_key = os.environ.get("GROQ_API_KEY", "").strip()
        if not api_key:
            raise RuntimeError("GROQ_API_KEY not configured")
        data = self._post_json(
            "https://api.groq.com/openai/v1/chat/completions",
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            payload={
                "model": os.environ.get("SIGHTCART_GROQ_MODEL", "llama-3.3-70b-versatile"),
                "temperature": 0.0,
                "response_format": {"type": "json_object"},
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
            },
            deadline=deadline,
        )
        content = data["choices"][0]["message"]["content"]
        return _normalize_llm_payload("groq", _extract_json_object(content))

    def _call_gemini(self, system_prompt: str, user_prompt: str, deadline: float) -> LLMResult:
        api_key = os.environ.get("GEMINI_API_KEY", "").strip()
        if not api_key:
            raise RuntimeError("GEMINI_API_KEY not configured")
        model = os.environ.get("SIGHTCART_GEMINI_MODEL", "gemini-2.5-flash")
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
        data = self._post_json(
            url,
            headers={"Content-Type": "application/json"},
            payload={
                "systemInstruction": {"parts": [{"text": system_prompt}]},
                "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
                "generationConfig": {
                    "temperature": 0.0,
                    "responseMimeType": "application/json",
                },
            },
            deadline=deadline,
        )
        text = data["candidates"][0]["content"]["parts"][0]["text"]
        return _normalize_llm_payload("gemini_flash", _extract_json_object(text))

    def _call_ollama(self, system_prompt: str, user_prompt: str, deadline: float) -> LLMResult:
        if os.environ.get("SIGHTCART_ENABLE_OLLAMA", "0") != "1":
            raise RuntimeError("Ollama disabled")
        base_url = os.environ.get("OLLAMA_BASE_URL", "http://127.0.0.1:11434").rstrip("/")
        model = os.environ.get("SIGHTCART_OLLAMA_MODEL", "qwen3:4b-q4_K_M")
        data = self._post_json(
            f"{base_url}/api/chat",
            headers={"Content-Type": "application/json"},
            payload={
                "model": model,
                "stream": False,
                "format": "json",
                "keep_alive": 0,
                "options": {"temperature": 0.0},
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
            },
            deadline=deadline,
        )
        content = data["message"]["content"]
        return _normalize_llm_payload("ollama", _extract_json_object(content))

    def generate(
        self,
        system_prompt: str,
        user_prompt: str,
        *,
        force_mock: bool = False,
    ) -> LLMResult:
        """Execute $0 failover chain within a single shared deadline."""
        if force_mock:
            return _deterministic_mock_generate(user_prompt)

        deadline = time.monotonic() + self.deadline_seconds
        providers = (
            ("groq", self._call_groq),
            ("gemini_flash", self._call_gemini),
            ("ollama", self._call_ollama),
        )
        for _name, fn in providers:
            if time.monotonic() >= deadline:
                break
            try:
                return fn(system_prompt, user_prompt, deadline)
            except Exception:
                continue

        return _deterministic_mock_generate(user_prompt)

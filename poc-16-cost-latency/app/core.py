"""Decisions without AWS calls: cache keys, similarity, routing rules, price."""

import hashlib
import math
import re

# USD per 1M tokens: input, output, cache read. ASSUMPTIONS, check the Bedrock price list for your Region.
PRICES = {"micro": (0.035, 0.14, 0.00875), "lite": (0.06, 0.24, 0.015)}


def normalize(q: str) -> str:
    """Same question, different typing: case, spaces and closing punctuation do not matter."""
    return re.sub(r"[?.!\s]+$", "", re.sub(r"\s+", " ", q.strip().lower()))


def cache_key(scope: str, version: str, q: str) -> str:
    """scope keeps users apart; version (prompt + documents) makes old answers unreachable after a change."""
    return hashlib.sha256(f"{scope}|{version}|{normalize(q)}".encode()).hexdigest()


def cosine(a: list[float], b: list[float]) -> float:
    d = math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(y * y for y in b))
    return sum(x * y for x, y in zip(a, b)) / d if d else 0.0


def signature(q: str) -> tuple:
    """Numbers, codes and negation. Two questions that differ here are never "the same", however close their vectors are."""
    w = set(re.findall(r"[a-z0-9']+", q.lower()))
    return (tuple(sorted(x for x in w if any(c.isdigit() for c in x))), bool(w & {"not", "no", "never", "without", "can't", "cannot", "don't"}))


def best_match(q: str, vector: list[float], entries: list[dict], threshold: float) -> tuple[dict | None, float]:
    """-> (entry or None, highest similarity seen)"""
    top, best = 0.0, None
    for e in entries:
        s = cosine(vector, e["vector"])
        if s > top:
            top, best = s, e
    ok = best is not None and top >= threshold and signature(q) == signature(best["q"])
    return (best if ok else None), top


HARD = re.compile(r"\b(compare|difference|explain why|calculate|how much in total|step by step|plan|and also|summari[sz]e)\b", re.I)


def route(q: str) -> str:
    """Free, predictable first router: long, multi-part or reasoning questions go to the larger model."""
    return "lite" if len(q) > 200 or q.count("?") > 1 or HARD.search(q) else "micro"


def cost(size: str, usage: dict) -> float:
    i, o, r = PRICES[size]
    # Cache writes are priced like normal input here (assumption).
    return ((usage.get("inputTokens", 0) + usage.get("cacheWriteInputTokens", 0)) * i + usage.get("outputTokens", 0) * o + usage.get("cacheReadInputTokens", 0) * r) / 1e6

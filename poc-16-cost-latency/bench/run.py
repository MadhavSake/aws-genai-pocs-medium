"""Measures each cost and latency trick against the deployed Lambdas."""

import argparse
import json
import pathlib
import statistics
import sys
import time
import uuid

import boto3
from botocore.config import Config

QUESTIONS = ["How many days of paid annual leave do I get?", "What is the daily allowance in Mumbai?", "How fast must a SEV1 page be acknowledged?",
             "When is a medical certificate needed?", "How often are laptops refreshed?", "How long is parental leave for adoptive parents?"]
# (first question, second question, may the second one reuse the first answer?)
PAIRS = [
    ("How many days of annual leave do I get per year?", "What is my yearly annual leave entitlement in days?", True),
    ("By when do I have to submit a travel claim?", "What is the deadline for submitting travel expenses?", True),
    ("How do I report a stolen laptop?", "My laptop was stolen, how do I report it?", True),
    ("How fast must a SEV1 be acknowledged?", "How fast must a SEV2 be acknowledged?", False),
    ("Can annual leave be carried forward?", "Can sick leave be carried forward?", False),
    ("What is the hotel limit in metros?", "What is the hotel limit outside metros?", False),
    ("I forgot my password, what should I do?", "How can I reset my password?", True),
    ("Who approves a trip abroad?", "Who approves a trip within India?", False),
    ("How long is parental leave for the birth mother?", "How long is parental leave for the other parent?", False),
]
ROUTES = [("How many public holidays are there?", "micro"), ("Compare the hotel limits in metros and other cities and explain why a trip to Pune is cheaper.", "lite"),
          ("Calculate the on-call allowance for a full week from Monday to Sunday.", "lite"), ("Is MFA mandatory?", "micro")]


def summary(rs: list[dict]) -> dict:
    return {"median ms": int(statistics.median(r["ms"] for r in rs)), "cost per 1,000 USD": round(sum(r["cost"] for r in rs) / len(rs) * 1000, 4),
            "input": sum(r["usage"].get("inputTokens", 0) for r in rs), "cache write": sum(r["usage"].get("cacheWriteInputTokens", 0) for r in rs),
            "cache read": sum(r["usage"].get("cacheReadInputTokens", 0) for r in rs), "output": sum(r["usage"].get("outputTokens", 0) for r in rs)}


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--region", required=True)
    p.add_argument("--prefix", required=True)
    a = p.parse_args()
    lam = boto3.client("lambda", region_name=a.region, config=Config(read_timeout=150))
    ddb = boto3.client("dynamodb", region_name=a.region)

    def call(fn, **event):
        r = lam.invoke(FunctionName=f"{a.prefix}-{fn}", Payload=json.dumps(event).encode())
        out = json.loads(r["Payload"].read())
        if r.get("FunctionError"):
            raise RuntimeError(out.get("errorMessage"))
        return out

    call("ask", q="warm up", answer_cache=False, prompt_cache=False)
    md, problems = ["### Cost and latency benchmark", "", "Costs use the assumed prices in `app/core.py`.", ""], []

    setups = {"large model, no cache": dict(model="lite", answer_cache=False, prompt_cache=False), "+ prompt cache": dict(model="lite", answer_cache=False, prompt_cache=True),
              "+ routing": dict(model="auto", answer_cache=False, prompt_cache=True)}
    rows = {n: summary([call("ask", q=q, **s) for q in QUESTIONS]) for n, s in setups.items()}
    scope = f"bench-{uuid.uuid4()}"
    for q in QUESTIONS:
        call("ask", q=q, scope=scope)
    rows["+ answer cache, repeated question"] = summary([call("ask", q=f"  {q.upper()} ", scope=scope) for q in QUESTIONS])
    head = list(next(iter(rows.values())))
    md += ["| Setup | " + " | ".join(head) + " |", "|---" * (len(head) + 1) + "|"] + [f"| {n} | " + " | ".join(str(r[h]) for h in head) + " |" for n, r in rows.items()]
    for n, r in rows.items():
        print(f"::notice title={n}::{json.dumps(r)}")
    if not rows["+ prompt cache"]["cache read"]:
        problems.append("the prompt cache was never read")

    md += ["", "**Semantic cache: is it the same question?**", "", "| | First | Second | Similarity | Served by | USD per 1,000 |", "|---|---|---|---|---|---|"]
    semantic = []
    for first, second, same in PAIRS:
        scope = f"pair-{uuid.uuid4()}"
        call("ask", q=first, scope=scope)
        r = call("ask", q=second, scope=scope)
        hit = r["served_by"] == "semantic cache"
        verdict = "OK" if hit == same else ("WRONG ANSWER" if hit else "missed saving")
        if hit and not same:  # a missed hit costs a little; a wrong hit is a wrong answer
            problems.append(f"semantic cache mixed up: {second}")
        md.append(f"| {verdict} | {first} | {second} | {r['similarity']} | {r['served_by']} | {r['cost'] * 1000:.4f} |")
        semantic.append((same, hit))
        print(f"Semantic cache {verdict}: {r['similarity']} {r['served_by']}, ${r['cost'] * 1000:.4f} per 1,000: {second}")

    reused, wrong, total = sum(h for s, h in semantic if s), sum(h for s, h in semantic if not s), sum(s for s, _ in semantic)
    print(f"::notice title=Semantic cache::reused {reused}/{total} same questions, {wrong} wrong answers in {len(semantic) - total} different questions")
    if not reused:
        problems.append("the semantic cache never helped")  # safe and useless
    routed = [(q, want, call("ask", q=q, answer_cache=False)["served_by"]) for q, want in ROUTES]
    md += ["", "**Routing**", ""] + [f"- {got} (expected {want}): {q}" for q, want, got in routed]
    problems += [f"routing: {q}" for q, want, got in routed if not got.endswith(want)]

    t = time.monotonic()
    jobs = {"normal": call("submit", q="How long must an SSO password be?")["job"], "poison": call("submit", q="POISON")["job"]}
    accepted, states, deadline = int((time.monotonic() - t) * 500), {}, time.time() + 240
    while time.time() < deadline and len(states) < 2:  # the retry of an async Lambda waits about a minute
        for n, j in jobs.items():
            i = ddb.get_item(TableName=f"{a.prefix}-cache", Key={"pk": {"S": f"JOB#{j}"}, "sk": {"S": "STATE"}}).get("Item", {})
            if i.get("state", {}).get("S") in ("DONE", "FAILED"):
                states[n] = i["state"]["S"]
        time.sleep(5)
    md += ["", f"**Async:** accepted in about {accepted} ms each. Results: {states}"]
    print(f"::notice title=Async::accepted in ~{accepted} ms, {states}")
    if states != {"normal": "DONE", "poison": "FAILED"}:
        problems.append(f"async states: {states}")

    md += ["", "**Problems:** " + ("; ".join(problems) or "none")]
    pathlib.Path("result.md").write_text("\n".join(md) + "\n")
    for x in problems:
        print(f"::error title=Benchmark::{x}")
    return bool(problems)


if __name__ == "__main__":
    sys.exit(main())

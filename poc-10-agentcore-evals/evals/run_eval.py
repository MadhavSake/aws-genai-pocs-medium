#!/usr/bin/env python3
"""Runs the scenarios against the deployed agents and scores them with AgentCore Evaluations.

    python run_eval.py --runtime-arn ARN --region ap-south-1 [--variant bad --expect-fail] [--limit N]

Spans come back in the agent's own response, so CloudWatch Transaction Search is not needed.
Exit code 0 = gate passed (or, with --expect-fail, the gate caught the worse prompt).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
import uuid
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

HERE = Path(__file__).parent
IST = timezone(timedelta(hours=5, minutes=30))
LEVELS = {
    "Builtin.Correctness": "TRACE",
    "Builtin.GoalSuccessRate": "SESSION",
    "Builtin.TrajectoryAnyOrderMatch": "SESSION",
    "Builtin.ToolSelectionAccuracy": "TOOL_CALL",
    "Builtin.ToolParameterAccuracy": "TOOL_CALL",
}
MAX_TARGETS = 10  # API limit of IDs per evaluate call


def render(value: Any, today: date) -> Any:
    """{{day+N}}, {{weekday+N}} (moved to Monday if it is a weekend), {{monday+N}} / {{friday+N}} (of that week)."""
    if isinstance(value, list):
        return [render(v, today) for v in value]
    if not isinstance(value, str):
        return value

    def sub(m: re.Match) -> str:
        d = today + timedelta(days=int(m[2]))
        if m[1] == "weekday" and d.weekday() > 4:
            d += timedelta(days=7 - d.weekday())
        elif m[1] in ("monday", "friday"):
            d += timedelta(days=(0 if m[1] == "monday" else 4) - d.weekday())
        return d.isoformat()

    return re.sub(r"\{\{(day|weekday|monday|friday)\+(\d+)\}\}", sub, value)


def split_by_agent(docs: list[dict]) -> list[list[dict]]:
    """One span list per agent. A tool choice is judged on what that agent could see: with all spans
    together, the judge calls the supervisor's question redundant because the specialist's tool "already" ran."""
    owner = {d["spanId"]: d["attributes"].get("poc.agent") for d in docs if "startTimeUnixNano" in d}
    agents = [a for a in dict.fromkeys(owner.values()) if a]
    return [[d for d in docs if owner.get(d.get("spanId")) == a] for a in agents]


def build_requests(sc: dict, session_id: str, docs: list[dict]) -> list[tuple[str, dict]]:
    spans = [d for d in docs if "startTimeUnixNano" in d]
    traces = list(dict.fromkeys(d["traceId"] for d in spans))
    base = {"evaluationInput": {"sessionSpans": docs}}
    ctx = {"sessionId": session_id}
    out: list[tuple[str, dict]] = []
    if sc.get("expected_response") and traces:
        ref = {"context": {"spanContext": {**ctx, "traceId": traces[0]}}, "expectedResponse": {"text": sc["expected_response"]}}
        out.append(("Builtin.Correctness", {**base, "evaluationTarget": {"traceIds": traces[:1]}, "evaluationReferenceInputs": [ref]}))
    if sc.get("assertions"):
        ref = {"context": {"spanContext": ctx}, "assertions": [{"text": a} for a in sc["assertions"]]}
        out.append(("Builtin.GoalSuccessRate", {**base, "evaluationReferenceInputs": [ref]}))
    if sc.get("expected_trajectory"):
        ref = {"context": {"spanContext": ctx}, "expectedTrajectory": {"toolNames": sc["expected_trajectory"]}}
        out.append(("Builtin.TrajectoryAnyOrderMatch", {**base, "evaluationReferenceInputs": [ref]}))
    for ev in ("Builtin.ToolSelectionAccuracy", "Builtin.ToolParameterAccuracy"):
        for own in split_by_agent(docs):
            tool_ids = [d["spanId"] for d in own if d.get("attributes", {}).get("gen_ai.operation.name") == "execute_tool"]
            for i in range(0, len(tool_ids), MAX_TARGETS):
                out.append((ev, {"evaluationInput": {"sessionSpans": own}, "evaluationTarget": {"spanIds": tool_ids[i : i + MAX_TARGETS]}}))
    return out


def run_scenario(sc: dict, client: Any, arn: str, variant: str) -> dict:
    session_id = f"eval-{sc['id']}-{uuid.uuid4()}"
    row: dict[str, Any] = {"id": sc["id"], "message": sc["message"], "expected": sc.get("expected_response"), "scores": [], "errors": []}
    try:
        res = client.invoke_agent_runtime(
            agentRuntimeArn=arn, runtimeSessionId=session_id, contentType="application/json", accept="application/json",
            payload=json.dumps({"message": sc["message"], "employee_id": sc["employee_id"], "variant": variant, "trace": True}).encode(),
        )
        body = json.loads(res["response"].read())
        if body.get("error") or not body.get("spans"):
            raise RuntimeError(body.get("error") or "the agent returned no spans")
    except Exception as e:  # noqa: BLE001 - one broken scenario must not hide the others
        row["errors"].append({"evaluator": "invoke", "message": str(e)[:400]})
        return row
    finally:
        try:  # stop paying for the idle session
            client.stop_runtime_session(agentRuntimeArn=arn, runtimeSessionId=session_id)
        except Exception:  # noqa: BLE001
            pass
    row.update(answer=body["answer"], tools=body["tools"], usage=body["usage"])
    for ev, req in build_requests(sc, session_id, body["spans"]):
        try:
            for r in client.evaluate(evaluatorId=ev, **req)["evaluationResults"]:
                if r.get("errorCode") or r.get("value") is None:
                    row["errors"].append({"evaluator": ev, "message": f"{r.get('errorCode')}: {r.get('errorMessage')}"[:400]})
                else:
                    row["scores"].append({"evaluator": ev, "value": r["value"], "label": r.get("label"),
                                          "explanation": (r.get("explanation") or "")[:600], "tokens": r.get("tokenUsage") or {}})
        except Exception as e:  # noqa: BLE001
            row["errors"].append({"evaluator": ev, "message": str(e)[:400]})
    return row


def summarize(rows: list[dict], limits: dict, price_in: float, price_out: float) -> dict:
    values, usage, judge = defaultdict(list), defaultdict(lambda: defaultdict(int)), defaultdict(int)
    errors = 0
    for r in rows:
        errors += len(r["errors"])
        for s in r["scores"]:
            values[s["evaluator"]].append(s["value"])
            for k, v in s["tokens"].items():
                judge[k] += v
        for agent, u in (r.get("usage") or {}).items():
            for k, v in u.items():
                usage[agent][k] += v
    failures = []
    averages = {}
    for ev, minimum in limits["min_average"].items():
        v = values.get(ev)
        averages[ev] = {"average": round(sum(v) / len(v), 3) if v else None, "count": len(v or []), "minimum": minimum}
        if not v:
            failures.append(f"{ev}: no scores")
        elif sum(v) / len(v) < minimum:
            failures.append(f"{ev}: {sum(v) / len(v):.2f} is below {minimum}")
    calls = errors + sum(len(v) for v in values.values())
    broken = bool(calls == 0 or errors / calls > limits["max_failed_calls_ratio"])
    agents = {a: {**u, "costUsd": round((u["inputTokens"] * price_in + u["outputTokens"] * price_out) / 1e6, 6)} for a, u in usage.items()}
    return {"averages": averages, "agents": agents, "judge_tokens": dict(judge), "failed_calls": errors, "calls": calls,
            "broken": broken, "quality_failures": failures, "passed": not failures and not broken}


def report(s: dict, rows: list[dict], variant: str) -> str:
    out = [f"### Agent evaluation: prompt `{variant}`: {'PASS' if s['passed'] else 'FAIL'}", "",
           "| Evaluator | Average | Minimum | Scores |", "|---|---|---|---|"]
    out += [f"| {ev} | {a['average']} | {a['minimum']} | {a['count']} |" for ev, a in s["averages"].items()]
    out += ["", "| Agent | Runs | Input tokens | Output tokens | Latency ms | Model cost USD |", "|---|---|---|---|---|---|"]
    out += [f"| {n} | {a['calls']} | {a['inputTokens']} | {a['outputTokens']} | {a['latencyMs']} | {a['costUsd']} |" for n, a in s["agents"].items()]
    out += ["", f"Failed calls: {s['failed_calls']} of {s['calls']}. Supervisor latency includes the specialists it waited for."]
    weak = [(r["id"], x) for r in rows for x in r["scores"] if x["value"] < 0.5]
    if weak:
        out += ["", "**Low scores**", ""] + [f"- `{i}` {x['evaluator']} = {x['value']}: {x['explanation'][:200]}" for i, x in weak[:15]]
    errs = [(r["id"], e) for r in rows for e in r["errors"]]
    if errs:
        out += ["", "**Errors**", ""] + [f"- `{i}` {e['evaluator']}: {e['message'][:200]}" for i, e in errs[:10]]
    return "\n".join(out) + "\n"


def exit_code(s: dict, expect_fail: bool) -> int:
    # A broken run (API errors) never counts as "the gate caught it".
    if s["broken"]:
        return 2
    return int(bool(s["quality_failures"]) != expect_fail)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--runtime-arn", required=True)
    ap.add_argument("--region", default="ap-south-1")
    ap.add_argument("--variant", choices=["good", "bad"], default="good")
    ap.add_argument("--expect-fail", action="store_true")
    ap.add_argument("--limit", type=int, default=0, help="first N scenarios only (cheap first test)")
    ap.add_argument("--concurrency", type=int, default=3)
    ap.add_argument("--price-in", type=float, default=0.06, help="USD per 1M input tokens (assumption, check the price list)")
    ap.add_argument("--price-out", type=float, default=0.24, help="USD per 1M output tokens (assumption)")
    ap.add_argument("--out", default="results")
    a = ap.parse_args()

    import boto3
    from botocore.config import Config

    client = boto3.client("bedrock-agentcore", region_name=a.region,
                          config=Config(retries={"max_attempts": 5, "mode": "adaptive"}, read_timeout=300))
    today = datetime.now(tz=IST).date()
    scenarios = [{k: render(v, today) for k, v in sc.items()} for sc in json.loads((HERE / "dataset.json").read_text())["scenarios"]]
    scenarios = scenarios[: a.limit] if a.limit else scenarios
    started = time.time()
    with ThreadPoolExecutor(a.concurrency) as pool:
        rows = list(pool.map(lambda sc: run_scenario(sc, client, a.runtime_arn, a.variant), scenarios))
    summary = summarize(rows, json.loads((HERE / "thresholds.json").read_text()), a.price_in, a.price_out)
    summary["seconds"] = round(time.time() - started)
    out = Path(a.out)
    out.mkdir(exist_ok=True)
    (out / f"{a.variant}.json").write_text(json.dumps({"summary": summary, "scenarios": rows}, indent=2, ensure_ascii=False))
    text = report(summary, rows, a.variant)
    (out / f"{a.variant}.md").write_text(text)
    print(text)
    return exit_code(summary, a.expect_fail)


if __name__ == "__main__":
    sys.exit(main())

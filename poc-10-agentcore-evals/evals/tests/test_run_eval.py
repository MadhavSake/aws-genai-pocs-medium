import io
import json
import os
import sys
from datetime import date
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from run_eval import LEVELS, build_requests, exit_code, render, report, run_scenario, summarize  # noqa: E402

HERE = Path(__file__).parents[1]
LIMITS = json.loads((HERE / "thresholds.json").read_text())
DATA = json.loads((HERE / "dataset.json").read_text())["scenarios"]


def span(i, tool=None):
    a = {"session.id": "s", "poc.agent": "supervisor" if tool and tool.startswith("ask_") else "leave_agent"}
    if tool:
        a |= {"gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": tool}
    return {"traceId": "a" * 32, "spanId": f"{i:016x}", "startTimeUnixNano": i, "attributes": a}


def test_render_dates():
    today = date(2026, 12, 30)  # Wednesday
    assert render("{{day+3}}", today) == "2027-01-02"
    assert render("{{weekday+3}}", today) == "2027-01-04"
    assert render(["{{monday+28}} {{friday+28}}"], today) == ["2027-01-25 2027-01-29"]
    assert render(None, today) is None


def test_dataset_is_valid_on_any_start_day():
    assert len({s["id"] for s in DATA}) == len(DATA) == 20
    for d in range(1, 8):
        text = json.dumps([{k: render(v, date(2027, 1, d)) for k, v in s.items()} for s in DATA])
        assert "{{" not in text
        # The short-notice scenario must always be more than 5 working days.
        a, b = date(2027, 1, d).toordinal() + 3, date(2027, 1, d).toordinal() + 14
        assert sum(date.fromordinal(x).weekday() < 5 for x in range(a, b + 1)) > 5


def test_requests_follow_api_limits():
    docs = [span(i, "x") for i in range(12)] + [{"traceId": "a" * 32, "spanId": "b", "body": {}}]
    reqs = build_requests({"expected_response": "a", "assertions": ["b"], "expected_trajectory": ["x"]}, "s", docs)
    assert [e for e, _ in reqs].count("Builtin.ToolSelectionAccuracy") == 2
    assert {e for e, _ in reqs} == set(LEVELS) == set(LIMITS["min_average"])
    assert all(len(r.get("evaluationTarget", {}).get("spanIds", [])) <= 10 for _, r in reqs)


def test_tool_choice_is_judged_per_agent():
    docs = [span(1, "ask_leave_agent"), span(2, "hrtools___x"), {"traceId": "a" * 32, "spanId": f"{2:016x}", "body": {}}]
    reqs = [r for e, r in build_requests({}, "s", docs) if e == "Builtin.ToolSelectionAccuracy"]
    assert [len(r["evaluationInput"]["sessionSpans"]) for r in reqs] == [1, 2]
    assert [r["evaluationTarget"]["spanIds"] for r in reqs] == [[f"{1:016x}"], [f"{2:016x}"]]


def test_requests_match_the_real_api_model():
    import boto3
    from botocore.validate import ParamValidator

    shape = boto3.client("bedrock-agentcore", region_name="ap-south-1").meta.service_model.operation_model("Evaluate").input_shape
    for ev, r in build_requests({"expected_response": "a", "assertions": ["b"], "expected_trajectory": ["x"]}, "s", [span(1, "x")]):
        assert not ParamValidator().validate({"evaluatorId": ev, **r}, shape).has_errors()


def rows(value, errors=0, n=20):
    return [{"id": str(i), "scores": [{"evaluator": e, "value": value, "explanation": "", "tokens": {"totalTokens": 5}} for e in LEVELS],
             "errors": [{"evaluator": "x", "message": "m"}] * errors, "usage": {"supervisor": {"inputTokens": 1_000_000, "outputTokens": 0, "calls": 1, "latencyMs": 5}}}
            for i in range(n)]


def test_gate():
    good, bad, broken = (summarize(r, LIMITS, 0.06, 0.24) for r in (rows(1.0), rows(0.3), rows(1.0, errors=2)))
    assert good["passed"] and good["agents"]["supervisor"]["costUsd"] == 1.2
    assert (exit_code(good, False), exit_code(good, True)) == (0, 1)
    assert (exit_code(bad, False), exit_code(bad, True)) == (1, 0)
    assert exit_code(broken, False) == exit_code(broken, True) == 2
    assert exit_code(summarize([], LIMITS, 0, 0), True) == 2
    assert "FAIL" in report(bad, rows(0.3), "bad")


class FakeClient:
    stopped = 0

    def __init__(self, body):
        self.body = body

    def invoke_agent_runtime(self, **k):
        assert len(k["runtimeSessionId"]) >= 33
        return {"response": io.BytesIO(json.dumps(self.body).encode())}

    def stop_runtime_session(self, **k):
        self.stopped += 1

    def evaluate(self, evaluatorId, **k):
        if evaluatorId == "Builtin.Correctness":
            return {"evaluationResults": [{"errorCode": "Throttled", "errorMessage": "slow"}]}
        return {"evaluationResults": [{"value": 1.0, "label": "Yes"}]}


def test_scenario_keeps_errors_visible_and_stops_session():
    c = FakeClient({"answer": "a", "tools": ["x"], "usage": {}, "spans": [span(1, "x")]})
    r = run_scenario(DATA[0], c, "arn", "good")
    assert len(r["scores"]) == 4 and r["errors"][0]["evaluator"] == "Builtin.Correctness" and c.stopped == 1
    c = FakeClient({"error": "boom"})
    r = run_scenario(DATA[0], c, "arn", "good")
    assert r["errors"][0]["message"] == "boom" and not r["scores"] and c.stopped == 1

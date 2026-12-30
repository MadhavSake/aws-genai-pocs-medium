"""Team tests with a scripted model and fake tools (no AWS)."""

import json
import os
import sys

import pytest
from strands import tool
from strands.models.model import Model

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import telemetry  # noqa: E402
from team import Deps, handle  # noqa: E402

telemetry.setup()
SEEN: list[str] = []


class ScriptedModel(Model):
    def __init__(self, script):
        self.script = script

    def update_config(self, **_):
        pass

    def get_config(self):
        return {}

    async def structured_output(self, *a, **k):  # pragma: no cover
        raise NotImplementedError
        yield

    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        stop = "end_turn"
        yield {"messageStart": {"role": "assistant"}}
        for i, part in enumerate(self.script.pop(0)):
            if part[0] == "text":
                yield {"contentBlockDelta": {"delta": {"text": part[1]}}}
            else:
                stop = "tool_use"
                yield {"contentBlockStart": {"start": {"toolUse": {"toolUseId": f"t{len(self.script)}-{i}", "name": part[1]}}}}
                yield {"contentBlockDelta": {"delta": {"toolUse": {"input": json.dumps(part[2])}}}}
            yield {"contentBlockStop": {}}
        yield {"messageStop": {"stopReason": stop}}
        yield {"metadata": {"usage": {"inputTokens": 100, "outputTokens": 10, "totalTokens": 110}, "metrics": {"latencyMs": 1}}}


@tool(name="hrtools___get_leave_balance")
def get_leave_balance(employee_id: str) -> str:
    """Balance.

    Args:
        employee_id: Employee.
    """
    SEEN.append(employee_id)
    return json.dumps({"annual_balance": 14})


def deps(**scripts):
    models = {k: ScriptedModel(v) for k, v in scripts.items()}
    ref = {"content": {"text": "Up to 10 unused days."}, "location": {"s3Location": {"uri": "s3://b/docs/hr/leave-policy.md"}}}
    return Deps(model=lambda n: models[n], gateway_tools=lambda: [get_leave_balance], retrieve=lambda q: [ref])


@pytest.fixture(autouse=True)
def reset():
    SEEN.clear()
    telemetry.reset()


def both():
    return deps(
        supervisor=[
            [("tool", "ask_leave_agent", {"question": "balance?"}), ("tool", "ask_policy_agent", {"question": "carry forward?"})],
            [("text", "<thinking>x</thinking><response>14 days left, 10 carry forward.</response>")],
        ],
        leave_agent=[[("tool", "hrtools___get_leave_balance", {"employee_id": "E9999"})], [("text", "14 days")]],
        policy_agent=[[("tool", "search_policies", {"query": "carry forward"})], [("text", "10 days")]],
    )


def test_both_specialists_usage_and_identity():
    out = handle({"message": "hi", "employee_id": "E1001"}, "s" * 33, both(), telemetry.collect)
    assert out["answer"] == "14 days left, 10 carry forward."
    assert SEEN == ["E1001"]  # the model asked for E9999; code decides
    assert {k: (v["inputTokens"], v["calls"]) for k, v in out["usage"].items()} == {
        "supervisor": (200, 1), "leave_agent": (200, 1), "policy_agent": (200, 1)}
    assert "spans" not in out


def test_spans_are_one_trace_with_session_and_all_tools():
    out = handle({"message": "hi", "employee_id": "E1001", "trace": True}, "s" * 33, both(), telemetry.collect)
    docs = json.loads(json.dumps(out["spans"]))  # must survive the JSON response
    spans = [d for d in docs if "startTimeUnixNano" in d]
    assert len({d["traceId"] for d in docs}) == 1
    assert {s["attributes"]["session.id"] for s in spans} == {"s" * 33}
    tools = {s["attributes"].get("gen_ai.tool.name") for s in spans} - {None}
    assert tools == {"ask_leave_agent", "ask_policy_agent", "hrtools___get_leave_balance", "search_policies"}
    assert any("body" in d for d in docs)
    names = [s["attributes"].get("gen_ai.tool.name") for s in spans if s["attributes"].get("gen_ai.tool.name")]
    assert names.index("ask_leave_agent") < names.index("hrtools___get_leave_balance")  # start order, not end order
    assert "Signed-in employee: E1001" in json.dumps(docs)
    assert telemetry.collect() == []  # nothing leaks into the next question


@pytest.mark.parametrize("payload", [
    {"message": "", "employee_id": "E1001"},
    {"message": "x" * 1001, "employee_id": "E1001"},
    {"message": "hi", "employee_id": "1001"},
    {"message": "hi", "employee_id": "E1001", "variant": "other"},
])
def test_bad_input(payload):
    assert "error" in handle(payload, "s" * 33, both())


def test_missing_session():
    assert "error" in handle({"message": "hi", "employee_id": "E1001"}, None, both())

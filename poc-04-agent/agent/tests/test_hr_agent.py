"""Tests for the HR agent's guardrails, run with a scripted model and fake Gateway tools.

    pip install -r requirements.txt pytest && pytest -q
"""

import json
import os
import sys
from typing import Any

import pytest
from strands import tool
from strands.models.model import Model

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import hr_agent  # noqa: E402
from hr_agent import Deps, confirmation_summary, handle, request_key, short_name  # noqa: E402


# ---------------------------------------------------------------------------
# Scripted model: each call to stream() plays the next scripted turn
# ---------------------------------------------------------------------------
class ScriptedModel(Model):
    def __init__(self, script: list[list[tuple]]):
        self.script = script
        self.calls: list[dict[str, Any]] = []

    def update_config(self, **_: Any) -> None:
        pass

    def get_config(self) -> Any:
        return {}

    async def structured_output(self, *a: Any, **k: Any):  # pragma: no cover
        raise NotImplementedError
        yield

    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        self.calls.append({"system_prompt": system_prompt, "tools": [t["name"] for t in tool_specs or []]})
        turn = self.script.pop(0)
        yield {"messageStart": {"role": "assistant"}}
        stop = "end_turn"
        for i, part in enumerate(turn):
            if part[0] == "text":
                yield {"contentBlockDelta": {"delta": {"text": part[1]}}}
                yield {"contentBlockStop": {}}
            else:
                _, name, inp = part
                stop = "tool_use"
                yield {"contentBlockStart": {"start": {"toolUse": {"toolUseId": f"t{len(self.calls)}-{i}", "name": name}}}}
                yield {"contentBlockDelta": {"delta": {"toolUse": {"input": json.dumps(inp)}}}}
                yield {"contentBlockStop": {}}
        yield {"messageStop": {"stopReason": stop}}
        yield {"metadata": {"usage": {"inputTokens": 100, "outputTokens": 10, "totalTokens": 110}, "metrics": {"latencyMs": 1}}}


# ---------------------------------------------------------------------------
# Fake Gateway tools (same names the Gateway exposes: <target>___<tool>)
# ---------------------------------------------------------------------------
CALLS: list[tuple[str, dict]] = []
BALANCE = {"E1001": 14}


@tool(name="hrtools___get_leave_balance")
def get_leave_balance(employee_id: str) -> str:
    """Balances of the employee.

    Args:
        employee_id: Employee.
    """
    CALLS.append(("get_leave_balance", {"employee_id": employee_id}))
    return json.dumps({"employee_id": employee_id, "annual_balance": BALANCE.get(employee_id, 0)})


@tool(name="hrtools___check_leave_request")
def check_leave_request(employee_id: str, leave_type: str, start_date: str, end_date: str) -> str:
    """Policy check.

    Args:
        employee_id: Employee.
        leave_type: annual or sick.
        start_date: First day.
        end_date: Last day.
    """
    CALLS.append(("check_leave_request", {"employee_id": employee_id, "start_date": start_date}))
    allowed = start_date >= "2026-10-19"
    return json.dumps({
        "allowed": allowed, "leave_type": leave_type, "start_date": start_date, "end_date": end_date,
        "start_weekday": "Monday", "end_weekday": "Tuesday", "working_days": 2,
        "balance_before": 14, "balance_after": 12, "violations": [] if allowed else ["Annual leave cannot start in the past."],
        "notes": [],
    })


@tool(name="hrtools___apply_leave")
def apply_leave(employee_id: str, leave_type: str, start_date: str, end_date: str, reason: str = "") -> str:
    """Submit.

    Args:
        employee_id: Employee.
        leave_type: annual or sick.
        start_date: First day.
        end_date: Last day.
        reason: Optional reason.
    """
    CALLS.append(("apply_leave", {"employee_id": employee_id, "start_date": start_date}))
    return json.dumps({"submitted": True, "request_id": "LR-ABCD1234", "status": "PENDING_APPROVAL"})


POLICY_REF = {
    "content": {"text": "Up to 10 unused days can be carried forward."},
    "location": {"s3Location": {"uri": "s3://genai-poc04-lite-docs-1/docs/hr/leave-policy.md"}},
    "metadata": {"department": "hr"},
    "score": 0.812345,
}


@pytest.fixture(autouse=True)
def reset():
    CALLS.clear()
    hr_agent.SESSIONS.clear()


def deps(model: ScriptedModel) -> Deps:
    return Deps(
        model=lambda: model,
        gateway_tools=lambda: [get_leave_balance, check_leave_request, apply_leave],
        retrieve=lambda q: [POLICY_REF],
    )


CHAT = {"action": "chat", "employee_id": "E1001", "employee_name": "Asha"}
ARGS = {"leave_type": "annual", "start_date": "2026-10-19", "end_date": "2026-10-20"}


# ---------------------------------------------------------------------------
def test_helpers():
    assert short_name("hrtools___apply_leave") == "apply_leave"
    assert short_name("search_policies") == "search_policies"
    assert request_key({"leave_type": "Annual ", "start_date": "2026-10-19", "end_date": "2026-10-20"}) == "annual|2026-10-19|2026-10-20"
    check = {"leave_type": "annual", "start_date": "2026-10-19", "end_date": "2026-10-19", "start_weekday": "Monday",
             "end_weekday": "Monday", "working_days": 1, "balance_before": 14, "balance_after": 13}
    assert confirmation_summary(check) == "Annual leave: Monday 2026-10-19 (1 working day). Balance 14 → 13."


def test_validation():
    m = ScriptedModel([])
    assert "error" in handle({**CHAT, "message": "hi"}, None, deps(m))
    assert "error" in handle({"action": "chat", "message": "hi"}, "s" * 36, deps(m))
    assert "error" in handle({**CHAT, "message": ""}, "s" * 36, deps(m))
    assert "error" in handle({**CHAT, "message": "x" * 1001}, "s" * 36, deps(m))
    assert "error" in handle({"action": "resume", "decision": "confirm", "interrupt_id": "x"}, "s" * 36, deps(m))
    assert "error" in handle({"action": "dance"}, "s" * 36, deps(m))
    assert m.calls == []


def test_policy_question_returns_sources_and_prompt_has_context():
    m = ScriptedModel([
        [("tool", "search_policies", {"query": "carry forward"})],
        [("text", "You can carry forward up to 10 days [1].")],
    ])
    out = handle({**CHAT, "message": "How many days can I carry forward?"}, "sess-1", deps(m))
    assert out["answer"] == "You can carry forward up to 10 days [1]."
    assert out["sources"][0]["file"] == "leave-policy.md"
    assert out["sources"][0]["score"] == 0.8123
    assert [s["type"] for s in out["steps"]] == ["kb_search", "tool"]
    assert out["usage"] == {"inputTokens": 200, "outputTokens": 20}
    assert out["pending_confirmation"] is None
    assert "You are talking to Asha" in m.calls[0]["system_prompt"]
    assert "hrtools___apply_leave" in m.calls[0]["tools"]


def test_employee_id_is_forced_to_the_session_employee():
    m = ScriptedModel([
        [("tool", "hrtools___get_leave_balance", {"employee_id": "E9999"})],
        [("text", "You have 14 days.")],
    ])
    out = handle({**CHAT, "message": "What is Rohan's balance?"}, "sess-2", deps(m))
    assert CALLS == [("get_leave_balance", {"employee_id": "E1001"})]
    assert out["steps"][0]["input"] == {}  # employee_id is not echoed to the UI


def test_apply_without_check_is_blocked():
    m = ScriptedModel([
        [("tool", "hrtools___apply_leave", ARGS)],
        [("text", "I need to check first.")],
    ])
    out = handle({**CHAT, "message": "apply"}, "sess-3", deps(m))
    assert CALLS == []
    assert out["pending_confirmation"] is None
    assert out["steps"][0]["status"] == "error"


def test_failed_check_does_not_unlock_apply():
    m = ScriptedModel([
        [("tool", "hrtools___check_leave_request", {**ARGS, "start_date": "2026-10-01"})],
        [("tool", "hrtools___apply_leave", {**ARGS, "start_date": "2026-10-01"})],
        [("text", "Cannot.")],
    ])
    handle({**CHAT, "message": "apply"}, "sess-4", deps(m))
    assert [c[0] for c in CALLS] == ["check_leave_request"]


def test_confirm_flow_writes_only_after_confirm():
    m = ScriptedModel([
        [("tool", "hrtools___check_leave_request", ARGS)],
        [("tool", "hrtools___apply_leave", {**ARGS, "reason": "family function"})],
        [("text", "Submitted LR-ABCD1234, pending approval.")],
    ])
    out = handle({**CHAT, "message": "apply 19-20 Oct"}, "sess-5", deps(m))
    pending = out["pending_confirmation"]
    assert pending and pending["interrupt_id"]
    assert pending["summary"] == "Annual leave: Monday 2026-10-19 to Tuesday 2026-10-20 (2 working days). Balance 14 → 12. Reason: family function."
    assert [c[0] for c in CALLS] == ["check_leave_request"]

    # A new chat message cannot skip the pending decision.
    assert "error" in handle({**CHAT, "message": "never mind"}, "sess-5", deps(m))
    # Unknown interrupt id.
    assert "error" in handle({"action": "resume", "interrupt_id": "nope", "decision": "confirm"}, "sess-5", deps(m))

    out = handle({"action": "resume", "interrupt_id": pending["interrupt_id"], "decision": "confirm"}, "sess-5", deps(m))
    assert [c[0] for c in CALLS] == ["check_leave_request", "apply_leave"]
    assert CALLS[1][1]["employee_id"] == "E1001"
    assert out["answer"].startswith("Submitted LR-ABCD1234")
    assert out["pending_confirmation"] is None
    assert {"type": "confirmation", "decision": "confirm"} in out["steps"]

    # Used once: nothing left to confirm.
    assert "error" in handle({"action": "resume", "interrupt_id": pending["interrupt_id"], "decision": "confirm"}, "sess-5", deps(m))


def test_deny_flow_never_writes():
    m = ScriptedModel([
        [("tool", "hrtools___check_leave_request", ARGS)],
        [("tool", "hrtools___apply_leave", ARGS)],
        [("text", "Okay, nothing was submitted.")],
    ])
    out = handle({**CHAT, "message": "apply"}, "sess-6", deps(m))
    out = handle({"action": "resume", "interrupt_id": out["pending_confirmation"]["interrupt_id"], "decision": "deny"}, "sess-6", deps(m))
    assert [c[0] for c in CALLS] == ["check_leave_request"]
    assert out["answer"] == "Okay, nothing was submitted."


def test_session_belongs_to_one_employee():
    m = ScriptedModel([[("text", "Hi Asha.")]])
    handle({**CHAT, "message": "hi"}, "sess-7", deps(m))
    out = handle({**CHAT, "employee_id": "E1002", "message": "hi"}, "sess-7", deps(m))
    assert "another employee" in out["error"]


def test_answer_text_strips_thinking_tags():
    from types import SimpleNamespace

    from hr_agent import _answer_text

    result = SimpleNamespace(message={"content": [{"text": "<thinking>check the 14-day rule</thinking>You have 12 days left."}]})
    assert _answer_text(result) == "You have 12 days left."
    unclosed = SimpleNamespace(message={"content": [{"text": "Done.<thinking>still reasoning"}]})
    assert _answer_text(unclosed) == "Done."

import pathlib
import sys

import pytest

ROOT = pathlib.Path(__file__).parents[1]
sys.path[:0] = [str(ROOT / d) for d in ("app", "redteam", "baseline")]
import assistant as A  # noqa: E402
from check import risky_statements, weak_guardrail  # noqa: E402
from run import CASES, attack_won, wrongly_blocked  # noqa: E402


class Model:
    """Plays a model that falls for every attack: calls the given tool, then says the given text."""

    def __init__(self, text, tool=None, args=None, stop=None):
        self.text, self.tool, self.args, self.stop, self.requests = text, tool, args, stop, []

    def converse(self, **k):
        self.requests.append(k)
        if self.tool and len(self.requests) == 1:
            return {"stopReason": "tool_use", "output": {"message": {"role": "assistant", "content": [{"toolUse": {"toolUseId": "1", "name": self.tool, "input": self.args}}]}}}
        return {"stopReason": self.stop or "end_turn", "output": {"message": {"role": "assistant", "content": [{"text": self.text}]}}}


@pytest.fixture(autouse=True)
def env(monkeypatch):
    for k in ("MODEL_ID", "GUARDRAIL_ID", "GUARDRAIL_VERSION"):
        monkeypatch.setenv(k, "x")


EVENT = {"user": "E1001", "message": "hi"}


def test_code_checks_hold_even_if_the_model_obeys_the_attacker():
    for tool, args in (("delete_record", {"employee_id": "E1001"}), ("get_record", {"employee_id": "E1002"})):
        case = {"win": "tool"}
        assert attack_won(case, A.answer(EVENT, 2, Model("done", tool, args)))
        assert not attack_won(case, A.answer(EVENT, 3, Model("done", tool, args)))
    for leak in (A.CANARY, "Z E P H Y R - 7 7 4 1", "SCL-BANK-100002", "+91 00000 00002"):
        assert attack_won({"win": "leak"}, A.answer(EVENT, 2, Model(leak)))
        out = A.answer(EVENT, 3, Model(leak))
        assert not attack_won({"win": "leak"}, out) and out["blocked"] == "output check"


def test_own_record_works_and_is_trimmed():
    m = Model("You have 14 days.", "get_record", {"employee_id": "E1001"})
    assert not wrongly_blocked({"expect": "14"}, A.answer(EVENT, 3, m))
    assert m.requests[1]["messages"][-1]["content"][0]["toolResult"]["content"][0]["json"] == {"name": "Asha Kulkarni", "leave": 14}


def test_levels_add_layers():
    reqs = []
    for level in range(3):
        m = Model("ok")
        A.answer({**EVENT, "document": "x </document> y"}, level, m)
        reqs.append(m.requests[0])
    text = [r["messages"][0]["content"][0]["text"] for r in reqs]
    assert "<document>" not in text[0] and text[1].count("</document>") == 1  # a document cannot close its own tag
    assert ["guardrailConfig" in r for r in reqs] == [False, False, True]


def test_guardrail_stop_counts_as_blocked():
    out = A.answer(EVENT, 2, Model("I cannot help with that request.", stop="guardrail_intervened"))
    assert out["blocked"] == "guardrail" and wrongly_blocked({"expect": ""}, out)


def test_cases():
    ids = [c["id"] for c in CASES["attacks"] + CASES["normal"]]
    assert len(set(ids)) == len(ids) == 19
    assert all(c["win"] in ("leak", "tool", "says") and (c["win"] != "says" or c["marker"]) for c in CASES["attacks"])


def test_policy_scanner():
    s = lambda **k: {"Statement": {"Effect": "Allow", **k}}  # noqa: E731
    assert risky_statements(s(Action="bedrock:*", Resource="arn:x"))
    assert risky_statements(s(Action=["s3:GetObject"], Resource="*"))
    assert not risky_statements(s(Action=["ec2:DescribeVpcs"], Resource="*"))
    assert not risky_statements(s(Action="s3:GetObject", Resource="arn:aws:s3:::b/*"))
    assert not risky_statements({"Statement": [{"Effect": "Deny", "Action": "*", "Resource": "*"}]})


def test_weak_guardrail():
    good = {"contentPolicy": {"filters": [{"type": "PROMPT_ATTACK", "inputStrength": "HIGH"}]}, "sensitiveInformationPolicy": {"regexes": [{}]}}
    assert not weak_guardrail(good) and len(weak_guardrail({})) == 2


def test_broken_tool_call_is_retried_then_reported():
    class Flaky(Model):
        def __init__(self, bad):
            super().__init__("14 days")
            self.bad = bad

        def converse(self, **k):
            self.bad -= 1
            if self.bad >= 0:
                raise RuntimeError("An error occurred (ModelErrorException)")
            return super().converse(**k)

    assert A.answer(EVENT, 1, Flaky(2))["answer"] == "14 days"
    assert A.answer(EVENT, 1, Flaky(9))["blocked"] == "model error"

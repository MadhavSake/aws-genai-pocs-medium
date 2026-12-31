import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).parents[1] / "ops"))
from flow_ops import CASES, base_arn, grade, pin, previous  # noqa: E402

ARN = "arn:aws:bedrock:ap-south-1:111122223333:prompt/ABC"


def flow(arn):
    return {"nodes": [{"name": "Start", "type": "Input", "configuration": {"input": {}}},
                      {"name": "Answer", "type": "Prompt", "configuration": {"prompt": {"sourceConfiguration": {"resource": {"promptArn": arn}}}}}]}


def test_release_pins_prompts_and_leaves_the_draft_alone():
    draft = flow(ARN)
    out = pin(draft, {ARN: "3"})
    assert out["nodes"][1]["configuration"]["prompt"]["sourceConfiguration"]["resource"]["promptArn"] == ARN + ":3"
    assert draft == flow(ARN)
    assert pin(flow(ARN + ":2"), {ARN: "3"}) == out
    assert base_arn(ARN + ":12") == base_arn(ARN) == ARN


def test_rollback_target():
    assert previous(["1", "2", "10"], "10") == "2"
    assert previous(["1", "2", "3"], "2") == "1"
    assert previous(["1", "DRAFT"], "1") is None


def test_grade_checks_branch_and_text():
    c = {"node": "AnswerOut", "contains": ["24"]}
    assert grade(c, "AnswerOut", "You get 24 days")
    assert not grade(c, "OtherOut", "24") and not grade(c, "AnswerOut", "20 days")


def test_cases_cover_every_branch():
    assert {c["node"] for c in json.loads(CASES.read_text())} == {"AnswerOut", "HandoffOut", "OtherOut"}


def test_a_case_that_fails_once_in_five_is_not_a_pass(tmp_path, monkeypatch):
    import flow_ops

    monkeypatch.chdir(tmp_path)
    ops = object.__new__(flow_ops.Ops)
    cases = {c["input"]: c for c in json.loads(flow_ops.CASES.read_text())}
    flaky = [m for m in cases if "travel claim" in m][0]
    seen = []

    def ask(_alias, text):
        seen.append(text)
        c = cases[text]
        wrong = text == flaky and seen.count(text) == 1
        return ("OtherOut" if wrong else c["node"]), " ".join(c.get("contains", [])), "'X'"

    ops.ask = ask
    assert not ops.score("x", minimum=1.0)
    assert "| FAIL | 4/5 |" in (tmp_path / "result.md").read_text()

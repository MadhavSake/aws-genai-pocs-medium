import importlib
import json
import pathlib
import sys
import time

import boto3
import pytest

ROOT = pathlib.Path(__file__).parents[1]
sys.path[:0] = [str(ROOT / "app"), str(ROOT / "bench")]
import core  # noqa: E402


def SAME(h, a, b):  # the real function, not the one replaced in the fixture
    return h.same_question(a, "x", b)[0]


def test_cache_key():
    k = core.cache_key("a", "v1", "How many days?")
    assert k == core.cache_key("a", "v1", "  how   MANY days ")
    assert len({k, core.cache_key("b", "v1", "How many days?"), core.cache_key("a", "v2", "How many days?")}) == 3


def test_semantic_match_needs_similarity_and_same_codes():
    e = [{"q": "How fast is SEV1?", "answer": "5", "vector": [1.0, 0.0]}]
    assert core.best_match("SEV1, how fast?", [1.0, 0.01], e, 0.9)[0]
    assert core.best_match("How fast is SEV2?", [1.0, 0.0], e, 0.9) == (None, 1.0)
    assert core.best_match("SEV1?", [0.0, 1.0], e, 0.9)[0] is None
    assert core.signature("Can I not work?") != core.signature("Can I work?")
    assert core.best_match("x", [1.0], [], 0.9) == (None, 0.0)


def test_route_and_cost():
    from run import ROUTES
    assert [core.route(q) for q, _ in ROUTES] == [w for _, w in ROUTES]
    full, cached = core.cost("lite", {"inputTokens": 2000, "outputTokens": 50}), core.cost("lite", {"inputTokens": 20, "cacheReadInputTokens": 1980, "outputTokens": 50})
    assert cached < full / 2


class Table:
    def __init__(self):
        self.items = {}

    class meta:
        class client:
            class exceptions:
                class ConditionalCheckFailedException(Exception):
                    pass

    def get_item(self, Key):
        i = self.items.get((Key["pk"], Key["sk"]))
        return {"Item": i} if i else {}

    def put_item(self, Item):
        self.items[(Item["pk"], Item["sk"])] = dict(Item)

    def query(self, **_):
        return {"Items": [i for (p, _s), i in self.items.items() if p.startswith("CACHE#")]}

    def update_item(self, Key, UpdateExpression, ExpressionAttributeNames, ExpressionAttributeValues, ConditionExpression=None):
        i = self.items[(Key["pk"], Key["sk"])]
        if ConditionExpression and i["state"] == "DONE":
            raise self.meta.client.exceptions.ConditionalCheckFailedException
        for part in UpdateExpression.removeprefix("SET ").split(", "):
            n, v = part.split(" = ")
            i[ExpressionAttributeNames[n]] = ExpressionAttributeValues[v]


@pytest.fixture
def app(monkeypatch):
    for k, v in dict(TABLE="t", SMALL_MODEL="micro", LARGE_MODEL="lite", EMBED_MODEL="e", THRESHOLD="0.9", WORKER="w", AWS_DEFAULT_REGION="ap-south-1").items():
        monkeypatch.setenv(k, v)
    sys.modules.pop("handlers", None)
    h = importlib.import_module("handlers")
    h.table, h.calls = Table(), []
    monkeypatch.setattr(h, "embed", lambda t: [1.0, 0.0] if "leave" in t else [0.0, 1.0])
    monkeypatch.setattr(h, "generate", lambda q, size, pc: (h.calls.append((q, size, pc)) or "24 days", {"inputTokens": 10, "outputTokens": 5}))
    h.verdict = True
    monkeypatch.setattr(h, "same_question", lambda *_a: (h.verdict, 0.001))
    return h


def test_ask_uses_caches_before_the_model(app):
    assert app.ask({"q": "annual leave days?"})["served_by"] == "nova micro"
    assert app.ask({"q": "Annual  leave days"})["served_by"] == "exact cache"
    r = app.ask({"q": "days of annual leave?"})
    assert (r["served_by"], r["cost"], len(app.calls)) == ("semantic cache", 0.001, 1)
    assert app.ask({"q": "laptop?"})["served_by"] == "nova micro"
    app.ask({"q": "annual leave days?", "answer_cache": False, "model": "lite"})
    assert app.calls[-1] == ("annual leave days?", "lite", True)


def test_expired_answers_are_not_served(app):
    app.ask({"q": "annual leave days?"})
    for i in app.table.items.values():
        i["expires_at"] = int(time.time()) - 1
    assert app.ask({"q": "annual leave days?"})["served_by"] == "nova micro"


def test_jobs(app, monkeypatch):
    sent = []
    monkeypatch.setattr(app.boto3, "client", lambda *_a, **_k: type("L", (), {"invoke": lambda self, **k: sent.append(json.loads(k["Payload"]))})())
    good, bad = (app.submit({"q": q})["job"] for q in ("password?", "POISON"))
    state = lambda j: app.table.items[(f"JOB#{j}", "STATE")]["state"]  # noqa: E731
    app.worker(sent[0])
    app.worker(sent[0])  # delivered twice
    assert state(good) == "DONE" and len(app.calls) == 1
    with pytest.raises(ValueError):
        app.worker(sent[1])
    app.dead({"requestPayload": sent[1], "responsePayload": {"errorMessage": "simulated"}})
    app.dead({"requestPayload": sent[0]})  # must not overwrite a finished job
    assert (state(bad), state(good)) == ("FAILED", "DONE")


def test_batch_file_and_api_shapes():
    from batch import records
    r = records()
    assert len(r) == 100 == len({x["recordId"] for x in r}) and all(json.dumps(x) for x in r)
    from botocore.validate import ParamValidator
    m = boto3.client("bedrock", region_name="ap-south-1").meta.service_model.operation_model("CreateModelInvocationJob").input_shape
    job = dict(jobName="genai-poc016-lite-1", roleArn="arn:aws:iam::111122223333:role/x", modelId="apac.amazon.nova-micro-v1:0",
               inputDataConfig={"s3InputDataConfig": {"s3Uri": "s3://b/in.jsonl", "s3InputFormat": "JSONL"}}, outputDataConfig={"s3OutputDataConfig": {"s3Uri": "s3://b/out/"}})
    assert not ParamValidator().validate(job, m).has_errors()
    m = boto3.client("bedrock-runtime", region_name="ap-south-1").meta.service_model.operation_model("Converse").input_shape
    assert not ParamValidator().validate({"modelId": "m", "system": [{"text": "x"}, {"cachePoint": {"type": "default"}}], "messages": [{"role": "user", "content": [{"text": "q"}]}]}, m).has_errors()


def test_close_but_different_question_goes_to_the_model(app):
    app.ask({"q": "annual leave days?"})
    app.verdict = False
    r = app.ask({"q": "sick leave days?"})
    assert r["served_by"] == "nova micro" and r["cost"] > 0.001  # the check is paid for as well


def test_unclear_check_means_no(monkeypatch, app):
    import handlers

    monkeypatch.undo()
    monkeypatch.setitem(handlers.ENV, "LARGE_MODEL", "lite")
    for reply, want in (("YES", True), ("yes.", True), ("-> YES", True), ("YESTERDAY", False), ("NO", False), ("It depends", False), ("", False)):
        fake = type("B", (), {"converse": lambda self, _r=reply, **k: {"output": {"message": {"content": [{"text": _r}]}}, "usage": {"inputTokens": 9}}})()
        handlers.bedrock = fake
        mod = importlib.reload(core) and handlers
        assert SAME(mod, "a", "b") is want

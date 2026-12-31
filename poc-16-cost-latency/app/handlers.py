"""Lambda handlers: ask (synchronous), submit / worker / dead (asynchronous)."""

import hashlib
import json
import os
import pathlib
import re
import time
import uuid
from decimal import Decimal

import boto3

import core

ENV = os.environ
DOCS = "\n\n".join(p.read_text() for p in sorted(pathlib.Path(__file__).with_name("docs").glob("*.md")))
SYSTEM = f"""You answer questions of employees of Sahyadri Cloud Labs, a fictional company, only from the policies below.
Answer in one or two short sentences and keep numbers exact. If the policies do not say it, reply: Not in the policies.

{DOCS}"""
VERSION = hashlib.sha256(SYSTEM.encode()).hexdigest()[:12]
DAY = 86400

bedrock = boto3.client("bedrock-runtime")
table = boto3.resource("dynamodb").Table(ENV["TABLE"])


def embed(text: str) -> list[float]:
    r = bedrock.invoke_model(modelId=ENV["EMBED_MODEL"], body=json.dumps({"inputText": text, "dimensions": 256, "normalize": True}))
    return json.loads(r["body"].read())["embedding"]


def generate(q: str, size: str, prompt_cache: bool) -> tuple[str, dict]:
    # Everything BEFORE the cache point must be identical in every call: static text first, the question last.
    system = [{"text": SYSTEM}] + ([{"cachePoint": {"type": "default"}}] if prompt_cache else [])
    r = bedrock.converse(modelId=ENV["LARGE_MODEL" if size == "lite" else "SMALL_MODEL"], system=system,
                         messages=[{"role": "user", "content": [{"text": q}]}], inferenceConfig={"maxTokens": 200, "temperature": 0})
    return "".join(b.get("text", "") for b in r["output"]["message"]["content"]).strip(), r["usage"]


CHECK = """An answer was written for an old question. Can it be sent, unchanged, as the answer to a new question?

YES if the new question asks for the same thing in other words.
NO if the new question is about another place, person, group, level or type.

Old: "When is payday?" Answer: "Salaries are paid on the last working day." New: "On which date do I get my salary?" -> YES
Old: "What does lunch cost in Building A?" Answer: "Lunch costs 90 rupees." New: "What does lunch cost in Building B?" -> NO
Old: "How do I get a parking card?" Answer: "Ask the front desk." New: "I need a parking card, where do I go?" -> YES
Old: "Can interns use the gym?" Answer: "Yes, from 6 pm." New: "Can visitors use the gym?" -> NO

Old: "{old}" Answer: "{answer}" New: "{new}" ->"""


def same_question(old: str, answer: str, new: str) -> tuple[bool, float]:
    """Vectors find the candidate, a very short model call decides. -> (reuse the answer?, cost)"""
    text = CHECK.format(old=old.replace('"', "'"), answer=answer.replace('"', "'"), new=new.replace('"', "'"))
    r = bedrock.converse(modelId=ENV["LARGE_MODEL"], messages=[{"role": "user", "content": [{"text": text}]}], inferenceConfig={"maxTokens": 5, "temperature": 0})
    reply = "".join(x.get("text", "") for x in r["output"]["message"]["content"])
    print(json.dumps({"msg": "check", "reply": reply}))
    return bool(re.match(r"\W*YES\b", reply, re.I)), core.cost("lite", r["usage"])  # anything unclear counts as NO


def ask(event, _=None):
    """{"q", "scope"?, "answer_cache"?: true, "prompt_cache"?: true, "model"?: "auto"|"micro"|"lite"}"""
    started = time.monotonic()
    q = event["q"]
    scope = event.get("scope", "all-employees")
    pk = f"CACHE#{scope}#{VERSION}"
    out = {"similarity": None, "usage": {}, "cost": 0.0}

    def done(**extra):
        out.update(extra, ms=int((time.monotonic() - started) * 1000))
        print(json.dumps({"msg": "ask", "served_by": out["served_by"], "ms": out["ms"], "cost": out["cost"]}))
        return out

    use_cache = event.get("answer_cache", True)
    vector = None
    if use_cache:
        key = core.cache_key(scope, VERSION, q)
        hit = table.get_item(Key={"pk": pk, "sk": key}).get("Item")
        if hit and hit["expires_at"] > time.time():  # TTL deletion can lag behind
            return done(answer=hit["answer"], served_by="exact cache")
        vector = embed(core.normalize(q))
        items = table.query(KeyConditionExpression=boto3.dynamodb.conditions.Key("pk").eq(pk), Limit=200)["Items"]
        entries = [{"q": i["q"], "answer": i["answer"], "vector": [float(x) for x in i["vector"]]} for i in items if i["expires_at"] > time.time()]
        match, top = core.best_match(q, vector, entries, float(ENV["THRESHOLD"]))
        out["similarity"] = round(top, 3)
        if match:
            same, out["check_cost"] = same_question(match["q"], match["answer"], q)
            out["cost"] = out["check_cost"]
        if match and same:
            return done(answer=match["answer"], served_by="semantic cache", matched=match["q"])

    size = event.get("model", "auto")
    size = core.route(q) if size == "auto" else size
    answer, usage = generate(q, size, event.get("prompt_cache", True))
    if use_cache and answer:
        table.put_item(Item={"pk": pk, "sk": key, "q": q, "answer": answer, "vector": [Decimal(str(round(x, 5))) for x in vector], "expires_at": int(time.time()) + DAY})
    return done(answer=answer, served_by=f"nova {size}", usage=usage, cost=out["cost"] + core.cost(size, usage))


def submit(event, _=None):
    """Answers at once with a job ID; the work happens later."""
    job = str(uuid.uuid4())
    table.put_item(Item={"pk": f"JOB#{job}", "sk": "STATE", "state": "QUEUED", "expires_at": int(time.time()) + DAY})
    boto3.client("lambda").invoke(FunctionName=ENV["WORKER"], InvocationType="Event", Payload=json.dumps({"job": job, "q": event["q"]}))
    return {"job": job}


def set_state(job: str, state: str, only_open: bool = False, **more) -> bool:
    names = {"#s": "state"} | {f"#{k}": k for k in more}
    values = {":s": state} | {f":{k}": v for k, v in more.items()}
    args = {"ConditionExpression": "#s <> :done", "ExpressionAttributeValues": values | {":done": "DONE"}} if only_open else {"ExpressionAttributeValues": values}
    try:
        table.update_item(Key={"pk": f"JOB#{job}", "sk": "STATE"}, ExpressionAttributeNames=names,
                          UpdateExpression="SET #s = :s" + "".join(f", #{k} = :{k}" for k in more), **args)
        return True
    except table.meta.client.exceptions.ConditionalCheckFailedException:
        return False


def worker(event, _=None):
    # Lambda may deliver the same event twice: a finished job is not done again.
    if not set_state(event["job"], "RUNNING", only_open=True):
        return
    if "POISON" in event["q"]:
        raise ValueError("simulated failure")
    answer, _usage = generate(event["q"], core.route(event["q"]), True)
    set_state(event["job"], "DONE", answer=answer)


def dead(event, _=None):
    """Called by Lambda after the last retry, with the original event and the error."""
    set_state(event["requestPayload"]["job"], "FAILED", only_open=True, error=str(event.get("responsePayload", {}).get("errorMessage", "unknown"))[:300])

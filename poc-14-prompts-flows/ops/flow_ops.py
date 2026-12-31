"""Test, release and roll back the flow.

    test      score the DRAFT flow against tests/cases.json
    release   test, then freeze prompts + flow as numbered versions and point alias "prod" at them
    rollback  point "prod" at the previous flow version
    cleanup   delete alias and versions (a flow with versions cannot be destroyed)

A flow version keeps its definition, but a prompt ARN without a version means "whatever the draft is now".
So a release pins every prompt to a numbered version first. Otherwise editing a prompt would change production.
"""

import argparse
import copy
import json
import pathlib
import sys
import time
from concurrent.futures import ThreadPoolExecutor

ALIAS = "prod"
REPEATS = 5
DRAFT_ALIAS = "TSTALIASID"  # built-in alias of the working draft
CASES = pathlib.Path(__file__).parents[1] / "tests" / "cases.json"


def base_arn(arn: str) -> str:
    """arn:...:prompt/ID or arn:...:prompt/ID:3 -> without the version."""
    head, _, tail = arn.rpartition("/")
    return f"{head}/{tail.split(':')[0]}"


def pin(definition: dict, versions: dict[str, str]) -> dict:
    """Copy of the definition in which every managed prompt points at a numbered version."""
    out = copy.deepcopy(definition)
    for node in out["nodes"]:
        src = node.get("configuration", {}).get("prompt", {}).get("sourceConfiguration", {}).get("resource")
        if src:
            arn = base_arn(src["promptArn"])
            src["promptArn"] = f"{arn}:{versions[arn]}"
    return out


def previous(versions: list[str], current: str) -> str | None:
    """The newest version older than the current one."""
    older = sorted(int(v) for v in versions if v.isdigit() and int(v) < int(current))
    return str(older[-1]) if older else None


def grade(case: dict, node: str, text: str) -> bool:
    return node == case["node"] and all(w.lower() in text.lower() for w in case.get("contains", []))


class Ops:
    def __init__(self, region: str, flow_id: str):
        import boto3

        self.agent = boto3.client("bedrock-agent", region_name=region)
        self.rt = boto3.client("bedrock-agent-runtime", region_name=region)
        self.flow_id = flow_id

    def prepare(self) -> None:
        self.agent.prepare_flow(flowIdentifier=self.flow_id)
        for _ in range(60):
            f = self.agent.get_flow(flowIdentifier=self.flow_id)
            if f["status"] == "Prepared":
                return
            if f["status"] == "Failed":
                raise RuntimeError(f"flow not valid: {f.get('validations')}")
            time.sleep(2)
        raise TimeoutError("flow was not prepared in 2 minutes")

    def ask(self, alias: str, text: str) -> tuple[str, str, str]:
        r = self.rt.invoke_flow(flowIdentifier=self.flow_id, flowAliasIdentifier=alias, enableTrace=True, inputs=[
            {"nodeName": "Start", "nodeOutputName": "document", "content": {"document": text}}])
        node, out, reason, label = "", "", "", "?"
        for e in r["responseStream"]:
            if "flowOutputEvent" in e:
                node, out = e["flowOutputEvent"]["nodeName"], str(e["flowOutputEvent"]["content"]["document"])
            elif "flowTraceEvent" in e:
                t = e["flowTraceEvent"]["trace"].get("nodeOutputTrace", {})
                if t.get("nodeName") == "Classify":  # the raw answer explains almost every wrong branch
                    label = repr(str(t["fields"][0]["content"]["document"]))
            elif "flowCompletionEvent" in e:
                reason = e["flowCompletionEvent"]["completionReason"]
        return (node or f"no output ({reason})"), out, label

    def score(self, alias: str, minimum: float = 1.0) -> bool:
        """Asks every case REPEATS times. A case passes only if every try is right: one lucky answer proves nothing."""
        cases = json.loads(CASES.read_text())

        def one(c: dict) -> tuple[bool, str, str, str]:
            try:
                node, text, label = self.ask(alias, c["input"])
            except Exception as e:  # noqa: BLE001 - show every failing case
                node, text, label = type(e).__name__, str(e)[:200], "?"
            return grade(c, node, text), node, " ".join(text.split()), label

        with ThreadPoolExecutor(5) as pool:
            tries = list(pool.map(one, [c for c in cases for _ in range(REPEATS)]))
        rows, stable = [], 0
        for i, c in enumerate(cases):
            mine = tries[i * REPEATS:(i + 1) * REPEATS]
            good = sum(t[0] for t in mine)
            stable += good == REPEATS
            shown = next((t for t in mine if not t[0]), mine[0])  # show a wrong try if there is one
            rows.append(f"| {'PASS' if good == REPEATS else 'FAIL'} | {good}/{REPEATS} | {c['input']} | {c['node']} | {shown[1]} (classifier: {shown[3]}) | {shown[2][:140]} |")
            if good < REPEATS:
                print(f"::warning title=Flow case {good}/{REPEATS}::{c['input']} -> {shown[1]}, classifier said {shown[3]}: {shown[2][:200]}")
        name = "draft" if alias == DRAFT_ALIAS else ALIAS
        print(f"::notice title=Flow score ({name})::{stable}/{len(cases)} cases right in all {REPEATS} tries, "
              f"{sum(t[0] for t in tries)}/{len(tries)} single answers right, minimum {minimum:.0%} of cases")
        with open("result.md", "a") as f:
            f.write(f"### Flow score, {name}: {stable}/{len(cases)} cases right in all {REPEATS} tries\n\n"
                    "| | Right | Message | Expected branch | Branch | Output |\n|---|---|---|---|---|---|\n" + "\n".join(rows) + "\n\n")
        return stable / len(cases) >= minimum

    def alias(self) -> dict | None:
        items = self.agent.list_flow_aliases(flowIdentifier=self.flow_id, maxResults=100)["flowAliasSummaries"]
        return next((a for a in items if a["name"] == ALIAS), None)

    def versions(self) -> list[str]:
        return [v["version"] for v in self.agent.list_flow_versions(flowIdentifier=self.flow_id, maxResults=100)["flowVersionSummaries"]
                if v["version"] != "DRAFT"]

    def point(self, version: str) -> str:
        routing = [{"flowVersion": version}]
        a = self.alias()
        if a:
            self.agent.update_flow_alias(flowIdentifier=self.flow_id, aliasIdentifier=a["id"], name=ALIAS, routingConfiguration=routing)
            return a["id"]
        return self.agent.create_flow_alias(flowIdentifier=self.flow_id, name=ALIAS, routingConfiguration=routing)["id"]

    def release(self) -> None:
        flow = self.agent.get_flow(flowIdentifier=self.flow_id)
        draft = flow["definition"]
        keep = {k: flow[k] for k in ("name", "description", "executionRoleArn") if flow.get(k)}
        prompts = {base_arn(n["configuration"]["prompt"]["sourceConfiguration"]["resource"]["promptArn"])
                   for n in draft["nodes"] if n["type"] == "Prompt"}
        pinned = {p: self.agent.create_prompt_version(promptIdentifier=p, description="release")["version"] for p in sorted(prompts)}
        try:
            self.agent.update_flow(flowIdentifier=self.flow_id, definition=pin(draft, pinned), **keep)
            self.prepare()
            version = self.agent.create_flow_version(flowIdentifier=self.flow_id)["version"]
        finally:  # the draft follows the draft prompts again, as Terraform defined it
            self.agent.update_flow(flowIdentifier=self.flow_id, definition=draft, **keep)
            self.prepare()
        alias_id = self.point(version)
        names = ", ".join(f"{p.rsplit('/', 1)[-1]} v{v}" for p, v in pinned.items())
        print(f"::notice title=Released::prod -> flow version {version} (prompts: {names})")
        time.sleep(5)
        if not self.score(alias_id):
            print("::error title=Release::prod scores too low. Run rollback.")
            sys.exit(1)

    def rollback(self) -> None:
        a = self.alias()
        current = a["routingConfiguration"][0]["flowVersion"] if a else None
        target = previous(self.versions(), current) if current else None
        if not target:
            sys.exit("::error title=Rollback::there is no earlier version")
        self.point(target)
        print(f"::notice title=Rolled back::prod: version {current} -> {target}")
        time.sleep(5)
        self.score(a["id"])  # a report, not a gate: a rollback must never be refused

    def cleanup(self) -> None:
        a = self.alias()
        if a:
            self.agent.delete_flow_alias(flowIdentifier=self.flow_id, aliasIdentifier=a["id"])
        for v in self.versions():
            self.agent.delete_flow_version(flowIdentifier=self.flow_id, flowVersion=v, skipResourceInUseCheck=True)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("command", choices=["test", "release", "rollback", "cleanup"])
    p.add_argument("--region", required=True)
    p.add_argument("--flow", required=True)
    a = p.parse_args()
    ops = Ops(a.region, a.flow)
    if a.command in ("test", "release"):
        ops.prepare()
        if not ops.score(DRAFT_ALIAS):
            sys.exit(1)
    if a.command != "test":
        getattr(ops, a.command)()
    elif prod := ops.alias():
        ops.score(prod["id"])  # a report: a change to the role or the models can break versions that are already live


if __name__ == "__main__":
    main()

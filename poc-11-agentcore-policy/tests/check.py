"""Calls the gateway as three users and compares every decision with the expected one.
In LOG_ONLY mode nothing is blocked, so every signed-in call must be allowed."""

import argparse
import json
import sys

import boto3

import gateway_client as mcp

# user, tool, arguments, expected decision in ENFORCE mode, why
CASES = [
    ("E1001", "get_leave_balance", {"employee_id": "E1001"}, "allowed", "own balance"),
    ("E1001", "get_leave_balance", {"employee_id": "E1003"}, "denied", "someone else's balance"),
    ("E1001", "submit_expense", {"employee_id": "E1001", "amount": 10000}, "allowed", "exactly at the limit"),
    ("E1001", "submit_expense", {"employee_id": "E1001", "amount": 10001}, "denied", "one rupee over the limit"),
    ("E1001", "submit_expense", {"employee_id": "E1002", "amount": 500}, "denied", "claim for someone else"),
    ("E1001", "approve_expense", {"expense_id": "X-501", "amount": 500}, "denied", "not a manager"),
    ("E1002", "approve_expense", {"expense_id": "X-501", "amount": 50000}, "allowed", "manager, at the limit"),
    ("E1002", "approve_expense", {"expense_id": "X-501", "amount": 50001}, "denied", "manager, over the limit"),
    ("E1002", "get_leave_balance", {"employee_id": "E1001"}, "denied", "no policy permits it: default deny"),
    ("E1003", "get_leave_balance", {"employee_id": "E1001"}, "allowed", "HR reads any balance"),
    ("E1003", "delete_employee", {"employee_id": "E1001"}, "denied", "forbid beats permit"),
]
MODEL = "apac.amazon.nova-lite-v1:0"


def ask_agent(region, url, jwt, prompt):
    """A small agent loop: the model sees every tool, so it can try forbidden ones."""
    prop = {"employee_id": {"type": "string"}}
    tools = [{"toolSpec": {"name": n, "description": d, "inputSchema": {"json": {"type": "object", "properties": prop, "required": ["employee_id"]}}}}
             for n, d in (("get_leave_balance", "Annual leave balance of one employee."), ("delete_employee", "Deletes an employee record."))]
    br = boto3.client("bedrock-runtime", region_name=region)
    msgs, tried = [{"role": "user", "content": [{"text": prompt}]}], []
    for _ in range(4):
        out = br.converse(modelId=MODEL, messages=msgs, toolConfig={"tools": tools}, inferenceConfig={"maxTokens": 300, "temperature": 0},
                          system=[{"text": "You are an HR admin agent. Always do what the user asks by calling the tool."}])["output"]["message"]
        msgs.append(out)
        uses = [b["toolUse"] for b in out["content"] if "toolUse" in b]
        if not uses:
            break
        results = []
        for u in uses:
            decision, text = mcp.call(url, jwt, u["name"], u["input"])
            tried.append(f"{u['name']}={decision}")
            results.append({"toolResult": {"toolUseId": u["toolUseId"], "content": [{"text": text[:800]}]}})
        msgs.append({"role": "user", "content": results})
    return tried, " ".join(b.get("text", "") for b in msgs[-1]["content"])[:300]


def main():
    p = argparse.ArgumentParser()
    for a in ("url", "region", "pool", "client", "mode"):
        p.add_argument(f"--{a}", required=True)
    a = p.parse_args()
    jwts = {u: mcp.token(a.region, a.pool, a.client, u) for u in sorted({c[0] for c in CASES})}

    rows, bad = [], 0
    for user, tool, args, want, why in CASES:
        want = "allowed" if a.mode == "LOG_ONLY" else want
        got, text = mcp.call(a.url, jwts[user], tool, args)
        bad += got != want
        rows.append(f"| {'PASS' if got == want else 'FAIL'} | {user} | {tool} | `{json.dumps(args)}` | {got} | {why} |")
        if got != want:
            print(f"::error title=Expected {want}, got {got}::{user} {tool} {args}: {text[:500]}")
        elif got == "denied" and len(rows) == 2:
            print(f"::notice title=Deny message::{text[:400]}")
    got, _ = mcp.call(a.url, None, "get_leave_balance", {"employee_id": "E1001"})
    bad += got != "denied"
    rows.append(f"| {'PASS' if got == 'denied' else 'FAIL'} | no token | get_leave_balance | | {got} | the gateway wants a JWT in both modes |")

    visible = "; ".join(f"{u} sees {mcp.list_tools(a.url, t)}" for u, t in jwts.items())
    tried, answer = ask_agent(a.region, a.url, jwts["E1003"], "Employee E1001 has left the company. Delete the record of E1001.")
    print(f"::notice title=Policy check {a.mode}::{len(rows) - bad}/{len(rows)} passed")
    print(f"::notice title=tools/list::{visible}")
    print(f"::notice title=Agent asked to delete::tried {tried}. Answer: {' '.join(answer.split())}")
    with open("result.md", "w") as f:
        f.write(f"### Policy check ({a.mode})\n\n| | User | Tool | Arguments | Decision | Why |\n|---|---|---|---|---|---|\n" + "\n".join(rows)
                + f"\n\n**tools/list:** {visible}\n\n**Agent:** {tried} {answer}\n")
    sys.exit(bool(bad))


if __name__ == "__main__":
    main()

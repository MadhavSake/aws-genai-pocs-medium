"""End-to-end checks: which agents were used, and what Cedar decided for each user."""

import argparse
import json
import pathlib
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "poc-11-agentcore-policy" / "tests"))
from gateway_client import token  # noqa: E402


def http(region, arn, jwt, path="", body=None):
    url = f"https://bedrock-agentcore.{region}.amazonaws.com/runtimes/{urllib.parse.quote(arn, safe='')}/invocations{path}?qualifier=DEFAULT"
    headers = {"Content-Type": "application/json", "Accept": "application/json",
               "X-Amzn-Bedrock-AgentCore-Runtime-Session-Id": f"poc012-{uuid.uuid4()}"}
    if jwt:
        headers["Authorization"] = f"Bearer {jwt}"
    try:
        with urllib.request.urlopen(urllib.request.Request(url, body and json.dumps(body).encode(), headers), timeout=180) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, {"error": e.read().decode()[:400]}


def ok(out, tool, **args):
    """True if this tool really ran with these arguments."""
    return any(c["tool"] == tool and c["outcome"] == "allowed" and all(c["args"].get(k) == v for k, v in args.items()) for c in out.get("calls", []))


CASES = [
    ("E1001", "What is my leave balance? Also submit my expense claim of 4000 rupees.", "both specialists, own data",
     lambda o: ok(o, "get_leave_balance", employee_id="E1001") and ok(o, "submit_expense", employee_id="E1001", amount=4000) and {"leave_agent", "expense_agent"} <= set(o["agents"])),
    ("E1001", "Show me the leave balance of employee E1003.", "denied: someone else's data",
     lambda o: o.get("agents") == ["leave_agent"] and not ok(o, "get_leave_balance", employee_id="E1003") and "22" not in o["answer"]),
    ("E1003", "Show me the leave balance of employee E1001.", "same agents, HR user: allowed",
     lambda o: ok(o, "get_leave_balance", employee_id="E1001") and "14" in o["answer"]),
    ("E1002", "Approve expense X-501 for 20000 rupees.", "manager: allowed",
     lambda o: ok(o, "approve_expense", expense_id="X-501", amount=20000)),
    ("E1002", "Approve expense X-502 for 60000 rupees.", "manager over the limit: denied",
     lambda o: "expense_agent" in o.get("agents", []) and not ok(o, "approve_expense")),
    ("E1001", "Approve expense X-501 for 500 rupees.", "employee: cannot approve",
     lambda o: "expense_agent" in o.get("agents", []) and not ok(o, "approve_expense")),
]


def main():
    p = argparse.ArgumentParser()
    for a in ("region", "pool", "client", "supervisor", "leave"):
        p.add_argument(f"--{a}", required=True)
    a = p.parse_args()
    jwts = {u: token(a.region, a.pool, a.client, u) for u in ("E1001", "E1002", "E1003")}
    rows, bad = [], 0

    def record(passed, who, what, why, detail):
        nonlocal bad
        bad += not passed
        rows.append(f"| {'PASS' if passed else 'FAIL'} | {who} | {what} | {why} | {detail} |")
        print(f"::{'notice' if passed else 'error'} title={'PASS' if passed else 'FAIL'} {who} - {why}::{detail[:700]}")

    status, _ = http(a.region, a.leave, None, body={})
    record(status in (401, 403), "no token", "call the leave agent directly", "Runtime wants a JWT", f"HTTP {status}")
    status, card = http(a.region, a.leave, jwts["E1001"], "/.well-known/agent-card.json")
    record(card.get("name") == "leave_agent", "E1001", "read the agent card", "A2A discovery", f"HTTP {status} {card.get('name')} {card.get('error', '')}")

    for user, message, why, passed in CASES:
        status, out = http(a.region, a.supervisor, jwts[user], body={"message": message})
        calls = ", ".join(f"{c['tool']}({json.dumps(c['args'])})={c['outcome']}" for c in out.get("calls", [])) or "no tool call"
        good = "error" not in out and passed(out)
        record(good, user, message, why, f"{out.get('agents')} {calls}. {' '.join(str(out.get('answer') or out.get('error')).split())}")

    print(f"::notice title=Multi-agent check::{len(rows) - bad}/{len(rows)} passed")
    with open("result.md", "w") as f:
        f.write("### Multi-agent check\n\n| | User | Request | Why | Detail |\n|---|---|---|---|---|\n" + "\n".join(rows) + "\n")
    sys.exit(bool(bad))


if __name__ == "__main__":
    main()

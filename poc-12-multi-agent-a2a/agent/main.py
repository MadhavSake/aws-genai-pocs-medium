"""POC 12: one code package, three AgentCore Runtimes. AGENT_ROLE decides which agent this is.

    user JWT ──► supervisor (HTTP, :8080)
                   ├─ A2A message/send + same JWT ──► leave agent   (A2A, :9000) ─┐
                   └─ A2A message/send + same JWT ──► expense agent (A2A, :9000) ─┤
                                        Gateway (MCP) + same JWT ◄────────────────┘ ──► Cedar ──► tools

The user's token travels the whole way, so Cedar decides for the USER, not for an agent's own role.
AgentCore Runtime has already validated the JWT before this code runs.
"""

from __future__ import annotations

import base64
import json
import logging
import os
import urllib.parse
import urllib.request
import uuid

import uvicorn
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

logging.basicConfig(level=logging.INFO, format="%(message)s")
log = logging.getLogger("poc012")

ROLE = os.environ.get("AGENT_ROLE", "supervisor")
REGION = os.environ.get("AWS_REGION", "ap-south-1")
MODEL_ID = os.environ.get("MODEL_ID", "apac.amazon.nova-lite-v1:0")
GATEWAY_URL = os.environ.get("GATEWAY_URL", "")
SESSION_HEADER = "x-amzn-bedrock-agentcore-runtime-session-id"

SPECIALISTS = {
    "leave_agent": {
        "description": "Looks up annual leave balances.",
        "tools": {"get_leave_balance"},
        "prompt": "You are the leave specialist. Use get_leave_balance to answer.",
    },
    "expense_agent": {
        "description": "Submits and approves expense claims.",
        "tools": {"submit_expense", "approve_expense"},
        "prompt": "You are the expense specialist. submit_expense creates a claim for an employee; approve_expense approves an existing claim by its ID.",
    },
}
COMMON = """ The signed-in user is employee {user}. If they do not name an employee, use {user}.
Call the tool for what was asked, at most once. If you have no tool for it, or a call is denied, say the user is not allowed to do that.
Never invent a result."""
SUPERVISOR = """You are the HR help desk supervisor. The signed-in user is employee {user}.
You have two specialists: ask_leave_agent (leave balances) and ask_expense_agent (submit or approve expenses).
Send each part of the request to the right specialist, with every name, ID and amount. Use both when the request needs both.
Do not decide yourself who is allowed: the specialists report that. Answer only from what they return, short and clear."""


def username(bearer: str) -> str:
    """Read (not verify: Runtime already did) the username claim, to tell the model who is asking."""
    payload = bearer.split(" ", 1)[-1].split(".")[1]
    return json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))["username"]


def run_agent(prompt: str, tools: list, message: str, calls: list | None = None) -> str:
    from strands import Agent
    from strands.hooks import AfterToolCallEvent
    from strands.models import BedrockModel

    model = BedrockModel(model_id=MODEL_ID, region_name=REGION, temperature=0.0, max_tokens=600,
                         additional_request_fields={"inferenceConfig": {"topK": 1}})
    agent = Agent(name=ROLE, model=model, system_prompt=prompt, tools=tools, callback_handler=None)

    def after(event: AfterToolCallEvent) -> None:
        text = json.dumps(event.result, default=str)
        outcome = "allowed" if "tools-lambda" in text else "denied" if "enied" in text or "not allowed" in text else "error"
        calls.append({"agent": ROLE, "tool": event.tool_use["name"].split("___")[-1], "args": event.tool_use["input"], "outcome": outcome})

    if calls is not None:
        agent.add_hook(after, AfterToolCallEvent)
    content = agent(message).message.get("content") or []
    text = "".join(b.get("text", "") for b in content)
    return text.split("</thinking>")[-1].replace("<response>", "").replace("</response>", "").strip()  # Nova sometimes leaks these tags


# ---------------------------------------------------------------------------
# Specialist: an A2A server whose tools come from the Gateway, with the caller's token
# ---------------------------------------------------------------------------
def specialist(message: str, bearer: str) -> tuple[str, list]:
    from mcp.client.streamable_http import streamablehttp_client
    from strands.tools.mcp import MCPClient

    spec, calls = SPECIALISTS[ROLE], []
    client = MCPClient(lambda: streamablehttp_client(GATEWAY_URL, headers={"Authorization": bearer}))
    with client:
        # Cedar already filters this list: a user never sees a tool that no policy could allow them.
        tools = [t for t in client.list_tools_sync() if t.tool_name.split("___")[-1] in spec["tools"]]
        answer = run_agent(spec["prompt"] + COMMON.format(user=username(bearer)), tools, message, calls)
    return answer, calls


async def a2a(request: Request) -> JSONResponse:
    body = await request.json()
    reply = {"jsonrpc": "2.0", "id": body.get("id")}
    if body.get("method") != "message/send":
        return JSONResponse({**reply, "error": {"code": -32601, "message": "Only message/send is supported"}})
    text = " ".join(p.get("text", "") for p in body["params"]["message"]["parts"] if p.get("kind") == "text")
    answer, calls = await run_in_threadpool(specialist, text, request.headers["authorization"])
    log.info(json.dumps({"msg": "specialist", "role": ROLE, "calls": calls}))
    artifact = {"artifactId": str(uuid.uuid4()), "name": "agent_response",
                "parts": [{"kind": "text", "text": answer}, {"kind": "data", "data": {"calls": calls}}]}
    return JSONResponse({**reply, "result": {
        "kind": "task", "id": str(uuid.uuid4()), "contextId": request.headers.get(SESSION_HEADER, str(uuid.uuid4())),
        "status": {"state": "completed"}, "artifacts": [artifact]}})


async def agent_card(_: Request) -> JSONResponse:
    spec = SPECIALISTS[ROLE]
    return JSONResponse({
        "name": ROLE, "description": spec["description"], "version": "1.0.0", "protocolVersion": "0.3.0",
        "url": os.environ.get("AGENTCORE_RUNTIME_URL", "http://localhost:9000/"), "preferredTransport": "JSONRPC",
        "capabilities": {"streaming": False}, "defaultInputModes": ["text"], "defaultOutputModes": ["text"],
        "skills": [{"id": t, "name": t, "description": t.replace("_", " "), "tags": ["hr"]} for t in sorted(spec["tools"])]})


# ---------------------------------------------------------------------------
# Supervisor: calls the specialists over A2A and passes the user's token on
# ---------------------------------------------------------------------------
def send_a2a(arn: str, text: str, bearer: str, session_id: str) -> tuple[str, list]:
    url = f"https://bedrock-agentcore.{REGION}.amazonaws.com/runtimes/{urllib.parse.quote(arn, safe='')}/invocations?qualifier=DEFAULT"
    message = {"role": "user", "messageId": str(uuid.uuid4()), "parts": [{"kind": "text", "text": text}]}
    body = json.dumps({"jsonrpc": "2.0", "id": "1", "method": "message/send", "params": {"message": message}}).encode()
    req = urllib.request.Request(url, body, {"Content-Type": "application/json", "Accept": "application/json",
                                             "Authorization": bearer, SESSION_HEADER: session_id})
    with urllib.request.urlopen(req, timeout=120) as r:
        out = json.loads(r.read())
    if "error" in out:
        raise RuntimeError(out["error"].get("message", "A2A error"))
    parts = out["result"]["artifacts"][0]["parts"]
    return (" ".join(p["text"] for p in parts if p["kind"] == "text"),
            [c for p in parts if p["kind"] == "data" for c in p["data"]["calls"]])


def supervisor(message: str, bearer: str, session_id: str) -> dict:
    from strands import tool

    used, calls = [], []

    def ask(name: str, question: str) -> str:
        answer, tool_calls = send_a2a(os.environ[f"{name.upper()}_ARN"], question, bearer, session_id)
        used.append(name)
        calls.extend(tool_calls)
        return answer

    @tool
    def ask_leave_agent(question: str) -> str:
        """Ask the leave specialist about annual leave balances.

        Args:
            question: The full question, with the employee ID if one was named.
        """
        return ask("leave_agent", question)

    @tool
    def ask_expense_agent(question: str) -> str:
        """Ask the expense specialist to submit or approve an expense.

        Args:
            question: The full request, with expense ID, employee ID and amount if they were named.
        """
        return ask("expense_agent", question)

    answer = run_agent(SUPERVISOR.format(user=username(bearer)), [ask_leave_agent, ask_expense_agent], message)
    return {"answer": answer, "agents": used, "calls": calls}


async def invocations(request: Request) -> JSONResponse:
    message = (await request.json()).get("message")
    if not isinstance(message, str) or not 0 < len(message) <= 1000:
        return JSONResponse({"error": "message must be 1-1000 characters"}, status_code=400)
    out = await run_in_threadpool(supervisor, message, request.headers["authorization"], request.headers[SESSION_HEADER])
    log.info(json.dumps({"msg": "supervisor", "agents": out["agents"], "calls": out["calls"]}))
    return JSONResponse(out)


async def ping(_: Request) -> JSONResponse:
    return JSONResponse({"status": "Healthy"})


routes = [Route("/ping", ping)]
if ROLE == "supervisor":
    routes.append(Route("/invocations", invocations, methods=["POST"]))
else:
    routes += [Route("/", a2a, methods=["POST"]), Route("/.well-known/agent-card.json", agent_card)]
app = Starlette(routes=routes)

if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=8080 if ROLE == "supervisor" else 9000, log_level="warning")

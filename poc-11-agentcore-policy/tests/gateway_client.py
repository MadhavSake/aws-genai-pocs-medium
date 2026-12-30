"""Small helpers: sign in a demo user and call an AgentCore Gateway over MCP (JSON-RPC)."""

import json
import re
import secrets
import urllib.error
import urllib.request

import boto3


def token(region: str, pool: str, client: str, user: str) -> str:
    """Give the demo user a new random password and sign in. The password is never printed or stored."""
    idp = boto3.client("cognito-idp", region_name=region)
    password = secrets.token_urlsafe(24) + "aA1!"
    idp.admin_set_user_password(UserPoolId=pool, Username=user, Password=password, Permanent=True)
    r = idp.admin_initiate_auth(UserPoolId=pool, ClientId=client, AuthFlow="ADMIN_USER_PASSWORD_AUTH",
                                AuthParameters={"USERNAME": user, "PASSWORD": password})
    return r["AuthenticationResult"]["AccessToken"]


def rpc(url: str, jwt: str | None, method: str, params: dict | None = None) -> dict:
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    if jwt:
        headers["Authorization"] = f"Bearer {jwt}"
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(url, body, headers), timeout=60) as r:
            raw, status = r.read().decode(), r.status
    except urllib.error.HTTPError as e:
        raw, status = e.read().decode(), e.code
    m = re.search(r"^data:\s*(\{.*)$", raw, re.M)  # the reply can be plain JSON or one SSE event
    try:
        out = json.loads(m.group(1) if m else raw)
    except ValueError:
        out = {"error": {"message": raw[:300]}}
    return {"http": status, **out}


def call(url: str, jwt: str | None, tool: str, args: dict) -> tuple[str, str]:
    """-> ("allowed" | "denied" | "error", text). allowed = the Lambda really ran."""
    r = rpc(url, jwt, "tools/call", {"name": f"hrtools___{tool}", "arguments": args})
    text = json.dumps(r.get("result") or r.get("error") or r)
    if "tools-lambda" in text:
        return "allowed", text
    if r["http"] in (401, 403) or re.search(r"denied|not allowed|authoriz|forbidden|policy", text, re.I):
        return "denied", text
    return "error", text


def list_tools(url: str, jwt: str) -> list[str]:
    r = rpc(url, jwt, "tools/list")
    return sorted(t["name"].split("___")[-1] for t in (r.get("result") or {}).get("tools", []))

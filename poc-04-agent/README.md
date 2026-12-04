# POC 04 – HR assistant on Amazon Bedrock AgentCore (Strands + Gateway + Memory)

An agent for the fictional Sahyadri Cloud Labs that does three things in one conversation:

1. **Chats** normally, like POC 01.
2. **Answers policy questions** from a knowledge base (the POC 02 documents on S3 Vectors), with citations.
3. **Acts** through tools: shows the employee's leave balance, checks a leave request against company rules and, after the employee clicks **Confirm**, submits it.

```
Browser ──► chat Lambda (function URL, x-poc-key) ──InvokeAgentRuntime (SigV4)──► AgentCore Runtime
              binds runtime session ↔ employee                                     Strands agent (Python 3.13)
                                                                                    │  model: Nova Lite (Converse)
                                                                                    │  hooks: identity · check-before-apply ·
                                                                                    │         confirmation interrupt
                                                                                    ├─► search_policies ──► Knowledge Base (S3 Vectors)
                                                                                    ├─► AgentCore Gateway (MCP, AWS_IAM)
                                                                                    │      └─► tools Lambda (hr.mjs rules) ──► DynamoDB
                                                                                    └─► AgentCore Memory (conversation history)
```

Why AgentCore and not Bedrock Agents: Bedrock Agents (classic) is in maintenance mode and no longer accepts new accounts (`CreateAgent` returns 403 for accounts without prior use).

## What it shows

| Topic | Where |
|---|---|
| Strands agent on AgentCore Runtime, direct code deployment (zip, no container) | [`agent/`](agent), [`scripts/build.sh`](scripts/build.sh), `aws_bedrockagentcore_agent_runtime` in [`lite/agentcore.tf`](lite/agentcore.tf) |
| Lambda exposed as MCP tools through AgentCore Gateway, IAM (SigV4) inbound auth | `aws_bedrockagentcore_gateway`, `aws_bedrockagentcore_gateway_target`, [`app/lambda/tools.mjs`](app/lambda/tools.mjs) |
| Human-in-the-loop with Strands interrupts | `LeaveGuard.before_tool` in [`agent/hr_agent.py`](agent/hr_agent.py) |
| Guardrails in code with hooks (identity injection, check-before-apply) | `LeaveGuard` |
| Conversation history in AgentCore Memory | `AgentCoreMemorySessionManager` in [`agent/main.py`](agent/main.py) |
| Policy rules as code (14 days' notice, balance, overlaps, weekends) | `evaluateLeave()` in [`app/lambda/hr.mjs`](app/lambda/hr.mjs) |
| Testing an agent without a model | [`agent/tests`](agent/tests): a scripted model drives real Strands tool calls and interrupts |

## How a leave application flows

1. The employee asks: "Apply annual leave on 9 November".
2. The model calls `check_leave_request`. The `LeaveGuard` hook first overwrites `employee_id` with the signed-in employee, so the model can never act for someone else. The tool returns `allowed` with the working days and the balance after.
3. The model calls `apply_leave`. The hook checks that `check_leave_request` passed for exactly these dates (otherwise the call is cancelled), then raises a Strands **interrupt**. The agent stops; the response carries `pending_confirmation` with a summary.
4. The UI shows a card. **Confirm** or **Cancel** sends `/api/confirm`, which resumes the same runtime session with an `interruptResponse`.
5. On confirm, the tool call runs: Gateway → tools Lambda, which re-checks every rule and writes the request and the new balance in one DynamoDB transaction. On cancel, the call is cancelled and nothing is written.

The model never decides whether a write happens; code and the employee do.

## Security model (lite)

| Boundary | Enforced by |
|---|---|
| Who the employee is | Chat API (demo picker + shared key in lite; Cognito in a prod-ready stack). It binds each runtime session ID to one employee in DynamoDB. |
| Which employee a tool acts for | Hook in agent code sets `employee_id`; the model's value is ignored. |
| Who can call the tools | Gateway has `AWS_IAM` auth: only the runtime role may call it. Only the Gateway role may invoke the tools Lambda. |
| Whether a write is allowed | Rules in `hr.mjs`, checked in the tool even after confirmation. |
| Whether a write happens | Interrupt + explicit confirm. A pending confirmation must be answered before the next message; it is used once. |

## Gotchas this POC handles

- **AgentCore names allow no hyphens.** Runtime and memory names follow `[a-zA-Z][a-zA-Z0-9_]*`, so they are `genai_poc04_lite_*` while everything else keeps `genai-poc04-lite-*`.
- **Direct code deployment needs linux/arm64 wheels.** `scripts/build.sh` uses `pip install --platform manylinux2014_aarch64 --only-binary=:all:` and builds a reproducible zip (sorted entries, fixed timestamps) uploaded under its MD5, so Terraform redeploys the runtime only when the code changes.
- **Gateway tool names are prefixed** with the target name (`hrtools___apply_leave`); the agent and the Lambda strip the prefix.
- **No hyphen in the Gateway target name when the model is Nova.** With target `hr-tools` every Nova Lite / Micro tool call failed with `Model produced invalid sequence as part of ToolUse` (streaming or not, any temperature); `hr_tools___…` or a plain name worked 3/3 (probe `scripts/nova_tool_probe.py`, workflow `nova tool-use probe`, 2026-12-01). The target is now `hrtools`.
- **SigV4 to the Gateway** uses `mcp-proxy-for-aws` with service name `bedrock-agentcore`.
- **Runtime sessions are sticky.** One microVM per runtime session, so the agent object (and a pending interrupt) stays in memory between the chat call and the confirm call. If the session ends (idle timeout, default 15 minutes), AgentCore Memory restores the conversation but the pending confirmation is gone; the employee asks again.
- **New accounts can start with an AgentCore Runtime quota of zero.** On this account `CreateAgentRuntime` returned `ServiceQuotaExceededException: maxAgents limit exceeded`, while Gateway and its Lambda target were created fine. Check **Service Quotas → Amazon Bedrock AgentCore** and request an increase (or ask AWS Support) before the first deploy.
- **AgentCore Memory may be blocked on new accounts.** `CreateMemory` returned `AccessDenied ... Contact customer support` on this account, so Memory is behind `enable_memory` (default `false`). Without it the conversation lives only in the runtime session; turn it on once AWS Support enables it.
- **Runtime log group.** The service creates `/aws/bedrock-agentcore/runtimes/<runtime-id>-DEFAULT`. The deploy role cannot delete it (its name contains `genai_poc04`, not `genai-poc04`), so `inventory` lists it after a destroy; delete it by hand or widen the bootstrap role.

## Deploy (GitHub Actions)

**Actions → deploy poc-04-agent lite → Run workflow**:

| Action | Does |
|---|---|
| `plan` | Builds the packages, shows changes (also runs on every push touching this POC, the docs or the KB module) |
| `apply` | Builds, deploys, ingests the docs, runs both smoke tests |
| `ingest` | Re-syncs the knowledge base, then the agent smoke test |
| `test` | Smoke tests only |
| `destroy` | Removes everything; then run the `inventory` workflow |

Smoke test, **tools** (invokes the tools Lambda with the same event and client context the Gateway sends, no model involved): balance lookup, the 14-day notice rule, `apply_leave` refusing a rule-breaking request, unknown employee.

Smoke test, **agent** (skipped with a warning while the models are not authorized): small talk, a policy answer that used the knowledge base, a balance answer via `get_leave_balance`, a long leave with 3 days' notice refused without a confirmation card, a one-day request that produces a confirmation card and writes only after `/api/confirm` (cleaned up afterwards), and 401 without the key.

Every `apply` resets the demo employees' balances to `demo_employees`.

## Run the tests locally

```bash
cd poc-04-agent/agent && pip install -r requirements.txt pytest && pytest -q
```

## API

```
POST /api/chat    {"employeeId":"E1001","employeeName":"Asha","message":"...","sessionId":"..."?}
POST /api/confirm {"employeeId":"E1001","sessionId":"...","interruptId":"...","decision":"confirm|deny"}
  → {"sessionId","answer","sources":[...],"pendingConfirmation":{interruptId,summary,details}|null,
     "steps":[...],"usage":{inputTokens,outputTokens},"latencyMs"}
GET  /api/employees   (key required)   GET /api/health
```

## Cost

Pay-per-use. AgentCore Runtime bills CPU and memory only while a session is active (an idle microVM is stopped after the idle timeout); Gateway and Memory bill per call/event; Nova Lite tokens for 2–4 model calls per message. For this demo that is cents per day of testing. Idle cost is S3 storage. Destroy when you are done.

## Requires

Bedrock model access in `ap-south-1` for the agent model (`apac.amazon.nova-lite-v1:0` by default; override with the repo variable `BEDROCK_AGENT_MODEL_ID`) and **Titan Text Embeddings V2**. AgentCore Runtime, Gateway and Memory are available in Mumbai.

## Next

- Compare with the **AgentCore harness** (config-defined agent) for the same use case, and its export to Strands code.
- `prod-ready`: Cognito → AgentCore Runtime JWT auth, Gateway interceptor or Cedar policies per tool, Bedrock Guardrail on the model, streaming responses, long-term memory strategies, evaluations.

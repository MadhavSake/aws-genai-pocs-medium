// POC 04 tests: leave rules, the Gateway tools Lambda and the chat API in front
// of AgentCore Runtime, with an in-memory DynamoDB and a scripted agent.
// CI copies app/lambda/*, app/web/index.html and this file into one folder,
// installs the SDK clients, then runs it. (The agent's own guardrails are
// tested in agent/tests with pytest.)
import assert from "node:assert/strict";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { BedrockAgentCoreClient } from "@aws-sdk/client-bedrock-agentcore";

Object.assign(process.env, {
  AWS_REGION: "ap-south-1",
  HR_TABLE: "genai-poc04-lite-hr",
  TODAY_OVERRIDE: "2026-10-17", // a Saturday
  AGENT_RUNTIME_ARN: "arn:aws:bedrock-agentcore:ap-south-1:111122223333:runtime/genai_poc04_lite_hr_agent-AbC123",
  ACCESS_KEY: "test-key",
  DEMO_EMPLOYEES: "E1001,E1002,E9999",
});

// ---------------------------------------------------------------------------
// In-memory DynamoDB (just enough of the document client)
// ---------------------------------------------------------------------------
const items = new Map();
const k = (key) => `${key.pk}|${key.sk}`;
const seed = () => {
  items.clear();
  for (const p of [
    { pk: "EMP#E1001", sk: "PROFILE", name: "Asha Kulkarni", manager: "Vikram Joshi", annual_balance: 14, sick_balance: 10 },
    { pk: "EMP#E1002", sk: "PROFILE", name: "Rohan Deshpande", manager: "Vikram Joshi", annual_balance: 3, sick_balance: 12 },
  ]) items.set(k(p), { ...p });
};
seed();
const ccf = () => Object.assign(new Error("conditional check failed"), { name: "ConditionalCheckFailedException" });

DynamoDBDocumentClient.prototype.send = async function (cmd) {
  const name = cmd.constructor.name;
  const i = cmd.input;
  if (name === "GetCommand") return { Item: structuredClone(items.get(k(i.Key))) };
  if (name === "QueryCommand") {
    const pk = i.ExpressionAttributeValues[":pk"];
    const prefix = i.ExpressionAttributeValues[":req"];
    return { Items: [...items.values()].filter((it) => it.pk === pk && it.sk.startsWith(prefix)).map((x) => structuredClone(x)) };
  }
  if (name === "PutCommand") {
    if (i.ConditionExpression === "attribute_not_exists(pk)" && items.has(k(i.Item))) throw ccf();
    items.set(k(i.Item), structuredClone(i.Item));
    return {};
  }
  if (name === "DeleteCommand") {
    const old = items.get(k(i.Key));
    items.delete(k(i.Key));
    return { Attributes: old };
  }
  if (name === "TransactWriteCommand") {
    const [{ Update: u }, { Put: p }] = i.TransactItems;
    const prof = items.get(k(u.Key));
    const field = u.ExpressionAttributeNames["#b"];
    const d = u.ExpressionAttributeValues[":d"];
    if (!prof || prof[field] < d || items.has(k(p.Item))) {
      throw Object.assign(new Error("cancelled"), { name: "TransactionCanceledException" });
    }
    prof[field] -= d;
    items.set(k(p.Item), structuredClone(p.Item));
    return {};
  }
  throw new Error(`unexpected ${name}`);
};

const hr = await import("./hr.mjs");
// ---------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------
assert.equal(hr.workingDays("2026-10-19", "2026-10-23"), 5); // Mon-Fri
assert.equal(hr.workingDays("2026-10-17", "2026-10-18"), 0); // weekend
assert.equal(hr.workingDays("2026-10-16", "2026-10-19"), 2); // Fri-Mon
assert.equal(hr.parseDate("2026-02-30"), null);
assert.equal(hr.addDays("2026-10-17", 14), "2026-10-31");
assert.equal(hr.weekday("2026-10-17"), "Saturday");

const profile = { annual_balance: 14, sick_balance: 10 };
let c = hr.evaluateLeave({ leaveType: "annual", startDate: "2026-10-19", endDate: "2026-10-20", profile });
assert.equal(c.allowed, true);
assert.equal(c.working_days, 2);
assert.equal(c.balance_after, 12);

// 6 working days with 2 days' notice: blocked by the 14-day rule, with the earliest valid start.
c = hr.evaluateLeave({ leaveType: "annual", startDate: "2026-10-19", endDate: "2026-10-26", profile });
assert.equal(c.allowed, false);
assert.match(c.violations.join(" "), /14 calendar days.*2026-10-31/);

// Same length with enough notice: allowed, needs manager approval.
c = hr.evaluateLeave({ leaveType: "Annual", startDate: "2026-11-02", endDate: "2026-11-09", profile });
assert.equal(c.allowed, true);
assert.match(c.notes.join(" "), /manager/);

// Exactly 5 working days does not need notice.
assert.equal(hr.evaluateLeave({ leaveType: "annual", startDate: "2026-10-19", endDate: "2026-10-23", profile }).allowed, true);

assert.match(hr.evaluateLeave({ leaveType: "annual", startDate: "2026-10-10", endDate: "2026-10-12", profile }).violations.join(), /past/);
assert.match(hr.evaluateLeave({ leaveType: "annual", startDate: "2026-11-02", endDate: "2026-11-30", profile }).violations.join(), /Not enough annual/);
assert.match(hr.evaluateLeave({ leaveType: "annual", startDate: "2026-10-20", endDate: "2026-10-19", profile }).violations.join(), /before/);
assert.match(hr.evaluateLeave({ leaveType: "annual", startDate: "2026-10-24", endDate: "2026-10-25", profile }).violations.join(), /no working days/);
assert.match(hr.evaluateLeave({ leaveType: "casual", startDate: "2026-10-19", endDate: "2026-10-19", profile }).violations.join(), /Leave type/);
assert.match(hr.evaluateLeave({ leaveType: "annual", startDate: "19/10/2026", endDate: "2026-10-19", profile }).violations.join(), /YYYY-MM-DD/);
assert.match(
  hr.evaluateLeave({
    leaveType: "annual", startDate: "2026-10-20", endDate: "2026-10-21", profile,
    existing: [{ request_id: "LR-1", start_date: "2026-10-21", end_date: "2026-10-22", status: "PENDING_APPROVAL" }],
  }).violations.join(),
  /Overlaps existing request LR-1/,
);
// Sick leave: past week allowed, future not, >3 days needs a certificate.
c = hr.evaluateLeave({ leaveType: "sick", startDate: "2026-10-12", endDate: "2026-10-16", profile });
assert.equal(c.allowed, true);
assert.match(c.notes.join(), /medical certificate/);
assert.match(hr.evaluateLeave({ leaveType: "sick", startDate: "2026-10-20", endDate: "2026-10-20", profile }).violations.join(), /in advance/);
assert.match(hr.evaluateLeave({ leaveType: "sick", startDate: "2026-10-01", endDate: "2026-10-01", profile }).violations.join(), /at most 7 days/);


const tools = await import("./tools.mjs");

// ---------------------------------------------------------------------------
// Tools Lambda (Gateway Lambda target: event = arguments, tool name in client context)
// ---------------------------------------------------------------------------
const ctx = (name) => ({ clientContext: { custom: { bedrockAgentCoreToolName: `hrtools___${name}` } } });
assert.equal(tools.toolName(ctx("apply_leave")), "apply_leave");
assert.equal(tools.toolName({ clientContext: { Custom: { bedrockAgentCoreToolName: "x___get_leave_balance" } } }), "get_leave_balance");

let r = await tools.handler({ employee_id: "E1001" }, ctx("get_leave_balance"));
assert.equal(r.annual_balance, 14);
assert.equal(r.today, "2026-10-17");

r = await tools.handler({ employee_id: "E1001", leave_type: "annual", start_date: "2026-10-19", end_date: "2026-10-26" }, ctx("check_leave_request"));
assert.equal(r.allowed, false);
assert.match(r.violations.join(" "), /14 calendar days/);

r = await tools.handler({ employee_id: "1001" }, ctx("get_leave_balance"));
assert.match(r.error, /employee_id/);
r = await tools.handler({ employee_id: "E1001" }, ctx("delete_everything"));
assert.match(r.error, /Unknown tool/);
r = await tools.handler({ employee_id: "E1001" }, {});
assert.match(r.error, /Unknown tool/);

// apply_leave re-checks the rules itself: a rule-breaking request writes nothing.
r = await tools.handler({ employee_id: "E1001", leave_type: "annual", start_date: "2026-10-19", end_date: "2026-10-26" }, ctx("apply_leave"));
assert.equal(r.submitted, false);
assert.equal(items.get("EMP#E1001|PROFILE").annual_balance, 14);
r = await tools.handler({ employee_id: "E1001", leave_type: "annual", start_date: "2026-10-19", end_date: "2026-10-20", reason: "x" }, ctx("apply_leave"));
assert.equal(r.submitted, true);
assert.equal(items.get("EMP#E1001|PROFILE").annual_balance, 12);
seed();

// ---------------------------------------------------------------------------
// Atomic apply
// ---------------------------------------------------------------------------
let a = await hr.applyLeave("E1002", { leaveType: "annual", startDate: "2026-10-19", endDate: "2026-10-20", reason: "x" });
assert.equal(a.submitted, true);
assert.match(a.request_id, /^LR-[0-9A-F]{8}$/);
assert.equal(a.status, "PENDING_APPROVAL");
assert.equal(items.get("EMP#E1002|PROFILE").annual_balance, 1);
a = await hr.applyLeave("E1002", { leaveType: "annual", startDate: "2026-10-21", endDate: "2026-10-22" });
assert.equal(a.submitted, false); // balance 1, needs 2
a = await hr.applyLeave("E1002", { leaveType: "annual", startDate: "2026-10-20", endDate: "2026-10-20" });
assert.match(a.violations.join(), /Overlaps/);
assert.equal((await hr.leaveSummary("E1002")).requests.length, 1);
seed();


// ---------------------------------------------------------------------------
// Chat API with a scripted AgentCore Runtime
// ---------------------------------------------------------------------------
const runtimeCalls = [];
let replies = [];
let failNext = null;
BedrockAgentCoreClient.prototype.send = async function (cmd) {
  const input = cmd.input;
  runtimeCalls.push({ ...input, payload: JSON.parse(Buffer.from(input.payload).toString("utf8")) });
  if (failNext) { const e = new Error("boom"); e.name = failNext; failNext = null; throw e; }
  const next = replies.shift();
  if (!next) throw new Error("runtime script exhausted");
  return { response: { transformToString: async () => JSON.stringify(next) }, contentType: "application/json" };
};

const { handler } = await import("./chat.mjs");
const ev = (method, path, b, headers = { "x-poc-key": "test-key" }) => ({
  rawPath: path,
  requestContext: { http: { method } },
  headers: { "content-type": "application/json", ...headers },
  body: b === undefined ? undefined : typeof b === "string" ? b : JSON.stringify(b),
});
const parse = (res) => JSON.parse(res.body);
const post = (path, b) => handler(ev("POST", path, b));
const agentReply = (extra = {}) => ({
  answer: "ok", pending_confirmation: null, sources: [], steps: [], usage: { inputTokens: 900, outputTokens: 40 }, stop_reason: "end_turn", ...extra,
});

// UI, health, employees, auth, validation
r = await handler(ev("GET", "/"));
assert.equal(r.statusCode, 200);
assert.match(r.body, /Sahyadri HR assistant/);
r = await handler(ev("GET", "/api/health"));
assert.equal(parse(r).agentRuntime, "genai_poc04_lite_hr_agent-AbC123");
r = await handler(ev("GET", "/api/employees", undefined, {}));
assert.equal(r.statusCode, 401);
r = await handler(ev("GET", "/api/employees"));
assert.deepEqual(parse(r).employees.map((e) => e.employeeId), ["E1001", "E1002"]); // unknown IDs skipped
r = await handler(ev("POST", "/api/chat", { message: "hi", employeeId: "E1001" }, {}));
assert.equal(r.statusCode, 401);
assert.equal((await post("/api/chat", "{nope")).statusCode, 400);
assert.equal((await post("/api/chat", { message: "hi" })).statusCode, 400);
assert.equal((await post("/api/chat", { message: "", employeeId: "E1001" })).statusCode, 400);
assert.equal((await post("/api/chat", { message: "x".repeat(1001), employeeId: "E1001" })).statusCode, 400);
assert.equal((await post("/api/chat", { message: "hi", employeeId: "E1001", sessionId: "short" })).statusCode, 400);
assert.equal((await handler(ev("GET", "/nope"))).statusCode, 404);
assert.equal(runtimeCalls.length, 0);

// 1. New chat: session created and bound; employee passed to the agent.
replies = [agentReply({
  answer: "Up to 10 days [1].",
  sources: [{ n: 1, file: "leave-policy.md", department: "hr", score: 0.81, excerpt: "..." }],
  steps: [{ type: "kb_search", query: "carry forward", hits: 1 }],
})];
r = await post("/api/chat", { message: "carry forward?", employeeId: "E1001", employeeName: "Asha" });
assert.equal(r.statusCode, 200);
let d = parse(r);
assert.equal(d.answer, "Up to 10 days [1].");
assert.equal(d.sources[0].file, "leave-policy.md");
assert.equal(d.pendingConfirmation, null);
assert.deepEqual(d.usage, { inputTokens: 900, outputTokens: 40 });
const sessionId = d.sessionId;
assert.match(sessionId, /^[0-9a-f-]{36}$/);
let call = runtimeCalls.at(-1);
assert.equal(call.agentRuntimeArn, process.env.AGENT_RUNTIME_ARN);
assert.equal(call.qualifier, "DEFAULT");
assert.equal(call.runtimeSessionId, sessionId);
assert.deepEqual(call.payload, { action: "chat", message: "carry forward?", employee_id: "E1001", employee_name: "Asha" });
assert.equal(items.get(`SESSION#${sessionId}|OWNER`).employee_id, "E1001");

// Another employee cannot continue Asha's session (checked before the agent is called).
const before = runtimeCalls.length;
assert.equal((await post("/api/chat", { message: "hi", employeeId: "E1002", sessionId })).statusCode, 409);
assert.equal(runtimeCalls.length, before);

// 2. Pending confirmation is passed through.
replies = [agentReply({
  answer: "Please confirm.",
  pending_confirmation: { interrupt_id: "v1:before_tool_call:t2-0:abc", summary: "Annual leave: Monday 2026-10-19 (1 working day). Balance 14 → 13.", details: { working_days: 1 } },
  stop_reason: "interrupt",
})];
d = parse(await post("/api/chat", { message: "apply 19 Oct", employeeId: "E1001", sessionId }));
assert.equal(d.pendingConfirmation.interruptId, "v1:before_tool_call:t2-0:abc");
assert.match(d.pendingConfirmation.summary, /Balance 14 → 13/);

// 3. Confirm: resumes the agent with the decision.
assert.equal((await post("/api/confirm", { employeeId: "E1001", sessionId, interruptId: "v1:before_tool_call:t2-0:abc", decision: "maybe" })).statusCode, 400);
assert.equal((await post("/api/confirm", { employeeId: "E1001", interruptId: "v1:before_tool_call:t2-0:abc", decision: "confirm" })).statusCode, 400);
replies = [agentReply({ answer: "Submitted LR-1234ABCD.", steps: [{ type: "confirmation", decision: "confirm" }] })];
d = parse(await post("/api/confirm", { employeeId: "E1001", sessionId, interruptId: "v1:before_tool_call:t2-0:abc", decision: "confirm" }));
assert.equal(d.answer, "Submitted LR-1234ABCD.");
assert.deepEqual(runtimeCalls.at(-1).payload, { action: "resume", interrupt_id: "v1:before_tool_call:t2-0:abc", decision: "confirm" });

// 4. Agent-side errors map to HTTP status.
replies = [{ error: "nothing to confirm (expired or already answered)" }];
r = await post("/api/confirm", { employeeId: "E1001", sessionId, interruptId: "v1:before_tool_call:t2-0:abc", decision: "confirm" });
assert.equal(r.statusCode, 409);
replies = [{ error: "message must be 1-1000 characters" }];
assert.equal((await post("/api/chat", { message: "hi", employeeId: "E1001", sessionId })).statusCode, 400);

// 5. Runtime errors become 502 with the error name only.
failNext = "AccessDeniedException";
r = await post("/api/chat", { message: "hi", employeeId: "E1001", sessionId });
assert.equal(r.statusCode, 502);
assert.match(parse(r).error, /AccessDeniedException/);

console.log("poc-04 handler tests passed");

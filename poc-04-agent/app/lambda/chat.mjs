// POC 04 – chat API in front of the HR agent on AgentCore Runtime (Lambda, Node.js 22)
//
// Behind a Lambda function URL (payload v2), shared key in x-poc-key.
//
// POST /api/chat    {"message", "employeeId", "employeeName"?, "sessionId"?}
// POST /api/confirm {"sessionId", "employeeId", "interruptId", "decision": "confirm|deny"}
//   response: {"sessionId","answer","sources":[...],"pendingConfirmation":{interruptId,summary,details}|null,
//              "steps":[...],"usage":{...},"latencyMs"}
// GET  /api/employees  demo employees for the "act as" picker (needs the key)
// GET  /api/health
// GET  /               UI (index.html bundled with the function)
//
//   browser ─► this API ─InvokeAgentRuntime (SigV4)─► AgentCore Runtime: Strands agent
//                                                         ├─► knowledge base
//                                                         └─► Gateway (MCP) ─► tools Lambda ─► DynamoDB
//
// This API is the trust boundary for identity: it picks the employee (a demo
// picker in lite; a Cognito token in a prod-ready stack), binds each runtime
// session to that employee, and passes employee_id to the agent. The agent's
// code, not the model, puts it into every HR tool call.

import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from "@aws-sdk/client-bedrock-agentcore";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { bindSession, listEmployees, sessionOwner, todayIst } from "./hr.mjs";

const env = process.env;
const AGENT_RUNTIME_ARN = env.AGENT_RUNTIME_ARN;
const ACCESS_KEY = env.ACCESS_KEY;
const MAX_INPUT_CHARS = Number(env.MAX_INPUT_CHARS || 1000);
const SESSION_TTL_SECONDS = Number(env.SESSION_TTL_SECONDS || 3600);

const SESSION_ID_RE = /^[0-9a-f-]{36}$/; // runtime session IDs must be at least 33 characters
const EMPLOYEE_ID_RE = /^E\d{4}$/;
const INTERRUPT_ID_RE = /^[\w:.-]{8,300}$/;

let INDEX_HTML = null;
try {
  INDEX_HTML = readFileSync(new URL("./index.html", import.meta.url), "utf8");
} catch {
  INDEX_HTML = null;
}

const agentcore = new BedrockAgentCoreClient({});

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
const SECURITY_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };

function json(statusCode, body) {
  return { statusCode, headers: { "content-type": "application/json", ...SECURITY_HEADERS }, body: JSON.stringify(body) };
}

function normalize(event) {
  const headers = {};
  for (const [k, v] of Object.entries(event.headers || {})) headers[k.toLowerCase()] = v;
  return { method: event.requestContext?.http?.method || event.httpMethod || "", path: event.rawPath || event.path || "", headers };
}

function keyMatches(provided) {
  if (!ACCESS_KEY || typeof provided !== "string") return false;
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(ACCESS_KEY).digest();
  return timingSafeEqual(a, b);
}

function readBody(event) {
  const raw = event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : event.body || "";
  return JSON.parse(raw);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Agent call
// ---------------------------------------------------------------------------
export async function invokeAgent(sessionId, payload) {
  const res = await agentcore.send(
    new InvokeAgentRuntimeCommand({
      agentRuntimeArn: AGENT_RUNTIME_ARN,
      qualifier: "DEFAULT",
      runtimeSessionId: sessionId,
      contentType: "application/json",
      accept: "application/json",
      payload: Buffer.from(JSON.stringify(payload)),
    }),
  );
  const text = await res.response.transformToString();
  const out = JSON.parse(text);
  if (out?.error) {
    // The agent validates too; "pending"/"another employee"/"nothing to confirm" are conflicts.
    throw new HttpError(/pending|another employee|nothing to confirm/.test(out.error) ? 409 : 400, out.error);
  }
  return out;
}

function shape(sessionId, out) {
  const p = out.pending_confirmation;
  return {
    sessionId,
    answer: out.answer || "",
    pendingConfirmation: p ? { interruptId: p.interrupt_id, summary: p.summary, details: p.details } : null,
    sources: out.sources || [],
    steps: out.steps || [],
    usage: out.usage || { inputTokens: 0, outputTokens: 0 },
    stopReason: out.stop_reason,
  };
}

async function resolveSession(sessionId, employeeId) {
  if (!sessionId) {
    const id = randomUUID();
    await bindSession(id, employeeId, SESSION_TTL_SECONDS);
    return id;
  }
  if (!SESSION_ID_RE.test(sessionId)) throw new HttpError(400, "invalid sessionId");
  const owner = await sessionOwner(sessionId);
  if (owner !== employeeId) throw new HttpError(409, "session expired or belongs to another employee; start a new chat");
  return sessionId;
}

function validateEmployee(employeeId) {
  if (typeof employeeId !== "string" || !EMPLOYEE_ID_RE.test(employeeId)) throw new HttpError(400, "employeeId is required (for example E1001)");
  return employeeId;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
async function chat(body) {
  const employeeId = validateEmployee(body.employeeId);
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message || message.length > MAX_INPUT_CHARS) throw new HttpError(400, `message must be 1-${MAX_INPUT_CHARS} characters`);
  const sessionId = await resolveSession(body.sessionId, employeeId);
  const employeeName = typeof body.employeeName === "string" ? body.employeeName.slice(0, 60) : undefined;
  const out = await invokeAgent(sessionId, { action: "chat", message, employee_id: employeeId, employee_name: employeeName });
  return shape(sessionId, out);
}

async function confirm(body) {
  const employeeId = validateEmployee(body.employeeId);
  if (!INTERRUPT_ID_RE.test(body.interruptId || "")) throw new HttpError(400, "invalid interruptId");
  if (!["confirm", "deny"].includes(body.decision)) throw new HttpError(400, "decision must be confirm or deny");
  if (!body.sessionId) throw new HttpError(400, "invalid sessionId");
  const sessionId = await resolveSession(body.sessionId, employeeId);
  const out = await invokeAgent(sessionId, { action: "resume", interrupt_id: body.interruptId, decision: body.decision });
  return shape(sessionId, out);
}

export const handler = async (event) => {
  const req = normalize(event);

  if (req.method === "GET" && INDEX_HTML && (req.path === "/" || req.path === "/index.html")) {
    return {
      statusCode: 200,
      headers: { "content-type": "text/html; charset=utf-8", ...SECURITY_HEADERS, "cache-control": "no-cache", "x-frame-options": "DENY" },
      body: INDEX_HTML,
    };
  }
  if (req.method === "GET" && req.path.endsWith("/api/health")) {
    return json(200, { ok: true, agentRuntime: AGENT_RUNTIME_ARN?.split("/").pop(), today: todayIst() });
  }

  const routes = { "GET /api/employees": null, "POST /api/chat": chat, "POST /api/confirm": confirm };
  const route = Object.keys(routes).find((r) => {
    const [m, p] = r.split(" ");
    return req.method === m && req.path.endsWith(p);
  });
  if (!route) return json(404, { error: "not found" });
  if (!keyMatches(req.headers["x-poc-key"])) return json(401, { error: "invalid access key" });

  const started = Date.now();
  try {
    if (route === "GET /api/employees") return json(200, { employees: await listEmployees() });

    let body;
    try {
      body = readBody(event);
    } catch {
      return json(400, { error: "body must be JSON" });
    }
    const result = await routes[route](body || {});
    const latencyMs = Date.now() - started;
    console.log(
      JSON.stringify({
        msg: "agent_request",
        route,
        employeeId: body.employeeId,
        tools: result.steps.filter((s) => s.type === "tool").map((s) => s.name),
        kbSearches: result.steps.filter((s) => s.type === "kb_search").length,
        pending: Boolean(result.pendingConfirmation),
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        latencyMs,
      }),
    );
    return json(200, { latencyMs, ...result });
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, { error: err.message });
    console.error("agent call failed", route, err.name, err.message);
    return json(502, { error: `agent call failed (${err.name})` });
  }
};

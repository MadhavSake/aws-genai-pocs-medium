// POC 01 – chat backend (Lambda, Node.js 22, response streaming)
//
// Works behind either front door:
//   lite:       Lambda function URL (payload v2), shared key in x-poc-key
//   prod-ready: API Gateway REST API in STREAM mode (payload v1), Cognito
//               authorizer validates the ID token before the function runs
//
// POST /api/chat   {"sessionId": "...", "message": "..."}
//   response: application/x-ndjson, one JSON object per line:
//     {"type":"delta","text":"..."}            streamed model output
//     {"type":"done","usage":{...},"stopReason":"...","quota":{...}}
//     {"type":"error","message":"..."}
// GET  /api/health
// GET  /            UI (only when index.html is bundled with the function)

import { BedrockRuntimeClient, ConverseStreamCommand } from "@aws-sdk/client-bedrock-runtime";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  QueryCommand,
  BatchWriteCommand,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

const env = process.env;
const MODEL_ID = env.MODEL_ID;
const TABLE_NAME = env.TABLE_NAME;
const AUTH_MODE = env.AUTH_MODE || "key"; // "key" | "cognito"
const ACCESS_KEY = env.ACCESS_KEY;
const SYSTEM_PROMPT = env.SYSTEM_PROMPT || "You are a helpful assistant.";
const MAX_TOKENS = Number(env.MAX_TOKENS || 512);
const MAX_TURNS = Number(env.MAX_TURNS || 10);
const MAX_INPUT_CHARS = Number(env.MAX_INPUT_CHARS || 2000);
const HISTORY_TTL_DAYS = Number(env.HISTORY_TTL_DAYS || 7);
const USAGE_TABLE = env.USAGE_TABLE || "";
const DAILY_TOKEN_LIMIT = Number(env.DAILY_TOKEN_LIMIT || 0);
const GUARDRAIL_ID = env.GUARDRAIL_ID || "";
const GUARDRAIL_VERSION = env.GUARDRAIL_VERSION || "DRAFT";

const SESSION_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

// The UI is bundled next to this file when no CDN serves it. Non-secret
// runtime config (Cognito domain, client ID) is injected into the page.
let INDEX_HTML = null;
try {
  INDEX_HTML = readFileSync(new URL("./index.html", import.meta.url), "utf8").replace(
    "__UI_CONFIG__",
    env.UI_CONFIG || "{}",
  );
} catch {
  INDEX_HTML = null;
}

// Clients are created once per execution environment and reused across invocations.
const bedrock = new BedrockRuntimeClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// ---------------------------------------------------------------------------
// Request helpers (function URL payload v2 and API Gateway REST payload v1)
// ---------------------------------------------------------------------------
function normalize(event) {
  const headers = {};
  for (const [k, v] of Object.entries(event.headers || {})) headers[k.toLowerCase()] = v;
  return {
    method: event.requestContext?.http?.method || event.httpMethod || "",
    path: event.rawPath || event.path || "",
    headers,
    claims: event.requestContext?.authorizer?.claims || null,
  };
}

function keyMatches(provided) {
  if (!ACCESS_KEY || typeof provided !== "string") return false;
  // Hash both sides so the comparison is constant-time regardless of length.
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(ACCESS_KEY).digest();
  return timingSafeEqual(a, b);
}

// Returns the caller's user ID, or null if the request is not authenticated.
function authenticate(req) {
  if (AUTH_MODE === "cognito") {
    // API Gateway has already verified the token; this is defence in depth.
    return req.claims?.sub ? req.claims.sub : null;
  }
  return keyMatches(req.headers["x-poc-key"]) ? "shared-key" : null;
}

function sendJson(responseStream, statusCode, body) {
  const out = awslambda.HttpResponseStream.from(responseStream, {
    statusCode,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
  out.write(JSON.stringify(body));
  out.end();
}

function readBody(event) {
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : event.body || "";
  return JSON.parse(raw);
}

// ---------------------------------------------------------------------------
// Chat history
// ---------------------------------------------------------------------------
// Load the last MAX_TURNS pairs and shape them the way the Converse API
// expects: first message from the user, roles strictly alternating, and the
// history ending with an assistant turn (the new user message comes next).
async function loadHistory(sessionKey) {
  const res = await ddb.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "session_id = :s",
      ExpressionAttributeValues: { ":s": sessionKey },
      ScanIndexForward: false,
      Limit: MAX_TURNS * 2,
    }),
  );

  const messages = [];
  for (const item of (res.Items || []).reverse()) {
    const last = messages[messages.length - 1];
    if (!last && item.role !== "user") continue;
    if (last && last.role === item.role) continue;
    messages.push({ role: item.role, content: [{ text: item.text }] });
  }
  if (messages.length && messages[messages.length - 1].role === "user") messages.pop();
  return messages;
}

async function saveTurn(sessionKey, userText, assistantText) {
  const now = Date.now();
  const expiresAt = Math.floor(now / 1000) + HISTORY_TTL_DAYS * 86400;
  const item = (offset, role, text) => ({
    PutRequest: {
      Item: { session_id: sessionKey, ts: now + offset, role, text, expires_at: expiresAt },
    },
  });
  await ddb.send(
    new BatchWriteCommand({
      RequestItems: {
        [TABLE_NAME]: [item(0, "user", userText), item(1, "assistant", assistantText)],
      },
    }),
  );
}

// ---------------------------------------------------------------------------
// Per-user daily token quota (prod-ready only)
// ---------------------------------------------------------------------------
function quotaKey(userId) {
  return `${userId}#${new Date().toISOString().slice(0, 10)}`; // UTC day
}

async function tokensUsedToday(userId) {
  if (!USAGE_TABLE || !DAILY_TOKEN_LIMIT) return 0;
  const res = await ddb.send(new GetCommand({ TableName: USAGE_TABLE, Key: { pk: quotaKey(userId) } }));
  return Number(res.Item?.tokens || 0);
}

async function addTokens(userId, tokens) {
  if (!USAGE_TABLE || !DAILY_TOKEN_LIMIT || !tokens) return;
  await ddb.send(
    new UpdateCommand({
      TableName: USAGE_TABLE,
      Key: { pk: quotaKey(userId) },
      UpdateExpression: "ADD tokens :t SET expires_at = :e",
      ExpressionAttributeValues: { ":t": tokens, ":e": Math.floor(Date.now() / 1000) + 3 * 86400 },
    }),
  );
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------
export const handler = awslambda.streamifyResponse(async (event, responseStream) => {
  const req = normalize(event);

  if (req.method === "GET" && INDEX_HTML && (req.path === "/" || req.path === "/index.html")) {
    const out = awslambda.HttpResponseStream.from(responseStream, {
      statusCode: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
      },
    });
    out.write(INDEX_HTML);
    out.end();
    return;
  }
  if (req.method === "GET" && req.path.endsWith("/api/health")) {
    return sendJson(responseStream, 200, {
      ok: true,
      model: MODEL_ID,
      auth: AUTH_MODE,
      guardrail: Boolean(GUARDRAIL_ID),
      dailyTokenLimit: DAILY_TOKEN_LIMIT || null,
    });
  }
  if (req.method !== "POST" || !req.path.endsWith("/api/chat")) {
    return sendJson(responseStream, 404, { error: "not found" });
  }

  const userId = authenticate(req);
  if (!userId) {
    return sendJson(responseStream, 401, {
      error: AUTH_MODE === "cognito" ? "sign in required" : "invalid access key",
    });
  }

  let body;
  try {
    body = readBody(event);
  } catch {
    return sendJson(responseStream, 400, { error: "body must be JSON" });
  }

  const sessionId = typeof body?.sessionId === "string" ? body.sessionId : "";
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!SESSION_ID_RE.test(sessionId)) {
    return sendJson(responseStream, 400, { error: "invalid sessionId" });
  }
  if (!message || message.length > MAX_INPUT_CHARS) {
    return sendJson(responseStream, 400, { error: `message must be 1-${MAX_INPUT_CHARS} characters` });
  }
  // Scope history to the user so one user can never read another's session.
  const sessionKey = AUTH_MODE === "cognito" ? `${userId}#${sessionId}` : sessionId;

  let used = 0;
  try {
    used = await tokensUsedToday(userId);
  } catch (err) {
    console.error("quota read failed", err);
    return sendJson(responseStream, 500, { error: "could not check quota" });
  }
  if (DAILY_TOKEN_LIMIT && used >= DAILY_TOKEN_LIMIT) {
    return sendJson(responseStream, 429, {
      error: `daily token limit reached (${DAILY_TOKEN_LIMIT}); try again tomorrow`,
    });
  }

  let history;
  try {
    history = await loadHistory(sessionKey);
  } catch (err) {
    console.error("history load failed", err);
    return sendJson(responseStream, 500, { error: "could not load history" });
  }

  const request = {
    modelId: MODEL_ID,
    system: [{ text: SYSTEM_PROMPT }],
    messages: [...history, { role: "user", content: [{ text: message }] }],
    inferenceConfig: { maxTokens: MAX_TOKENS, temperature: 0.5 },
  };
  if (GUARDRAIL_ID) {
    // "sync" buffers each chunk until the guardrail has checked it, so blocked
    // or masked content never reaches the client.
    request.guardrailConfig = {
      guardrailIdentifier: GUARDRAIL_ID,
      guardrailVersion: GUARDRAIL_VERSION,
      streamProcessingMode: "sync",
      trace: "disabled",
    };
  }

  let response;
  try {
    response = await bedrock.send(new ConverseStreamCommand(request));
  } catch (err) {
    console.error("bedrock call failed", err.name, err.message);
    return sendJson(responseStream, 502, { error: `model call failed (${err.name})` });
  }

  const out = awslambda.HttpResponseStream.from(responseStream, {
    statusCode: 200,
    headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" },
  });
  const emit = (obj) => out.write(JSON.stringify(obj) + "\n");

  let reply = "";
  let usage = {};
  let stopReason;
  try {
    for await (const ev of response.stream) {
      const text = ev.contentBlockDelta?.delta?.text;
      if (text) {
        reply += text;
        emit({ type: "delta", text });
      } else if (ev.messageStop) {
        stopReason = ev.messageStop.stopReason;
      } else if (ev.metadata) {
        usage = ev.metadata.usage || {};
      }
    }
  } catch (err) {
    console.error("stream interrupted", err.name, err.message);
    emit({ type: "error", message: "stream interrupted" });
    out.end();
    return;
  }

  const inputTokens = usage.inputTokens || 0;
  const outputTokens = usage.outputTokens || 0;

  // Blocked exchanges are not saved, so they cannot leak into later context.
  if (reply && stopReason !== "guardrail_intervened") {
    try {
      await saveTurn(sessionKey, message, reply);
    } catch (err) {
      console.error("history save failed", err);
    }
  }
  try {
    await addTokens(userId, inputTokens + outputTokens);
  } catch (err) {
    console.error("quota update failed", err);
  }

  emit({
    type: "done",
    usage: { inputTokens, outputTokens },
    stopReason,
    quota: DAILY_TOKEN_LIMIT
      ? { used: used + inputTokens + outputTokens, limit: DAILY_TOKEN_LIMIT }
      : undefined,
  });
  out.end();

  // One structured line per turn: easy to query with CloudWatch Logs Insights.
  // The user ID is the opaque Cognito sub, not an email.
  console.log(
    JSON.stringify({
      msg: "chat_turn",
      user: userId,
      sessionId,
      model: MODEL_ID,
      inputTokens,
      outputTokens,
      stopReason,
      guardrail: Boolean(GUARDRAIL_ID),
    }),
  );
});

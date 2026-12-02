// Handler tests with mocked AWS SDK calls and Lambda streaming globals.
// CI copies index.mjs, prod.html (as index.html) and this file into one folder, then runs it.
import assert from "node:assert/strict";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";

Object.assign(process.env, {
  AWS_REGION: "ap-south-1", MODEL_ID: "apac.amazon.nova-micro-v1:0", TABLE_NAME: "sessions",
  AUTH_MODE: "cognito", USAGE_TABLE: "usage", DAILY_TOKEN_LIMIT: "100",
  GUARDRAIL_ID: "gr123", GUARDRAIL_VERSION: "1",
  UI_CONFIG: JSON.stringify({ cognitoDomain: "https://d.auth", clientId: "cid", redirectUri: "https://x/prod/" }),
});

// Lambda streaming runtime shims
class Sink { constructor() { this.meta = null; this.chunks = []; } }
globalThis.awslambda = {
  streamifyResponse: (fn) => fn,
  HttpResponseStream: { from(sink, meta) { sink.meta = meta; return { write: (c) => sink.chunks.push(c), end() {} }; } },
};

const ddbCalls = [];
let tokensUsed = 0;
DynamoDBDocumentClient.prototype.send = async function (cmd) {
  const name = cmd.constructor.name;
  ddbCalls.push({ name, input: cmd.input });
  if (name === "GetCommand") return { Item: tokensUsed ? { tokens: tokensUsed } : undefined };
  if (name === "QueryCommand") return { Items: [] };
  return {};
};
const bedrockCalls = [];
BedrockRuntimeClient.prototype.send = async function (cmd) {
  bedrockCalls.push(cmd.input);
  async function* stream() {
    yield { contentBlockDelta: { delta: { text: "Hello" } } };
    yield { contentBlockDelta: { delta: { text: " there" } } };
    yield { messageStop: { stopReason: "end_turn" } };
    yield { metadata: { usage: { inputTokens: 7, outputTokens: 3 } } };
  }
  return { stream: stream() };
};

const { handler } = await import("./index.mjs");
const call = async (event) => { const s = new Sink(); await handler(event, s); return s; };
const rest = (method, path, extra = {}) => ({ httpMethod: method, path, headers: { "Content-Type": "application/json" }, requestContext: {}, ...extra });
const body = JSON.stringify({ sessionId: "abcdefgh-1234", message: "hi" });

// UI with injected config
let r = await call(rest("GET", "/"));
assert.equal(r.meta.statusCode, 200);
assert.match(r.chunks[0], /const CONFIG = \{"cognitoDomain":"https:\/\/d.auth"/);
assert.doesNotMatch(r.chunks[0], /__UI_CONFIG__/);

// Health
r = await call(rest("GET", "/api/health"));
assert.equal(JSON.parse(r.chunks[0]).auth, "cognito");

// No claims -> 401
r = await call(rest("POST", "/api/chat", { body }));
assert.equal(r.meta.statusCode, 401);

// With claims -> streams, guardrail config sent, history user-scoped, quota updated
const claims = { requestContext: { authorizer: { claims: { sub: "user-1" } } } };
r = await call(rest("POST", "/api/chat", { body, ...claims }));
assert.equal(r.meta.statusCode, 200);
const lines = r.chunks.join("").trim().split("\n").map(JSON.parse);
assert.equal(lines.filter((l) => l.type === "delta").map((l) => l.text).join(""), "Hello there");
const done = lines.find((l) => l.type === "done");
assert.deepEqual(done.quota, { used: 10, limit: 100 });
assert.equal(bedrockCalls.at(-1).guardrailConfig.guardrailIdentifier, "gr123");
const q = ddbCalls.find((c) => c.name === "QueryCommand");
assert.equal(q.input.ExpressionAttributeValues[":s"], "user-1#abcdefgh-1234");
const upd = ddbCalls.find((c) => c.name === "UpdateCommand");
assert.equal(upd.input.ExpressionAttributeValues[":t"], 10);
assert.match(upd.input.Key.pk, /^user-1#\d{4}-\d{2}-\d{2}$/);

// Quota exhausted -> 429, no model call
const before = bedrockCalls.length;
tokensUsed = 100;
r = await call(rest("POST", "/api/chat", { body, ...claims }));
assert.equal(r.meta.statusCode, 429);
assert.equal(bedrockCalls.length, before);

// Function URL (v2) event shape in key mode is covered by the lite stack; spot-check path parsing.
r = await call({ rawPath: "/api/health", requestContext: { http: { method: "GET" } }, headers: {} });
assert.equal(r.meta.statusCode, 200);

console.log("all handler tests passed");

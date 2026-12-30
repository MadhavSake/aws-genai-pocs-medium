// POC 09 ask handler tests (POC 02 RAG + EMF metrics, cost, requestMetadata) with mocked Bedrock calls.
// CI copies index.mjs, index.html and this file into one folder, then runs it.
import assert from "node:assert/strict";
import { BedrockAgentRuntimeClient } from "@aws-sdk/client-bedrock-agent-runtime";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";

Object.assign(process.env, {
  AWS_REGION: "ap-south-1",
  KNOWLEDGE_BASE_ID: "KB12345678",
  MODEL_ID: "apac.amazon.nova-micro-v1:0",
  MODEL_ARN: "arn:aws:bedrock:ap-south-1:111122223333:inference-profile/apac.amazon.nova-micro-v1:0",
  ACCESS_KEY: "test-key",
  NUMBER_OF_RESULTS: "3",
  PRICE_IN_PER_1M: "0.035",
  PRICE_OUT_PER_1M: "0.14",
});

// Capture EMF lines written to stdout.
const emf = [];
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const t = String(chunk);
  if (t.startsWith('{"_aws"')) { emf.push(JSON.parse(t)); return true; }
  return realWrite(chunk, ...rest);
};

const chunk = (file, dept, text, score) => ({
  content: { text },
  location: { type: "S3", s3Location: { uri: `s3://genai-poc02-lite-docs-111122223333/docs/${dept}/${file}` } },
  metadata: { department: dept, "x-amz-bedrock-kb-source-uri": "ignored" },
  score,
});
const LEAVE = chunk("leave-policy.md", "hr", "Up to 10 unused days can be carried forward.", 0.81234567);
const TRAVEL = chunk("travel-expense-policy.md", "hr", "Hotel stays up to ₹7,000 per night in metros.", 0.6);

const agentCalls = [];
let retrieveResults = [LEAVE, TRAVEL];
let failNext = null;
let ragText = "You can carry forward up to 10 days.";
let converseText = "Up to 10 days [1].";
BedrockAgentRuntimeClient.prototype.send = async function (cmd) {
  const name = cmd.constructor.name;
  agentCalls.push({ name, input: cmd.input });
  if (failNext) { const e = new Error("boom"); e.name = failNext; failNext = null; throw e; }
  if (name === "RetrieveCommand") return { retrievalResults: retrieveResults };
  if (name === "RetrieveAndGenerateCommand") {
    return {
      output: { text: ragText },
      sessionId: "sess-abcdef123",
      citations: [
        { retrievedReferences: [LEAVE, LEAVE] }, // duplicate reference is collapsed
        { retrievedReferences: [TRAVEL] },
      ],
    };
  }
  throw new Error(`unexpected ${name}`);
};
const converseCalls = [];
BedrockRuntimeClient.prototype.send = async function (cmd) {
  converseCalls.push(cmd.input);
  return {
    output: { message: { role: "assistant", content: [{ text: converseText }] } },
    usage: { inputTokens: 120, outputTokens: 8 },
    stopReason: "end_turn",
  };
};

const { handler, buildContext, toSource } = await import("./index.mjs");
const ev = (method, path, body, headers = { "x-poc-key": "test-key" }) => ({
  rawPath: path,
  requestContext: { http: { method } },
  headers: { "content-type": "application/json", ...headers },
  body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
});
const parse = (r) => JSON.parse(r.body);

// UI and health
let r = await handler(ev("GET", "/"));
assert.equal(r.statusCode, 200);
assert.match(r.body, /Observed RAG \(POC 09\)/);
r = await handler(ev("GET", "/api/health"));
assert.equal(parse(r).knowledgeBaseId, "KB12345678");

// Auth and validation
r = await handler(ev("POST", "/api/ask", { question: "hi" }, {}));
assert.equal(r.statusCode, 401);
r = await handler(ev("POST", "/api/ask", "{not json"));
assert.equal(r.statusCode, 400);
r = await handler(ev("POST", "/api/ask", { question: "" }));
assert.equal(r.statusCode, 400);
r = await handler(ev("POST", "/api/ask", { question: "x".repeat(1001) }));
assert.equal(r.statusCode, 400);
r = await handler(ev("POST", "/api/ask", { question: "hi", mode: "agentic" }));
assert.equal(r.statusCode, 400);
r = await handler(ev("POST", "/api/ask", { question: "hi", department: "finance" }));
assert.equal(r.statusCode, 400);
r = await handler(ev("POST", "/api/ask", { question: "hi", mode: "custom", sessionId: "sess-abcdef123" }));
assert.equal(r.statusCode, 400, "sessionId only in managed mode");
assert.equal(agentCalls.length, 0, "no Bedrock call for rejected requests");

// managed: RetrieveAndGenerate with filter, profile ARN, de-duplicated citations
r = await handler(ev("POST", "/api/ask", { question: "carry forward?", department: "hr" }));
assert.equal(r.statusCode, 200);
let d = parse(r);
assert.equal(d.mode, "managed");
assert.equal(d.answer, "You can carry forward up to 10 days.");
assert.equal(d.sessionId, "sess-abcdef123");
assert.equal(d.costUsd, null, "managed mode returns no token usage");
assert.equal(emf.at(-1).Mode, "managed");
assert.equal(emf.at(-1).InputTokens, undefined);
assert.equal(emf.at(-1).Errors, 0);
assert.deepEqual(d.sources.map((s) => s.file), ["leave-policy.md", "travel-expense-policy.md"]);
let call = agentCalls.at(-1);
assert.equal(call.name, "RetrieveAndGenerateCommand");
const kbc = call.input.retrieveAndGenerateConfiguration.knowledgeBaseConfiguration;
assert.equal(kbc.knowledgeBaseId, "KB12345678");
assert.match(kbc.modelArn, /inference-profile\/apac\.amazon\.nova-micro-v1:0$/);
assert.deepEqual(kbc.retrievalConfiguration.vectorSearchConfiguration, {
  numberOfResults: 3,
  filter: { equals: { key: "department", value: "hr" } },
});
assert.equal(call.input.sessionId, undefined);
const tpl = kbc.generationConfiguration.promptTemplate.textPromptTemplate;
assert.match(tpl, /\$search_results\$/);
assert.match(tpl, /\$output_format_instructions\$/);
assert.match(tpl, /Never use outside or general knowledge/);

// managed follow-up passes the session through
r = await handler(ev("POST", "/api/ask", { question: "and sick leave?", sessionId: "sess-abcdef123" }));
assert.equal(agentCalls.at(-1).input.sessionId, "sess-abcdef123");
assert.equal(agentCalls.at(-1).input.retrieveAndGenerateConfiguration.knowledgeBaseConfiguration.retrievalConfiguration.vectorSearchConfiguration.filter, undefined);

// custom: Retrieve + Converse with numbered, delimited sources
r = await handler(ev("POST", "/api/ask", { question: "carry forward?", mode: "custom" }));
d = parse(r);
assert.equal(r.statusCode, 200);
assert.equal(d.answer, "Up to 10 days [1].");
assert.deepEqual(d.usage, { inputTokens: 120, outputTokens: 8 });
assert.equal(d.sources[0].score, 0.8123);
const conv = converseCalls.at(-1);
assert.equal(conv.modelId, "apac.amazon.nova-micro-v1:0");
assert.match(conv.system[0].text, /ONLY the numbered sources/);
assert.match(conv.messages[0].content[0].text, /<source id="1" file="leave-policy.md">/);
assert.match(conv.messages[0].content[0].text, /Question: carry forward\?$/);
assert.deepEqual(conv.requestMetadata, { poc: "poc-09", feature: "rag-custom" });
// cost = (120 * 0.035 + 8 * 0.14) / 1e6
assert.equal(d.costUsd, 0.00000532);
let m = emf.at(-1);
assert.equal(m._aws.CloudWatchMetrics[0].Namespace, "GenAIPOC/POC09");
assert.deepEqual(m._aws.CloudWatchMetrics[0].Dimensions, [["Service", "Mode"]]);
assert.equal(m.Mode, "custom");
assert.equal(m.InputTokens, 120);
assert.equal(m.CostUSD, 0.00000532);
assert.ok(m._aws.CloudWatchMetrics[0].Metrics.some((x) => x.Name === "CostUSD"));

// custom with no retrieval results: no model call
retrieveResults = [];
const before = converseCalls.length;
r = await handler(ev("POST", "/api/ask", { question: "stock price?", mode: "custom" }));
assert.equal(parse(r).answer, "I could not find this in the knowledge base.");
assert.equal(converseCalls.length, before);
retrieveResults = [LEAVE, TRAVEL];

// retrieve: chunks only, no generation
r = await handler(ev("POST", "/api/ask", { question: "hotel", mode: "retrieve", department: "hr" }));
d = parse(r);
assert.equal(d.answer, null);
assert.equal(d.sources.length, 2);
assert.equal(agentCalls.at(-1).name, "RetrieveCommand");

// Errors
failNext = "AccessDeniedException";
r = await handler(ev("POST", "/api/ask", { question: "hi" }));
assert.equal(r.statusCode, 502);
assert.match(parse(r).error, /AccessDeniedException/);
assert.equal(emf.at(-1).Errors, 1);
assert.equal(emf.at(-1).errorName, "AccessDeniedException");
failNext = "ValidationException";
r = await handler(ev("POST", "/api/ask", { question: "hi", sessionId: "sess-expired01" }));
assert.equal(r.statusCode, 409);

// Base64 bodies from function URLs
r = await handler({ ...ev("POST", "/api/ask"), isBase64Encoded: true, body: Buffer.from(JSON.stringify({ question: "hi", mode: "retrieve" })).toString("base64") });
assert.equal(r.statusCode, 200);

// Refusals carry no sources and no citation markers (both modes)
ragText = "I could not find this in the knowledge base. [1][2]";
r = await handler(ev("POST", "/api/ask", { question: "capital of France?" }));
d = parse(r);
assert.equal(d.answer, "I could not find this in the knowledge base.");
assert.deepEqual(d.sources, []);
converseText = "I could not find this in the knowledge base.[1][2][3]";
r = await handler(ev("POST", "/api/ask", { question: "capital of France?", mode: "custom" }));
d = parse(r);
assert.equal(d.answer, "I could not find this in the knowledge base.");
assert.deepEqual(d.sources, []);
ragText = "You can carry forward up to 10 days.";
converseText = "Up to 10 days [1].";

// Helpers
assert.equal(toSource({ content: { text: "a".repeat(500) }, location: {} }, 1).excerpt.length, 401);
assert.match(buildContext([LEAVE]), /^<sources>\n<source id="1"/);

// 404
r = await handler(ev("GET", "/nope"));
assert.equal(r.statusCode, 404);

console.log(`poc-09 ask handler tests passed (${emf.length} EMF lines)`);

// POC 09 eval Lambda tests with a mocked RAG API (fetch) and a mocked judge model.
// CI copies eval/index.mjs, golden.json and this file into one folder, then runs it.
import assert from "node:assert/strict";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";

Object.assign(process.env, {
  AWS_REGION: "ap-south-1",
  ASK_URL: "https://example.lambda-url.ap-south-1.on.aws/",
  ACCESS_KEY: "test-key",
  JUDGE_MODEL_ID: "arn:aws:bedrock:ap-south-1:111122223333:application-inference-profile/judge",
  JUDGE_PRICE_IN_PER_1M: "0.06",
  JUDGE_PRICE_OUT_PER_1M: "0.24",
});

const emf = [];
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const t = String(chunk);
  if (t.startsWith('{"_aws"')) { emf.push(JSON.parse(t)); return true; }
  return realWrite(chunk, ...rest);
};
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('"eval_row"')) realLog(...a); };

// RAG API mock: right answers in custom mode, a wrong one for "sick leave" in managed mode,
// a hallucinated answer for the share-price question in managed mode.
const asked = [];
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  asked.push({ url, key: init.headers["x-poc-key"], ...body });
  const q = body.question;
  const refuse = { answer: "I could not find this in the knowledge base.", sources: [] };
  let out;
  if (/share price/.test(q)) out = body.mode === "managed" ? { answer: "It is ₹1,200.", sources: [] } : refuse;
  else if (/capital of France/.test(q)) out = refuse;
  else if (/sick leave/.test(q) && body.mode === "managed") out = { answer: "You get 20 days.", sources: [{ n: 1, file: "leave-policy.md", excerpt: "12 days of paid sick leave" }] };
  else out = { answer: "Up to 10 days [1].", sources: [{ n: 1, file: "leave-policy.md", excerpt: "Up to 10 unused days" }] };
  return { status: 200, json: async () => ({ mode: body.mode, latencyMs: 900, costUsd: body.mode === "custom" ? 0.000005 : null, ...out }) };
};

const judgeCalls = [];
BedrockRuntimeClient.prototype.send = async function (cmd) {
  judgeCalls.push(cmd.input);
  const text = cmd.input.messages[0].content[0].text;
  const wrong = /20 days/.test(text);
  const reply = wrong
    ? 'Sure. {"correctness": 1, "faithfulness": 1, "reason": "says 20, sources say 12"}'
    : '{"correctness": 5, "faithfulness": 5, "reason": "matches"}';
  return { output: { message: { content: [{ text: reply }] } }, usage: { inputTokens: 300, outputTokens: 25 } };
};

const mod = await import("./index.mjs");
const { handler, parseJudge, GOLDEN } = mod;

// parseJudge
assert.deepEqual(parseJudge('x {"correctness": 4.6, "faithfulness": 9, "reason": "ok"} y'), { correctness: 5, faithfulness: 5, reason: "ok" });
assert.equal(parseJudge("no json"), null);
assert.equal(parseJudge('{"correctness": "high"}'), null);

// Golden set shape
assert.ok(GOLDEN.length >= 10);
for (const g of GOLDEN) {
  assert.ok(g.id && g.question && g.reference, g.id);
  if (!g.outOfScope) { assert.ok(g.file && g.mustMatch, g.id); new RegExp(g.mustMatch, "i"); }
}

// Only the custom mode, first 3 questions
let res = await handler({ modes: ["custom"], limit: 3 });
assert.equal(res.rows.length, 3);
assert.equal(asked.length, 3);
assert.ok(asked.every((a) => a.url === "https://example.lambda-url.ap-south-1.on.aws/api/ask" && a.key === "test-key" && a.mode === "custom"));
assert.equal(judgeCalls.length, 3);
assert.deepEqual(judgeCalls[0].requestMetadata, { poc: "poc-09", feature: "eval-judge" });
assert.match(judgeCalls[0].modelId, /application-inference-profile\/judge$/);
assert.match(judgeCalls[0].messages[0].content[0].text, /<reference>Up to 10 unused days/);

// Full run, both modes
asked.length = 0; judgeCalls.length = 0; emf.length = 0;
res = await handler({});
const n = GOLDEN.length;
const oos = GOLDEN.filter((g) => g.outOfScope).length;
assert.equal(res.rows.length, 2 * n);
assert.equal(judgeCalls.length, 2 * (n - oos), "no judge call for out-of-scope questions");
const custom = res.summary.find((s) => s.mode === "custom");
const managed = res.summary.find((s) => s.mode === "managed");

// Custom: mock always answers from leave-policy.md, so only leave questions hit retrieval.
const leaveQs = GOLDEN.filter((g) => g.file === "leave-policy.md").length;
assert.equal(custom.retrievalHitRate, Number((leaveQs / (n - oos)).toFixed(3)));
assert.equal(custom.refusalsCorrect, oos);
assert.equal(custom.avgCorrectness, 5);

// Managed: wrong sick-leave answer and a hallucinated share price both fail.
const sick = res.rows.find((r) => r.id === "sick-leave" && r.mode === "managed");
assert.equal(sick.pass, false);
assert.equal(sick.correctness, 1);
assert.equal(sick.factHit, false);
const share = res.rows.find((r) => r.id === "oos-share-price" && r.mode === "managed");
assert.equal(share.pass, false);
assert.ok(managed.passed < custom.passed);
assert.equal(managed.refusalsCorrect, oos - 1);

// Judge cost: 300 in + 25 out per call at 0.06 / 0.24 per 1M
assert.equal(custom.judgeTokens.input, 300 * (n - oos));
assert.equal(custom.judgeCostUsd, Number((((300 * 0.06 + 25 * 0.24) * (n - oos)) / 1e6).toFixed(8)));

// EMF: one summary line per mode
assert.equal(emf.length, 2);
assert.deepEqual(emf.map((e) => e.Mode).sort(), ["custom", "managed"]);
assert.ok(emf[0]._aws.CloudWatchMetrics[0].Metrics.some((m) => m.Name === "EvalPassRate"));
assert.equal(emf[0].Service, "eval");

// Ask failures are recorded, not thrown
globalThis.fetch = async () => ({ status: 401, json: async () => ({ error: "invalid access key" }) });
res = await handler({ modes: ["custom"], limit: 1 });
assert.equal(res.rows[0].pass, false);
assert.match(res.rows[0].error, /HTTP 401/);
assert.equal(res.summary[0].errors, 1);

realLog("poc-09 eval tests passed");

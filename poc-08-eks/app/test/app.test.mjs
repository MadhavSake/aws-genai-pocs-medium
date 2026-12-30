// node --test poc-08-eks/app/test/*.test.mjs  (no npm install needed)
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createApp, validateQuestion, keyMatches, burnCpu, escapeHtml, MAX_BURN_MS } from "../src/app.mjs";

const KEY = "test-key-123";
const info = { pod: "chat-abc", node: "ip-10-10-0-5", version: "t1", embedModel: "nomic-embed-text" };

function fakeStore() {
  return { items: [], async put(n) { this.items.push(n); }, async list(limit) { return [...this.items].reverse().slice(0, limit); } };
}
const hit = { source: "hr/leave-policy.md", title: "Leave Policy", section: "Annual leave", text: "24 days", score: 0.81234 };
function fakeIndex(hits = [hit]) {
  return { size: 12, questions: [], async search(q) { this.questions.push(q); return hits; } };
}
function fakeProvider(parts = ["You get ", "24 days [1]."], fail = false) {
  return {
    name: "ollama", chatModel: "qwen3:1.7b", seen: [],
    async *chatStream(messages) {
      this.seen.push(messages);
      for (const p of parts) yield { text: p };
      if (fail) throw new Error("model crashed");
      yield { done: true, tokens: 7, model: "qwen3:1.7b" };
    },
  };
}

async function call(handler, method, path, { body, headers = {} } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]);
  Object.assign(req, { method, url: path, headers });
  return new Promise((resolve) => {
    let text = "";
    const res = {
      status: 0, headers: {}, headersSent: false,
      writeHead(s, h) { this.status = s; this.headers = h; this.headersSent = true; },
      write(p) { text += p; },
      end(p) {
        if (p) text += p;
        const ct = this.headers["content-type"] || "";
        resolve({
          status: this.status, text,
          json: ct.startsWith("application/json") ? JSON.parse(text) : null,
          lines: ct.startsWith("application/x-ndjson") ? text.trim().split("\n").map((l) => JSON.parse(l)) : null,
        });
      },
    };
    handler(req, res);
  });
}

const quiet = { error() {} };
let t = 0;
const make = ({ index = fakeIndex(), provider = fakeProvider(), store = fakeStore() } = {}) => {
  const state = { index, provider };
  return { state, store, h: createApp({ state, store, accessKey: KEY, info, log: quiet, now: () => new Date("2026-10-31T00:00:00Z"), clock: () => (t += 500) }) };
};
const ask = (h, question, key = KEY) => call(h, "POST", "/api/ask", { body: { question }, headers: key ? { "x-poc-key": key } : {} });

test("validateQuestion", () => {
  assert.deepEqual(validateQuestion({ question: "  hi " }), { question: "hi" });
  assert.ok(validateQuestion({}).error);
  assert.ok(validateQuestion({ question: 3 }).error);
  assert.ok(validateQuestion({ question: "x".repeat(501) }).error);
});

test("keyMatches", () => {
  assert.equal(keyMatches(KEY, KEY), true);
  assert.equal(keyMatches("nope", KEY), false);
  assert.equal(keyMatches(undefined, KEY), false);
  assert.equal(keyMatches(KEY, ""), false);
});

test("burnCpu is capped", () => {
  let c = 0;
  assert.equal(burnCpu(10_000, () => (c += 50)), MAX_BURN_MS);
  assert.equal(burnCpu("x", () => (c += 50)), 0);
});

test("escapeHtml", () => {
  assert.equal(escapeHtml(`<a href="x">&'`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;");
});

test("health, readiness and info", async () => {
  const { h, state } = make();
  assert.equal((await call(h, "GET", "/healthz")).status, 200);
  assert.equal((await call(h, "GET", "/readyz")).status, 200);
  const i = (await call(h, "GET", "/api/info")).json;
  assert.equal(i.provider, "ollama");
  assert.equal(i.chunks, 12);
  state.index = null;
  assert.equal((await call(h, "GET", "/readyz")).status, 503);
});

test("ask needs the key and a question", async () => {
  const { h, store } = make();
  assert.equal((await ask(h, "leave?", null)).status, 401);
  assert.equal((await ask(h, "leave?", "wrong")).status, 401);
  assert.equal((await ask(h, "")).status, 400);
  assert.equal((await call(h, "POST", "/api/ask", { body: "{bad", headers: { "x-poc-key": KEY } })).status, 400);
  assert.equal(store.items.length, 0);
});

test("ask returns 503 while the index loads", async () => {
  const { h } = make({ index: null });
  assert.equal((await ask(h, "leave?")).status, 503);
});

test("ask streams sources, tokens and done, and logs history", async () => {
  const provider = fakeProvider();
  const { h, store } = make({ provider });
  const r = await ask(h, "How many leave days?");
  assert.equal(r.status, 200);
  assert.deepEqual(r.lines.map((l) => l.type), ["sources", "token", "token", "done"]);
  assert.equal(r.lines[0].sources[0].source, "hr/leave-policy.md");
  assert.equal(r.lines[0].sources[0].score, 0.812);
  assert.equal(r.lines.filter((l) => l.type === "token").map((l) => l.text).join(""), "You get 24 days [1].");
  const done = r.lines.at(-1);
  assert.equal(done.tokens, 7);
  assert.equal(done.pod, "chat-abc");
  assert.ok(done.tokensPerSecond > 0);
  // Prompt contains the retrieved passage and the question.
  const [sys, user] = provider.seen[0];
  assert.equal(sys.role, "system");
  assert.match(user.content, /\[1\] Leave Policy > Annual leave\n24 days/);
  assert.match(user.content, /Question: How many leave days\?/);
  // History record.
  assert.equal(store.items.length, 1);
  assert.equal(store.items[0].answer, "You get 24 days [1].");
  assert.deepEqual(store.items[0].sources, ["hr/leave-policy.md#Annual leave"]);
  assert.equal(store.items[0].expires_at, Date.parse("2026-10-31T00:00:00Z") / 1000 + 7 * 86400);
  const hist = (await call(h, "GET", "/api/history")).json;
  assert.equal(hist.items[0].question, "How many leave days?");
});

test("model failure mid-stream ends with an error line", async () => {
  const { h, store } = make({ provider: fakeProvider(["partial"], true) });
  const r = await ask(h, "leave?");
  assert.deepEqual(r.lines.map((l) => l.type), ["sources", "token", "error"]);
  assert.equal(store.items[0].error, "model crashed");
});

test("no passages found still asks the model (it should say it does not know)", async () => {
  const provider = fakeProvider(["I do not know."]);
  const { h } = make({ index: fakeIndex([]), provider });
  const r = await ask(h, "What is the capital of Mars?");
  assert.deepEqual(r.lines[0].sources, []);
  assert.match(provider.seen[0][1].content, /no relevant passages found/);
});

test("history write failure does not break the answer", async () => {
  const store = { async put() { throw new Error("AccessDenied"); }, async list() { return []; } };
  const r = await ask(make({ store }).h, "leave?");
  assert.equal(r.status, 200);
  assert.equal(r.lines.at(-1).type, "done");
});

test("page escapes values", async () => {
  const { h } = make({ provider: { ...fakeProvider(), chatModel: "<b>m</b>" } });
  const r = await call(h, "GET", "/");
  assert.equal(r.status, 200);
  assert.ok(r.text.includes("&lt;b&gt;m&lt;/b&gt;"));
});

test("burn needs the key", async () => {
  const { h } = make();
  assert.equal((await call(h, "POST", "/api/burn?ms=1")).status, 401);
  assert.equal((await call(h, "POST", "/api/burn?ms=1", { headers: { "x-poc-key": KEY } })).json.pod, "chat-abc");
});

test("unknown route", async () => {
  assert.equal((await call(make().h, "DELETE", "/api/ask")).status, 404);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { ollamaProvider, bedrockProvider } from "../src/providers.mjs";

function streamOf(chunks) {
  const enc = new TextEncoder();
  return (async function* () { for (const c of chunks) yield enc.encode(c); })();
}

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    return handler(url, body);
  };
  fn.calls = calls;
  return fn;
}

const collect = async (it) => { const out = []; for await (const x of it) out.push(x); return out; };

test("ollama embed uses nomic task prefixes", async () => {
  const f = fakeFetch(async () => ({ ok: true, json: async () => ({ embeddings: [[1, 2]] }) }));
  const p = ollamaProvider({ baseUrl: "http://ollama:11434", chatModel: "qwen3:1.7b", embedModel: "nomic-embed-text", fetchImpl: f });
  assert.deepEqual(await p.embed(["hello"], "query"), [[1, 2]]);
  await p.embed(["doc"], "document");
  assert.equal(f.calls[0].url, "http://ollama:11434/api/embed");
  assert.deepEqual(f.calls[0].body.input, ["search_query: hello"]);
  assert.deepEqual(f.calls[1].body.input, ["search_document: doc"]);
});

test("ollama chat parses NDJSON split across network chunks", async () => {
  const lines = [
    JSON.stringify({ message: { content: "You get " }, done: false }),
    JSON.stringify({ message: { content: "24 days." }, done: false }),
    JSON.stringify({ message: { content: "" }, done: true, eval_count: 6 }),
  ].join("\n");
  // Split in awkward places, including inside a JSON object and a multi-byte boundary.
  const parts = [lines.slice(0, 17), lines.slice(17, 60), lines.slice(60)];
  const f = fakeFetch(async () => ({ ok: true, body: streamOf(parts) }));
  const p = ollamaProvider({ baseUrl: "http://o", chatModel: "qwen3:1.7b", embedModel: "e", fetchImpl: f });
  const out = await collect(p.chatStream([{ role: "user", content: "q" }]));
  assert.deepEqual(out, [{ text: "You get " }, { text: "24 days." }, { done: true, tokens: 6, model: "qwen3:1.7b" }]);
  assert.equal(f.calls[0].body.think, false);
  assert.equal(f.calls[0].body.stream, true);
});

test("ollama errors are surfaced", async () => {
  const bad = fakeFetch(async () => ({ ok: false, status: 404, text: async () => 'model "qwen3:1.7b" not found' }));
  const p = ollamaProvider({ baseUrl: "http://o", chatModel: "qwen3:1.7b", embedModel: "e", fetchImpl: bad });
  await assert.rejects(p.embed(["x"]), /HTTP 404: model "qwen3:1.7b" not found/);
  const midStream = fakeFetch(async () => ({ ok: true, body: streamOf([JSON.stringify({ error: "out of memory" }) + "\n"]) }));
  const p2 = ollamaProvider({ baseUrl: "http://o", chatModel: "m", embedModel: "e", fetchImpl: midStream });
  await assert.rejects(collect(p2.chatStream([])), /ollama: out of memory/);
});

test("bedrock provider maps messages to ConverseStream", async () => {
  class ConverseStreamCommand { constructor(input) { this.input = input; } }
  let sent;
  const send = async (cmd) => {
    sent = cmd.input;
    return { stream: (async function* () {
      yield { messageStart: { role: "assistant" } };
      yield { contentBlockDelta: { delta: { text: "24 " } } };
      yield { contentBlockDelta: { delta: { text: "days" } } };
      yield { metadata: { usage: { outputTokens: 3 } } };
    })() };
  };
  const p = bedrockProvider({ send, ConverseStreamCommand, modelId: "apac.amazon.nova-lite-v1:0" });
  const out = await collect(p.chatStream([{ role: "system", content: "S" }, { role: "user", content: "U" }]));
  assert.deepEqual(out, [{ text: "24 " }, { text: "days" }, { done: true, tokens: 3, model: "apac.amazon.nova-lite-v1:0" }]);
  assert.deepEqual(sent.system, [{ text: "S" }]);
  assert.deepEqual(sent.messages, [{ role: "user", content: [{ text: "U" }] }]);
});

// HTTP handler for the POC 08 RAG chat. No AWS SDK import here, so the tests
// run with plain Node (index, model provider and store are injected).
import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import { buildMessages } from "./rag.mjs";

export const MAX_QUESTION_LENGTH = 500;
export const MAX_BURN_MS = 500;

export function validateQuestion(body) {
  const q = typeof body?.question === "string" ? body.question.trim() : "";
  if (!q) return { error: "question is required" };
  if (q.length > MAX_QUESTION_LENGTH) return { error: `question is longer than ${MAX_QUESTION_LENGTH} characters` };
  return { question: q };
}

export function keyMatches(given, expected) {
  if (!expected || typeof given !== "string" || !given) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export function burnCpu(ms, now = Date.now) {
  const limit = Math.min(Math.max(Number(ms) || 0, 0), MAX_BURN_MS);
  const end = now() + limit;
  let n = 0;
  while (now() < end) n += Math.sqrt(n + 1);
  return limit;
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

export function renderPage(info) {
  const e = escapeHtml;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>POC 08 · AI on EKS</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--fg:#1d2330;--muted:#5d6676;--line:#dde1e8;--accent:#0b6bcb;--warn:#a15c00}
@media (prefers-color-scheme:dark){:root{--bg:#12151b;--card:#1b2029;--fg:#e8ebf0;--muted:#9aa3b2;--line:#2c3340;--accent:#6aa9ff;--warn:#e0a24a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,sans-serif}
main{max-width:760px;margin:0 auto;padding:24px 16px}
h1{font-size:22px;margin:0 0 4px}p.sub{color:var(--muted);margin:0 0 18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin-bottom:14px}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px;margin:0}dt{color:var(--muted)}dd{margin:0;font-family:ui-monospace,monospace;word-break:break-all}
form{display:grid;gap:8px}textarea,input{font:inherit;padding:8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg);width:100%}
textarea{min-height:70px;resize:vertical}.row{display:flex;gap:8px;flex-wrap:wrap}.row input{flex:1;min-width:160px}
button{font:inherit;padding:8px 14px;border:0;border-radius:6px;background:var(--accent);color:#fff;cursor:pointer}button:disabled{opacity:.5}
.chips{display:flex;gap:6px;flex-wrap:wrap}.chip{background:transparent;color:var(--accent);border:1px solid var(--line);padding:4px 10px;font-size:13px}
#answer{white-space:pre-wrap;min-height:1.5em}#meta,#sources{color:var(--muted);font-size:13px}#sources li{margin:2px 0}
.err{color:var(--warn)}
</style></head><body><main>
<h1>POC 08 · policy assistant on EKS</h1>
<p class="sub">RAG over fictional company policies. The model runs inside the cluster on CPU (Graviton), so answers take a few seconds.</p>
<div class="card"><dl>
<dt>Model</dt><dd>${e(info.provider)} · ${e(info.chatModel)}</dd>
<dt>Embeddings</dt><dd>${e(info.embedModel)} · ${e(info.chunks)} chunks</dd>
<dt>Pod / node</dt><dd>${e(info.pod)} · ${e(info.node)}</dd>
</dl></div>
<div class="card"><form id="f">
<div class="chips">
<button type="button" class="chip">How many days of annual leave do I get?</button>
<button type="button" class="chip">What is the hotel limit for travel?</button>
<button type="button" class="chip">What should I do first in a SEV1 incident?</button>
</div>
<textarea id="q" maxlength="${MAX_QUESTION_LENGTH}" placeholder="Ask about leave, travel, laptops or on-call" required></textarea>
<div class="row"><input id="key" type="password" placeholder="Access key" required><button id="go">Ask</button></div>
</form></div>
<div class="card"><div id="answer">Ask a question.</div><div id="meta"></div><ol id="sources"></ol></div>
<script>
const $ = (id) => document.getElementById(id);
try { $("key").value = sessionStorage.getItem("poc10key") || ""; } catch (_) {}
document.querySelectorAll(".chip").forEach((b) => b.addEventListener("click", () => { $("q").value = b.textContent; }));
$("f").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try { sessionStorage.setItem("poc10key", $("key").value); } catch (_) {}
  $("go").disabled = true; $("answer").textContent = ""; $("answer").className = ""; $("meta").textContent = "Searching…"; $("sources").innerHTML = "";
  try {
    const r = await fetch("/api/ask", { method: "POST", headers: { "content-type": "application/json", "x-poc-key": $("key").value }, body: JSON.stringify({ question: $("q").value }) });
    if (!r.ok) throw new Error((await r.json()).error || ("HTTP " + r.status));
    const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = "";
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true }); let i;
      while ((i = buf.indexOf("\\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.type === "sources") { $("meta").textContent = "Generating…"; m.sources.forEach((s) => { const li = document.createElement("li"); li.textContent = s.title + " › " + s.section + " (" + s.score.toFixed(2) + ")"; $("sources").appendChild(li); }); }
        else if (m.type === "token") $("answer").textContent += m.text;
        else if (m.type === "done") $("meta").textContent = m.model + " · " + m.tokens + " tokens · " + m.seconds + " s · " + m.tokensPerSecond + " tok/s · " + m.pod;
        else if (m.type === "error") throw new Error(m.error);
      }
    }
  } catch (err) { $("answer").textContent = String(err.message || err); $("answer").className = "err"; $("meta").textContent = ""; }
  $("go").disabled = false;
});
</script></main></body></html>`;
}

async function readJson(req, limit = 4096) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw Object.assign(new Error("invalid JSON"), { status: 400 });
  }
}

function send(res, status, body, type = "application/json") {
  const payload = type === "application/json" ? JSON.stringify(body) : body;
  res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(payload);
}

// state: { index, provider } — index is null until the embeddings are ready.
export function createApp({ state, store, accessKey, info, ttlDays = 7, now = () => new Date(), clock = () => Date.now(), log = console }) {
  const describe = () => ({
    ...info,
    provider: state.provider.name,
    chatModel: state.provider.chatModel,
    embedModel: info.embedModel,
    chunks: state.index?.size ?? 0,
    ready: Boolean(state.index),
  });

  async function ask(req, res) {
    if (!keyMatches(req.headers["x-poc-key"], accessKey)) return send(res, 401, { error: "missing or wrong access key" });
    const v = validateQuestion(await readJson(req));
    if (v.error) return send(res, 400, { error: v.error });
    if (!state.index) return send(res, 503, { error: "index is still loading, try again in a minute" });

    const started = clock();
    const hits = await state.index.search(v.question);
    res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" });
    const write = (obj) => res.write(JSON.stringify(obj) + "\n");
    write({ type: "sources", sources: hits.map(({ title, section, source, score }) => ({ title, section, source, score: Math.round(score * 1000) / 1000 })) });

    let answer = "";
    let tokens = 0;
    let model = state.provider.chatModel;
    let error = null;
    const genStart = clock();
    try {
      for await (const ev of state.provider.chatStream(buildMessages(v.question, hits))) {
        if (ev.text) {
          answer += ev.text;
          write({ type: "token", text: ev.text });
        }
        if (ev.done) ({ tokens, model } = ev);
      }
    } catch (e) {
      error = e.message;
      log.error(JSON.stringify({ msg: "generation failed", error: e.message }));
      write({ type: "error", error: "the model failed to answer" });
    }
    const seconds = Math.round((clock() - started) / 100) / 10;
    const genSeconds = (clock() - genStart) / 1000;
    if (!error) write({ type: "done", model, tokens, seconds, tokensPerSecond: genSeconds > 0 ? Math.round((tokens / genSeconds) * 10) / 10 : 0, pod: info.pod });
    res.end();

    const at = now();
    await store.put({
      id: randomUUID(),
      question: v.question,
      answer: answer.slice(0, 2000),
      sources: hits.map((h) => `${h.source}#${h.section}`),
      model,
      provider: state.provider.name,
      tokens,
      latency_ms: Math.round(seconds * 1000),
      error: error ?? undefined,
      pod: info.pod,
      created_at: at.toISOString(),
      expires_at: Math.floor(at.getTime() / 1000) + ttlDays * 86400,
    }).catch((e) => log.error(JSON.stringify({ msg: "history write failed", error: e.message })));
  }

  return async function handler(req, res) {
    const url = new URL(req.url, "http://localhost");
    const route = `${req.method} ${url.pathname}`;
    try {
      switch (route) {
        case "GET /healthz":
          return send(res, 200, { ok: true });
        case "GET /readyz":
          return state.index ? send(res, 200, { ready: true, chunks: state.index.size }) : send(res, 503, { ready: false });
        case "GET /api/info":
          return send(res, 200, describe());
        case "GET /api/history":
          return send(res, 200, { items: (await store.list(10)).map(({ question, answer, model, tokens, latency_ms, pod, created_at }) => ({ question, answer, model, tokens, latency_ms, pod, created_at })) });
        case "GET /":
          return send(res, 200, renderPage(describe()), "text/html");
        case "POST /api/ask":
          return await ask(req, res);
        case "POST /api/burn": {
          if (!keyMatches(req.headers["x-poc-key"], accessKey)) return send(res, 401, { error: "missing or wrong access key" });
          return send(res, 200, { pod: info.pod, burnedMs: burnCpu(url.searchParams.get("ms") ?? 200) });
        }
        default:
          return send(res, 404, { error: "not found" });
      }
    } catch (e) {
      const status = e.status || 500;
      log.error(JSON.stringify({ msg: "request failed", route, status, error: e.message }));
      if (res.headersSent) return res.end();
      return send(res, status, { error: status === 500 ? "internal error" : e.message });
    }
  };
}

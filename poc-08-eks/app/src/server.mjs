import http from "node:http";
import { createApp } from "./app.mjs";
import { dynamoStore } from "./store.mjs";
import { loadDocs, buildIndex } from "./rag.mjs";
import { ollamaProvider, bedrockProvider } from "./providers.mjs";

const env = process.env;
const required = ["HISTORY_TABLE", "AWS_REGION", "ACCESS_KEY", "OLLAMA_URL", "CHAT_MODEL", "EMBED_MODEL"];
const missing = required.filter((k) => !env[k]);
if (missing.length) {
  console.error(JSON.stringify({ msg: "missing environment variables", missing }));
  process.exit(1);
}
const log = (o) => console.log(JSON.stringify(o));

const ollama = ollamaProvider({ baseUrl: env.OLLAMA_URL, chatModel: env.CHAT_MODEL, embedModel: env.EMBED_MODEL });

async function chatProvider() {
  if ((env.LLM_PROVIDER || "ollama") !== "bedrock") return ollama;
  const { BedrockRuntimeClient, ConverseStreamCommand } = await import("@aws-sdk/client-bedrock-runtime");
  const client = new BedrockRuntimeClient({ region: env.AWS_REGION });
  return bedrockProvider({ send: (c) => client.send(c), ConverseStreamCommand, modelId: env.BEDROCK_MODEL_ID });
}

const state = { index: null, provider: await chatProvider() };
const info = {
  pod: env.POD_NAME || "local",
  node: env.NODE_NAME || "local",
  version: env.APP_VERSION || "dev",
  embedModel: env.EMBED_MODEL,
};

const handler = createApp({
  state,
  store: dynamoStore(env.HISTORY_TABLE, env.AWS_REGION),
  accessKey: env.ACCESS_KEY,
  info,
  ttlDays: Number(env.HISTORY_TTL_DAYS || 7),
});

const server = http.createServer(handler);
server.keepAliveTimeout = 65_000; // longer than the ALB idle timeout (60 s)
server.requestTimeout = 0; // answers stream for longer than the default 5 min on slow CPUs
server.listen(Number(env.PORT || 8080), () => log({ msg: "listening", ...info, provider: state.provider.name }));

// Build the index in the background; /readyz stays 503 until it is done, so the
// ALB and the Service only send traffic to pods that can answer.
(async () => {
  const docs = await loadDocs(env.DOCS_DIR || new URL("../docs", import.meta.url).pathname);
  for (let attempt = 1; ; attempt++) {
    try {
      const t = Date.now();
      state.index = await buildIndex(docs, (texts, kind) => ollama.embed(texts, kind));
      log({ msg: "index ready", docs: docs.length, chunks: state.index.size, ms: Date.now() - t });
      await state.provider.warmUp().catch((e) => log({ msg: "warm-up failed", error: e.message }));
      return;
    } catch (e) {
      log({ msg: "index not ready, retrying", attempt, error: e.message });
      await new Promise((r) => setTimeout(r, Math.min(5000 * attempt, 30_000)));
    }
  }
})();

process.on("SIGTERM", () => {
  log({ msg: "SIGTERM, closing" });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10_000).unref();
});

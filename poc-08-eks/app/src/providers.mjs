// Model providers. Both expose chatStream(messages) -> async iterator of
// { text } then a final { done: true, tokens, model }.
//   ollama:  self-hosted model running in the cluster (works without Bedrock)
//   bedrock: Amazon Bedrock ConverseStream through EKS Pod Identity
// Embeddings always come from Ollama in this POC.

async function* ndjson(body) {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) yield JSON.parse(line);
    }
  }
  if (buf.trim()) yield JSON.parse(buf);
}

export function ollamaProvider({ baseUrl, chatModel, embedModel, fetchImpl = fetch, timeoutMs = 300_000 }) {
  async function post(path, body) {
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`ollama ${path} HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res;
  }

  return {
    name: "ollama",
    chatModel,
    embedModel,
    // nomic-embed-text expects these task prefixes.
    async embed(texts, kind = "document") {
      const prefix = embedModel.startsWith("nomic-embed") ? (kind === "query" ? "search_query: " : "search_document: ") : "";
      const res = await post("/api/embed", { model: embedModel, input: texts.map((t) => prefix + t) });
      return (await res.json()).embeddings;
    },
    async *chatStream(messages, { maxTokens = 400 } = {}) {
      const res = await post("/api/chat", {
        model: chatModel,
        messages,
        stream: true,
        think: false, // qwen3 is a thinking model; skip the hidden reasoning on CPU
        options: { temperature: 0.2, num_predict: maxTokens },
      });
      for await (const ev of ndjson(res.body)) {
        if (ev.error) throw new Error(`ollama: ${ev.error}`);
        if (ev.message?.content) yield { text: ev.message.content };
        if (ev.done) yield { done: true, tokens: ev.eval_count ?? 0, model: chatModel };
      }
    },
    async warmUp() {
      await post("/api/chat", { model: chatModel, messages: [{ role: "user", content: "hi" }], stream: false, think: false, options: { num_predict: 1 } });
    },
  };
}

// send: (command) => Promise<response>; ConverseStreamCommand passed in so the
// SDK is only loaded when this provider is used.
export function bedrockProvider({ send, ConverseStreamCommand, modelId }) {
  return {
    name: "bedrock",
    chatModel: modelId,
    async *chatStream(messages, { maxTokens = 400 } = {}) {
      const system = messages.filter((m) => m.role === "system").map((m) => ({ text: m.content }));
      const rest = messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role, content: [{ text: m.content }] }));
      const out = await send(new ConverseStreamCommand({
        modelId,
        system,
        messages: rest,
        inferenceConfig: { maxTokens, temperature: 0.2 },
      }));
      let tokens = 0;
      for await (const ev of out.stream) {
        const t = ev.contentBlockDelta?.delta?.text;
        if (t) yield { text: t };
        if (ev.metadata?.usage) tokens = ev.metadata.usage.outputTokens ?? tokens;
      }
      yield { done: true, tokens, model: modelId };
    },
    async warmUp() {},
  };
}

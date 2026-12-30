// Retrieval pieces: load Markdown policies, split by section, rank by cosine
// similarity, and build the chat prompt. Pure functions, no network.
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

export async function loadDocs(dir) {
  const out = [];
  async function walk(d) {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith(".md")) out.push({ path: relative(dir, p), text: await readFile(p, "utf8") });
    }
  }
  await walk(dir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

// One chunk per "## " section (plus the intro). Long sections are cut at
// paragraph boundaries so each chunk stays under maxChars.
export function chunkMarkdown(doc, maxChars = 1200) {
  const lines = doc.text.split("\n");
  const title = (lines.find((l) => l.startsWith("# ")) || `# ${doc.path}`).slice(2).trim();
  const sections = [];
  let current = { section: "Overview", lines: [] };
  for (const line of lines) {
    if (line.startsWith("# ")) continue;
    if (line.startsWith("## ")) {
      sections.push(current);
      current = { section: line.slice(3).trim(), lines: [] };
    } else current.lines.push(line);
  }
  sections.push(current);

  const chunks = [];
  for (const s of sections) {
    const body = s.lines.join("\n").trim();
    // Skip empty sections and an intro that is only an italic note ("*Fictional company...*").
    if (!body || /^\*[^*\n][^\n]*\*$/.test(body)) continue;
    let buf = "";
    for (const para of body.split(/\n\s*\n/)) {
      if (buf && buf.length + para.length + 2 > maxChars) {
        chunks.push({ source: doc.path, title, section: s.section, text: buf });
        buf = "";
      }
      buf = buf ? `${buf}\n\n${para}` : para;
    }
    if (buf) chunks.push({ source: doc.path, title, section: s.section, text: buf });
  }
  return chunks;
}

export function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

export function topK(queryVector, items, k = 4, minScore = 0.3) {
  return items
    .map((it) => ({ ...it, score: cosine(queryVector, it.vector) }))
    .filter((it) => it.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

export const SYSTEM_PROMPT = [
  "You are the policy assistant of Sahyadri Cloud Labs, a fictional company.",
  "Answer ONLY from the numbered context passages. If the answer is not in them, say you do not know.",
  "Keep the answer short (at most 5 sentences). Quote numbers exactly as written.",
  "Cite the passages you used like [1] or [2].",
].join(" ");

export function buildMessages(question, hits) {
  const context = hits.length
    ? hits.map((h, i) => `[${i + 1}] ${h.title} > ${h.section}\n${h.text}`).join("\n\n")
    : "(no relevant passages found)";
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `Context:\n${context}\n\nQuestion: ${question}` },
  ];
}

// In-memory vector index. The corpus is a few KB, so every pod embeds it at
// startup; production would use a vector store (OpenSearch, pgvector, S3 Vectors).
export async function buildIndex(docs, embed) {
  const chunks = docs.flatMap((d) => chunkMarkdown(d));
  const vectors = await embed(chunks.map((c) => `${c.title} > ${c.section}\n${c.text}`), "document");
  if (vectors.length !== chunks.length) throw new Error(`expected ${chunks.length} embeddings, got ${vectors.length}`);
  const items = chunks.map((c, i) => ({ ...c, vector: vectors[i] }));
  return {
    size: items.length,
    async search(question, k = 4) {
      const [qv] = await embed([question], "query");
      return topK(qv, items, k).map(({ vector, ...rest }) => rest);
    },
  };
}

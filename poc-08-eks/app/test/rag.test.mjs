import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadDocs, chunkMarkdown, cosine, topK, buildMessages, buildIndex } from "../src/rag.mjs";

// The same fictional policies as POC 02 (copied into the image at build time).
const DOCS = fileURLToPath(new URL("../../../poc-02-rag/docs", import.meta.url));

test("loads the POC 02 policy documents", async () => {
  const docs = await loadDocs(DOCS);
  assert.deepEqual(docs.map((d) => d.path), [
    "engineering/oncall-runbook.md", "hr/leave-policy.md", "hr/travel-expense-policy.md", "it/laptop-and-access-policy.md",
  ]);
});

test("chunks by section with titles", async () => {
  const docs = await loadDocs(DOCS);
  const leave = chunkMarkdown(docs.find((d) => d.path === "hr/leave-policy.md"));
  assert.ok(leave.length >= 4);
  const annual = leave.find((c) => c.section === "Annual leave");
  assert.ok(annual, "has an 'Annual leave' chunk");
  assert.equal(annual.title, "Leave Policy – Sahyadri Cloud Labs");
  assert.match(annual.text, /24 days of paid annual leave/);
  for (const c of docs.flatMap((d) => chunkMarkdown(d))) assert.ok(c.text.length <= 1500, `${c.source}#${c.section} too long`);
});

test("long sections are split at paragraphs", () => {
  const para = "word ".repeat(100).trim();
  const chunks = chunkMarkdown({ path: "x.md", text: `# T\n\n## S\n\n${para}\n\n${para}\n\n${para}` }, 600);
  assert.equal(chunks.length, 3);
  assert.ok(chunks.every((c) => c.section === "S"));
});

test("cosine and topK", () => {
  assert.equal(cosine([1, 0], [1, 0]), 1);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.equal(cosine([0, 0], [1, 1]), 0);
  const items = [{ id: "a", vector: [1, 0] }, { id: "b", vector: [0.7, 0.7] }, { id: "c", vector: [0, 1] }];
  assert.deepEqual(topK([1, 0], items, 2).map((i) => i.id), ["a", "b"]);
  assert.deepEqual(topK([1, 0], items, 5, 0.5).map((i) => i.id), ["a", "b"], "below minScore dropped");
});

test("buildMessages numbers the passages", () => {
  const m = buildMessages("q?", [{ title: "T", section: "S", text: "body" }]);
  assert.equal(m[0].role, "system");
  assert.match(m[0].content, /ONLY from the numbered context/);
  assert.equal(m[1].content, "Context:\n[1] T > S\nbody\n\nQuestion: q?");
});

test("buildIndex embeds every chunk and searches with the query prefix kind", async () => {
  const docs = await loadDocs(DOCS);
  const calls = [];
  // Fake embedding: 1 on the "leave" axis if the text mentions leave.
  const embed = async (texts, kind) => {
    calls.push(kind);
    return texts.map((t) => [/leave/i.test(t) ? 1 : 0, /laptop/i.test(t) ? 1 : 0, 0.1]);
  };
  const index = await buildIndex(docs, embed);
  assert.equal(index.size, docs.flatMap((d) => chunkMarkdown(d)).length);
  const hits = await index.search("annual leave days");
  assert.deepEqual(calls, ["document", "query"]);
  assert.ok(hits.length > 0);
  assert.ok(hits.every((h) => !("vector" in h)), "vectors are not returned");
  assert.match(hits[0].text, /leave/i);
});

test("buildIndex fails loudly on a short embedding response", async () => {
  await assert.rejects(buildIndex([{ path: "a.md", text: "# A\n\nx" }], async () => []), /expected 1 embeddings/);
});

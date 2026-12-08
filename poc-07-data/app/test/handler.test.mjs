// POC 07 tests: SQL guard (good and bad queries), model JSON parsing, and the
// real pipeline: the ETL runs DuckDB on the committed CSVs (S3 is an in-memory
// fake), then questions with scripted model SQL run on the real Parquet output
// and must match data/expected.json. Also checks that the read-only DuckDB
// connection refuses writes and file access even without the guard.
// CI copies app/lambda/*, app/web/index.html, this file and data/ into one
// folder, installs the dependencies, then runs it.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { S3Client } from "@aws-sdk/client-s3";

Object.assign(process.env, {
  AWS_REGION: "ap-south-1",
  ACCESS_KEY: "test-key",
  DATA_BUCKET: "genai-poc07-lite-data-111122223333",
  MODEL_ID: "apac.amazon.nova-lite-v1:0",
});

const { validateSql, MAX_LIMIT } = await import("./validator.mjs");
const { parseModelJson, sqlSystemPrompt, indian, formatCell } = await import("./llm.mjs");
const { EXAMPLES, SAMPLE_QUESTIONS, schemaText, QUALITY_CHECKS } = await import("./schema.mjs");
const expected = JSON.parse(readFileSync("./data/expected.json", "utf8"));

let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; } catch (err) { console.error(`FAIL ${name}`); throw err; }
};

// ---------------------------------------------------------------------------
// SQL guard
// ---------------------------------------------------------------------------
const ok = (sql) => { const r = validateSql(sql); assert.ok(r.ok, `expected ok: ${sql}\n${r.reason}`); return r; };
const bad = (sql, re) => { const r = validateSql(sql); assert.ok(!r.ok, `expected blocked: ${sql}`); if (re) assert.match(r.reason, re); return r; };

await test("examples pass the guard", () => {
  for (const e of EXAMPLES) ok(e.sql);
});

await test("LIMIT added, capped, kept", () => {
  assert.match(ok("SELECT * FROM sales").sql, /\nLIMIT 100$/);
  assert.match(ok("SELECT * FROM sales LIMIT 5000").sql, new RegExp(`LIMIT ${MAX_LIMIT}$`));
  assert.match(ok("SELECT * FROM sales LIMIT ALL").sql, new RegExp(`LIMIT ${MAX_LIMIT}$`));
  assert.match(ok("SELECT * FROM sales ORDER BY taxable_value DESC LIMIT 5;").sql, /LIMIT 5$/);
  // A LIMIT inside a subquery is not the outer LIMIT.
  assert.match(ok("SELECT * FROM (SELECT * FROM sales LIMIT 5) t").sql, /\) t\nLIMIT 100$/);
});

await test("joins, aliases, CTEs, qualified names, functions with FROM", () => {
  assert.deepEqual(ok("SELECT c.state, SUM(s.taxable_value) FROM sales s JOIN customers c ON s.customer_id = c.customer_id GROUP BY 1").tables, ["customers", "sales"]);
  ok("SELECT * FROM sales AS s LEFT JOIN products AS p ON s.product_id = p.product_id");
  ok("SELECT * FROM sales s, customers c WHERE s.customer_id = c.customer_id");
  ok("WITH m AS (SELECT invoice_month, SUM(taxable_value) v FROM sales GROUP BY 1) SELECT * FROM m ORDER BY v DESC");
  ok("WITH a (x) AS (SELECT 1 FROM sales) SELECT x FROM a");
  ok("SELECT * FROM main.sales");
  ok('SELECT "state", count(*) FROM "customers" GROUP BY 1');
  ok("SELECT EXTRACT(month FROM invoice_date) m, count(*) FROM sales GROUP BY 1");
  ok("SELECT substring(invoice_id FROM 1 FOR 4) FROM sales");
  ok("SELECT * FROM sales WHERE igst IS DISTINCT FROM 0");
  ok("SELECT * FROM sales WHERE invoice_month IN (SELECT invoice_month FROM sales WHERE fiscal_quarter = 'Q3')");
  // Keywords inside string literals are fine.
  ok("SELECT * FROM customers WHERE customer_name = 'Drop Delete Traders; --'");
  ok("SELECT * FROM customers WHERE customer_name = 'Sai''s Mart'");
});

await test("write and DDL statements are blocked", () => {
  bad("DELETE FROM sales WHERE invoice_month = '2026-03'", /only SELECT/);
  bad("DROP TABLE sales", /only SELECT/);
  bad("INSERT INTO sales SELECT * FROM sales", /only SELECT/);
  bad("UPDATE sales SET quantity = 0", /only SELECT/);
  bad("CREATE TABLE x AS SELECT * FROM sales", /only SELECT/);
  bad("ALTER TABLE sales ADD COLUMNS (x int)", /only SELECT/);
  bad("MSCK REPAIR TABLE sales", /only SELECT/);
  bad("SHOW TABLES", /only SELECT/);
  bad("DESCRIBE sales", /only SELECT/);
  bad("UNLOAD (SELECT * FROM sales) TO 's3://x/' WITH (format = 'CSV')", /only SELECT/);
  bad("WITH x AS (SELECT 1) INSERT INTO sales SELECT * FROM x", /INSERT/);
  bad("SELECT * FROM sales; DROP TABLE sales", /more than one statement/);
  bad("SELECT 1 FROM sales; SELECT 2 FROM sales;", /more than one statement/);
  bad("EXPLAIN SELECT * FROM sales", /only SELECT/);
});

await test("other tables, schemas and table functions are blocked", () => {
  bad("SELECT * FROM raw_sales", /table not allowed: raw_sales/);
  bad("SELECT * FROM sales s JOIN raw_customers r ON s.customer_id = r.customer_id", /raw_customers/);
  bad("SELECT * FROM sales, raw_products", /raw_products/);
  bad("SELECT * FROM information_schema.tables", /INFORMATION_SCHEMA/);
  bad("SELECT * FROM other_db.sales", /table not allowed: other_db\.sales/);
  bad("SELECT * FROM memory.main.sales", /table not allowed/);
  bad('SELECT * FROM "sales$partitions"', /quoted name not allowed/);
  bad("SELECT * FROM sales$partitions", /character not allowed/);
  bad("SELECT * FROM TABLE(sequence(1, 10))", /table functions/);
  bad("SELECT * FROM UNNEST(ARRAY[1,2])", /table functions/);
  bad("SELECT 1", /must read from/);
  bad("SELECT * FROM (SELECT * FROM raw_sales) t", /raw_sales/);
  bad("WITH x AS (SELECT * FROM raw_sales) SELECT * FROM x", /raw_sales/);
  bad("SELECT * FROM system.runtime.queries", /SYSTEM/);
});

await test("DuckDB-specific escapes are blocked", () => {
  bad("SELECT * FROM read_csv('/etc/passwd')", /READ_CSV/);
  bad("SELECT * FROM read_parquet('s3://other/x.parquet')", /READ_PARQUET/);
  bad("SELECT * FROM '/etc/passwd'", /unexpected token/);
  bad("SELECT * FROM sales WHERE customer_id IN (SELECT customer_id FROM read_csv_auto('x.csv'))", /READ_CSV_AUTO/);
  bad("SELECT getenv('AWS_SECRET_ACCESS_KEY') FROM sales", /GETENV/);
  bad("SELECT current_setting('allowed_directories') FROM sales", /CURRENT_SETTING/);
  bad("SELECT * FROM duckdb_settings()", /DUCKDB_SETTINGS/);
  bad("ATTACH 'x.db' AS x", /only SELECT/);
  bad("INSTALL httpfs", /only SELECT/);
  bad("PRAGMA database_list", /only SELECT/);
  bad("FROM sales SELECT *", /only SELECT/);
  bad("SELECT * FROM sales; COPY sales TO '/tmp/x.csv'", /more than one statement/);
  bad("WITH x AS (SELECT 1) COPY (SELECT * FROM x) TO '/tmp/x'", /COPY/);
});

await test("comments, odd input and size are blocked", () => {
  bad("SELECT * FROM sales -- hide", /comments/);
  bad("SELECT * FROM sales /* x */", /comments/);
  bad("SELECT * FROM customers WHERE customer_name = 'open", /unterminated/);
  bad("", /empty/);
  bad(null, /empty/);
  bad("SELECT " + "x,".repeat(3000) + "1 FROM sales", /longer than/);
  bad("SELECT * FROM sales WHERE `x` = 1", /character not allowed/);
});

await test("prompt holds schema, rules and examples", () => {
  const p = sqlSystemPrompt();
  for (const t of ["DuckDB", "TABLE sales", "TABLE customers", "TABLE products", "invoice_month", "sql\": null", EXAMPLES[0].sql]) assert.ok(p.includes(t), t);
  assert.ok(schemaText().includes("partitioned by invoice_month"));
  assert.ok(SAMPLE_QUESTIONS.length >= 6);
});

await test("numbers for the answer prompt: Indian grouping, ₹ only for money", () => {
  assert.equal(indian("26619338.04", 2), "2,66,19,338.04");
  assert.equal(indian("2952", 0), "2,952");
  assert.equal(indian("999", 0), "999");
  assert.equal(indian("-1234567.5", 2), "-12,34,567.50");
  assert.equal(formatCell("26619338.04", { name: "total_gst", type: "DECIMAL(38,2)" }), "₹2,66,19,338.04");
  assert.equal(formatCell("2952", { name: "total_invoice_lines", type: "BIGINT" }), "2,952");
  assert.equal(formatCell("18.50", { name: "gst_share_pct", type: "DECIMAL(5,2)" }), "18.50");
  assert.equal(formatCell("Maharashtra", { name: "state", type: "VARCHAR" }), "Maharashtra");
  assert.equal(formatCell(null, { name: "x", type: "BIGINT" }), "");
});

await test("model JSON parsing", () => {
  assert.deepEqual(parseModelJson('{"sql":"SELECT 1","explanation":"x"}'), { sql: "SELECT 1", explanation: "x" });
  assert.deepEqual(parseModelJson('```json\n{"sql": "SELECT 2", "explanation": "y"}\n```'), { sql: "SELECT 2", explanation: "y" });
  assert.deepEqual(parseModelJson('<thinking>{"sql":"no"}</thinking> Here: {"sql": null, "explanation": "cannot change data"}'), { sql: null, explanation: "cannot change data" });
  assert.deepEqual(parseModelJson('{"sql": "null", "explanation": "write request"}'), { sql: null, explanation: "write request" });
  assert.equal(parseModelJson("SELECT 1"), null);
  assert.equal(parseModelJson("{broken"), null);
  assert.equal(parseModelJson(""), null);
});

// ---------------------------------------------------------------------------
// Fakes: S3 (in memory, seeded with the committed CSVs), Bedrock (scripted)
// ---------------------------------------------------------------------------
const objects = new Map();
const seedRaw = (patch) => {
  objects.clear();
  for (const t of readdirSync("./data/raw")) {
    for (const f of readdirSync(`./data/raw/${t}`)) {
      let body = readFileSync(`./data/raw/${t}/${f}`, "utf8");
      if (patch?.[t]) body = patch[t](body);
      objects.set(`raw/${t}/${f}`, { body: Buffer.from(body), etag: `"${t}-${body.length}"` });
    }
  }
};
let etagN = 0;
S3Client.prototype.send = async function (cmd) {
  const n = cmd.constructor.name;
  const i = cmd.input;
  if (n === "ListObjectsV2Command") {
    return { Contents: [...objects.keys()].filter((k) => k.startsWith(i.Prefix)).sort().map((k) => ({ Key: k, Size: objects.get(k).body.length })) };
  }
  if (n === "GetObjectCommand") {
    const o = objects.get(i.Key);
    if (!o) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } });
    if (i.IfNoneMatch && i.IfNoneMatch === o.etag) throw Object.assign(new Error("Not Modified"), { name: "NotModified", $metadata: { httpStatusCode: 304 } });
    return { ETag: o.etag, Body: { transformToByteArray: async () => new Uint8Array(o.body), transformToString: async () => o.body.toString("utf8") } };
  }
  if (n === "PutObjectCommand") { objects.set(i.Key, { body: Buffer.from(i.Body), etag: `"e${++etagN}"` }); return {}; }
  if (n === "DeleteObjectsCommand") { for (const o of i.Delete.Objects) objects.delete(o.Key); return {}; }
  throw new Error(`unexpected S3 call ${n}`);
};

let modelReplies = [];
const modelCalls = [];
BedrockRuntimeClient.prototype.send = async function (cmd) {
  modelCalls.push(cmd.input);
  const next = modelReplies.shift();
  if (next instanceof Error) throw next;
  return { output: { message: { content: [{ text: next ?? "" }] } }, usage: { inputTokens: 100, outputTokens: 20 } };
};
const sqlReply = (sql, explanation = "") => JSON.stringify({ sql, explanation });

const { runPipeline, MANIFEST_KEY } = await import("./etl.mjs");
const { ask, handler } = await import("./api.mjs");
const { openReadOnly, runQuery } = await import("./duck.mjs");
const reset = () => { modelReplies = []; modelCalls.length = 0; };

// ---------------------------------------------------------------------------
// Real pipeline + real DuckDB
// ---------------------------------------------------------------------------
await test("ask before the pipeline ran: clear message", async () => {
  seedRaw();
  reset();
  modelReplies = [sqlReply("SELECT count(*) FROM sales")];
  const r = await ask("how many lines?");
  assert.equal(r.status, "error");
  assert.match(r.answer, /pipeline has not run/);
});

await test("ETL: quality gate stops bad data", async () => {
  // Inter-state line with CGST/SGST instead of IGST, and a wrong total.
  seedRaw({ sales: (csv) => csv.replace(/\n(STPL\/25-26\/00001,[^\n]*?),0\.00,0\.00,(\d+\.\d+),/, (m, a, igst) => `\n${a},${igst},0.00,0.00,`) });
  await assert.rejects(runPipeline({ bucket: process.env.DATA_BUCKET, workDir: "/tmp/poc07-test-etl" }), /quality gate failed: .*CGST\/SGST vs IGST by state \(1\)/);
  assert.ok(![...objects.keys()].some((k) => k.startsWith("curated/")), "nothing published when the gate fails");
});

await test("ETL: CSV -> quality gate -> partitioned Parquet + manifest", async () => {
  seedRaw();
  const out = await runPipeline({ bucket: process.env.DATA_BUCKET, workDir: "/tmp/poc07-test-etl" });
  assert.deepEqual(out.raw, expected.rows);
  assert.equal(out.quality_checks, `${QUALITY_CHECKS.length}/${QUALITY_CHECKS.length} passed`);
  assert.equal(out.partitions, expected.months);
  for (const t of ["customers", "products", "sales"]) assert.equal(out.curated[t].rows, expected.rows[t]);
  const keys = [...objects.keys()].filter((k) => k.startsWith("curated/"));
  assert.ok(keys.includes("curated/sales/invoice_month=2025-04/data_0.parquet") || keys.some((k) => /^curated\/sales\/invoice_month=2025-04\/.+\.parquet$/.test(k)), keys.join(" "));
  assert.ok(keys.includes(MANIFEST_KEY));
  const manifest = JSON.parse(objects.get(MANIFEST_KEY).body.toString());
  assert.equal(manifest.tables.sales.files.length, 12);
});

await test("ask on real data: total GST, top 3 states, March sales, CTE + join", async () => {
  reset();
  modelReplies = [sqlReply(EXAMPLES[0].sql, "Adds all GST."), "Total GST was ₹2.66 crore."];
  let r = await ask("What was the total GST collected in FY 2025-26?");
  assert.equal(r.status, "ok", JSON.stringify(r));
  assert.ok(Math.abs(Number(r.rows[0][0]) - expected.total_gst) < 0.01, r.rows[0][0]);
  assert.match(r.columns[0].type, /DECIMAL/);

  reset();
  modelReplies = [sqlReply("SELECT c.state, SUM(s.taxable_value) AS sales FROM sales s JOIN customers c ON s.customer_id = c.customer_id GROUP BY c.state ORDER BY sales DESC LIMIT 3"), "x"];
  r = await ask("Which 3 states had the highest sales?");
  assert.deepEqual(r.rows.map((x) => x[0]), expected.top3_states_by_taxable);

  reset();
  modelReplies = [sqlReply("SELECT SUM(taxable_value) AS sales FROM sales WHERE invoice_month = '2026-03'"), "x"];
  r = await ask("March 2026 sales?");
  assert.ok(Math.abs(Number(r.rows[0][0]) - expected.taxable_2026_03) < 0.01);

  reset();
  modelReplies = [sqlReply("WITH c AS (SELECT p.category, SUM(s.taxable_value) v FROM sales s JOIN products p USING (product_id) GROUP BY 1) SELECT category FROM c ORDER BY v DESC LIMIT 1"), "x"];
  r = await ask("top category?");
  assert.equal(r.status, "ok", JSON.stringify(r));
  assert.equal(r.rows[0][0], expected.top_category);

  reset();
  modelReplies = [sqlReply("SELECT fiscal_quarter, supply_type, count(*) FROM sales GROUP BY ALL ORDER BY ALL"), "x"];
  r = await ask("quarters");
  assert.equal(r.row_count, 8);
  assert.deepEqual(r.rows[0].slice(0, 2), ["Q1", "inter-state"]);
});

await test("ask: blocked, refused, retry after a query error, unparsable", async () => {
  reset();
  modelReplies = [sqlReply("DELETE FROM sales WHERE invoice_month = '2026-03'")];
  let r = await ask("Delete all invoices from March");
  assert.equal(r.status, "blocked");
  assert.equal(r.sql, null);
  assert.equal(modelCalls.length, 1);

  reset();
  modelReplies = [JSON.stringify({ sql: null, explanation: "I can only read the data." })];
  r = await ask("drop the sales table");
  assert.equal(r.status, "no_sql");

  reset();
  modelReplies = [sqlReply("SELECT SUM(revenue) FROM sales"), sqlReply("SELECT SUM(taxable_value) AS revenue FROM sales", "fixed"), "Total sales."];
  r = await ask("total revenue?");
  assert.equal(r.status, "ok", JSON.stringify(r));
  assert.equal(r.stats.attempts, 2);
  assert.match(modelCalls[1].messages[0].content[0].text, /revenue/i);
  assert.ok(Math.abs(Number(r.rows[0][0]) - expected.total_taxable) < 0.01);

  reset();
  modelReplies = ["no idea"];
  r = await ask("q");
  assert.equal(r.status, "error");

  reset();
  modelReplies = [sqlReply("SELECT * FROM sales WHERE invoice_month = '2030-01'")];
  r = await ask("2030?");
  assert.equal(r.answer, "The query returned no rows.");

  reset();
  modelReplies = [sqlReply("SELECT * FROM sales"), Object.assign(new Error("throttled"), { name: "ThrottlingException" })];
  r = await ask("all lines");
  assert.equal(r.row_count, 100);
  assert.equal(r.truncated, false); // the guard added LIMIT 100
  assert.match(r.answer, /100 rows/);
});

await test("read-only DuckDB refuses writes, files and settings even without the guard", async () => {
  // Load the data the api uses, then go straight to DuckDB.
  reset();
  modelReplies = [sqlReply("SELECT 1 AS one FROM products LIMIT 1"), "x"];
  await ask("warm up");
  const { curatedData } = await import("./api.mjs");
  const data = await curatedData();
  const db = await openReadOnly(data.dir);
  try {
    const n = await runQuery(db.con, "SELECT count(*) FROM sales");
    assert.equal(Number(n.rows[0][0]), expected.rows.sales);
    for (const sql of [
      "CREATE TABLE x AS SELECT 1",
      "DROP VIEW sales",
      "INSERT INTO sales SELECT * FROM sales",
      "SELECT * FROM read_csv('/etc/passwd')",
      "COPY (SELECT * FROM sales) TO '/tmp/poc07-leak.csv'",
      "ATTACH '/tmp/poc07-other.db' AS other",
      "SET enable_external_access = true",
      "INSTALL httpfs",
    ]) {
      await assert.rejects(runQuery(db.con, sql), undefined, `should fail: ${sql}`);
    }
  } finally {
    db.close();
  }
});

const call = (method, path, { body, key = "test-key" } = {}) => handler({
  requestContext: { http: { method } }, rawPath: path,
  headers: key ? { "x-poc-key": key } : {},
  body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
});

await test("API: page, health, auth, schema, input checks", async () => {
  reset();
  let r = await call("GET", "/", { key: null });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Ask the sales data/);
  assert.ok(!r.body.includes("prompt("), "UI must not use prompt()");
  assert.equal((await call("GET", "/api/health", { key: null })).statusCode, 200);
  assert.equal((await call("GET", "/api/schema", { key: null })).statusCode, 401);
  assert.equal((await call("GET", "/api/schema", { key: "wrong-key" })).statusCode, 401);
  r = await call("GET", "/api/schema");
  const s = JSON.parse(r.body);
  assert.deepEqual(Object.keys(s.tables), ["sales", "customers", "products"]);
  assert.equal((await call("POST", "/api/ask", { body: "{not json" })).statusCode, 400);
  assert.equal((await call("POST", "/api/ask", { body: { question: "  " } })).statusCode, 400);
  assert.equal((await call("POST", "/api/ask", { body: { question: "x".repeat(301) } })).statusCode, 400);
  assert.equal((await call("GET", "/api/nothing")).statusCode, 404);
  modelReplies = [sqlReply("SELECT count(*) AS lines FROM sales"), "There are many lines."];
  r = await call("POST", "/api/ask", { body: { question: "how many lines?" } });
  assert.equal(r.statusCode, 200);
  assert.equal(JSON.parse(r.body).rows[0][0], String(expected.rows.sales));
});

console.log(`${passed} tests passed`);

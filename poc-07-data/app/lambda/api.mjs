// UI + Text-to-SQL API on a Lambda function URL.
//
//   GET  /              the UI (index.html)
//   GET  /api/health    no key needed
//   GET  /api/schema    tables, columns, sample questions
//   POST /api/ask       { question } -> answer, SQL, explanation, rows
//
// Ask flow:
//   question -> Bedrock Nova (schema + examples) -> SQL
//            -> validator.mjs (SELECT only, allowed tables, LIMIT, one statement)
//            -> DuckDB's own parser lists the tables again (must be allowed tables)
//            -> DuckDB in this Lambda over the curated Parquet files
//               (read-only views, no other files or network, settings locked, 20 s limit)
//            -> on a query error, one retry with the error sent back to the model
//            -> Nova writes a one-line answer from the rows
//
// Every /api route except health needs the x-poc-key header (a shared demo
// key, not user authentication; see README, "Security").
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { QueryError, log, openReadOnly, runQuery, tablesIn } from "./duck.mjs";
import { writeAnswer, writeSql } from "./llm.mjs";
import { validateSql } from "./validator.mjs";
import { ALLOWED_TABLES, SAMPLE_QUESTIONS, TABLES } from "./schema.mjs";

export const MAX_QUESTION = 300;
export const MAX_ROWS = 200;
const MAX_ATTEMPTS = 2;
const s3 = new S3Client({});
const MANIFEST_KEY = "curated/_manifest.json";

let html;
const page = () => (html ??= readFileSync(new URL("./index.html", import.meta.url), "utf8"));

const json = (statusCode, body) => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify(body),
});

function authorized(headers) {
  const expected = Buffer.from(process.env.ACCESS_KEY ?? "");
  const given = Buffer.from(headers?.["x-poc-key"] ?? "");
  return expected.length > 0 && given.length === expected.length && timingSafeEqual(given, expected);
}

const addUsage = (total, u = {}) => {
  total.input_tokens += u.inputTokens ?? 0;
  total.output_tokens += u.outputTokens ?? 0;
};

// Copy the curated Parquet files listed in the manifest to /tmp, once per
// manifest version (the ETL writes the manifest last).
let cache = { etag: null, dir: null, manifest: null };
export async function curatedData(root = "/tmp/curated") {
  let res;
  try {
    res = await s3.send(new GetObjectCommand({ Bucket: process.env.DATA_BUCKET, Key: MANIFEST_KEY, IfNoneMatch: cache.etag ?? undefined }));
  } catch (err) {
    if (err.$metadata?.httpStatusCode === 304 && cache.dir) return cache;
    if (err.name === "NoSuchKey") throw new QueryError("the data pipeline has not run yet", "no_data");
    throw err;
  }
  const manifest = JSON.parse(await res.Body.transformToString());
  const dir = join(root, String(res.ETag ?? Date.now()).replace(/[^a-zA-Z0-9]/g, ""));
  rmSync(root, { recursive: true, force: true });
  for (const t of Object.values(manifest.tables)) {
    for (const f of t.files) {
      const obj = await s3.send(new GetObjectCommand({ Bucket: process.env.DATA_BUCKET, Key: f.key }));
      const path = join(dir, f.key.replace(/^curated\//, ""));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(await obj.Body.transformToByteArray()));
    }
  }
  cache = { etag: res.ETag, dir, manifest };
  log("data_loaded", { files: Object.values(manifest.tables).reduce((a, t) => a + t.files.length, 0), generated_at: manifest.generated_at });
  return cache;
}

export async function ask(question) {
  const t0 = Date.now();
  const stats = { attempts: 0, model_ms: 0, query_ms: 0, input_tokens: 0, output_tokens: 0 };
  const result = { question, status: "error", answer: "", explanation: "", sql: null, model_sql: null, stats };

  let previous;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    stats.attempts = attempt;
    const gen = await writeSql(question, previous);
    stats.model_ms += gen.ms;
    addUsage(stats, gen.usage);
    result.explanation = gen.explanation;
    result.model_sql = gen.sql;

    if (!gen.sql) {
      result.status = gen.parsed ? "no_sql" : "error";
      result.answer = gen.parsed
        ? (gen.explanation || "This question cannot be answered with a read-only query on the sales data.")
        : "The model did not return a usable answer. Please rephrase the question.";
      break;
    }

    const check = validateSql(gen.sql);
    if (!check.ok) {
      // Never retried: a blocked query is reported, not repaired.
      result.status = "blocked";
      result.blocked_reason = check.reason;
      result.answer = `Blocked by the SQL guard: ${check.reason}. Only read-only questions about the sales data are allowed.`;
      log("sql_blocked", { reason: check.reason });
      break;
    }
    result.sql = check.sql;

    const qt = Date.now();
    let db;
    try {
      const data = await curatedData();
      db = await openReadOnly(data.dir);
      // Second opinion from DuckDB's own parser: only allowed tables (CTE names may appear too).
      const parsed = await tablesIn(db.con, check.sql);
      const extra = parsed.filter((t) => !ALLOWED_TABLES.includes(t) && !new RegExp(`\\b${t}\\s+as\\s*\\(`, "i").test(check.sql));
      if (extra.length) {
        result.status = "blocked";
        result.blocked_reason = `table not allowed: ${extra.join(", ")}`;
        result.answer = `Blocked by the SQL guard: ${result.blocked_reason}.`;
        result.sql = null;
        log("sql_blocked", { reason: result.blocked_reason, by: "duckdb_parser" });
        break;
      }
      const q = await runQuery(db.con, check.sql, { maxRows: MAX_ROWS });
      stats.query_ms += Date.now() - qt;
      Object.assign(result, {
        status: "ok", columns: q.columns, rows: q.rows, row_count: q.rows.length, truncated: q.truncated,
        data_version: data.manifest.generated_at,
      });
      break;
    } catch (err) {
      stats.query_ms += Date.now() - qt;
      if (!(err instanceof QueryError)) throw err;
      log("query_failed", { attempt, kind: err.kind, error: err.message.slice(0, 300) });
      result.error = err.message.slice(0, 500);
      result.answer = err.kind === "no_data" ? "The data pipeline has not run yet." : "The query failed.";
      previous = { sql: check.sql, error: err.message };
      if (err.kind !== "error") break;
    } finally {
      db?.close();
    }
  }

  if (result.status === "ok") {
    if (!result.rows.length) {
      result.answer = "The query returned no rows.";
    } else {
      try {
        const a = await writeAnswer(question, result.columns, result.rows);
        stats.model_ms += a.ms;
        addUsage(stats, a.usage);
        result.answer = a.text || `${result.row_count} rows.`;
      } catch (err) {
        log("answer_failed", { name: err.name });
        result.answer = `${result.row_count} rows (see the table).`;
      }
    }
  }
  stats.total_ms = Date.now() - t0;
  log("asked", { status: result.status, attempts: stats.attempts, ms: stats.total_ms });
  return result;
}

export const handler = async (event) => {
  const method = event.requestContext?.http?.method ?? "GET";
  const path = event.rawPath ?? "/";
  try {
    if (method === "GET" && (path === "/" || path === "/index.html")) {
      return { statusCode: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }, body: page() };
    }
    if (path === "/api/health") return json(200, { ok: true });
    if (!path.startsWith("/api/")) return json(404, { error: "not found" });
    if (!authorized(event.headers)) return json(401, { error: "missing or wrong x-poc-key" });

    if (method === "GET" && path === "/api/schema") {
      return json(200, {
        tables: Object.fromEntries(Object.entries(TABLES).map(([n, t]) => [n, {
          description: t.description, partitioned_by: t.partitionedBy ?? null,
          columns: t.columns.map(([name, type, note]) => ({ name, type, note })),
        }])),
        samples: SAMPLE_QUESTIONS,
      });
    }

    if (method === "POST" && path === "/api/ask") {
      let body;
      try {
        body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body ?? "", "base64").toString("utf8") : event.body ?? "{}");
      } catch {
        return json(400, { error: "body must be JSON" });
      }
      const question = String(body?.question ?? "").replace(/\s+/g, " ").trim();
      if (!question) return json(400, { error: "question is required" });
      if (question.length > MAX_QUESTION) return json(400, { error: `question longer than ${MAX_QUESTION} characters` });
      return json(200, await ask(question));
    }
    return json(404, { error: "not found" });
  } catch (err) {
    log("error", { name: err.name, message: String(err.message).slice(0, 300) });
    return json(500, { error: "internal error" });
  }
};

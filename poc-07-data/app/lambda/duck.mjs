// DuckDB inside Lambda: open the curated Parquet files as read-only views and
// run one query with a time limit.
//
// Safety: the views live in a small database file opened READ_ONLY, then
//   allowed_directories = the curated folder only
//   enable_external_access = false   (no other files, no network, no ATTACH)
//   autoinstall / autoload extensions = false
//   lock_configuration = true        (a query cannot SET them back)
// A fresh connection is opened per question.
import { existsSync, renameSync, rmSync } from "node:fs";
import { DuckDBInstance } from "@duckdb/node-api";
import { ALLOWED_TABLES, TABLES } from "./schema.mjs";

export const log = (msg, extra = {}) => console.log(JSON.stringify({ msg, ...extra }));

export class QueryError extends Error {
  constructor(message, kind = "error") {
    super(message);
    this.name = "QueryError";
    this.kind = kind;
  }
}

const q = (s) => `'${String(s).replaceAll("'", "''")}'`;

// Build <dir>/catalog.duckdb once: a database file that holds only views over the Parquet files.
export async function buildCatalog(dir) {
  const path = `${dir}/catalog.duckdb`;
  if (existsSync(path)) return path;
  const tmp = `${path}.tmp`;
  rmSync(tmp, { force: true });
  const instance = await DuckDBInstance.create(tmp, { home_directory: "/tmp" });
  const con = await instance.connect();
  try {
    for (const t of ALLOWED_TABLES) {
      const glob = TABLES[t].partitionedBy ? `${dir}/${t}/*/*.parquet` : `${dir}/${t}/*.parquet`;
      const hive = TABLES[t].partitionedBy
        ? `, hive_partitioning = true, hive_types = {'${TABLES[t].partitionedBy}': VARCHAR}`
        : "";
      await con.run(`CREATE VIEW ${t} AS SELECT * FROM read_parquet(${q(glob)}${hive})`);
    }
    await con.run("CHECKPOINT");
  } finally {
    con.closeSync();
    instance.closeSync();
  }
  renameSync(tmp, path);
  return path;
}

// Open the catalog file READ_ONLY (no table can be created, changed or dropped),
// then lock it down: files only from <dir>, no network, no extensions, settings locked.
export async function openReadOnly(dir, { threads = 2, memory = "512MB" } = {}) {
  const path = await buildCatalog(dir);
  const instance = await DuckDBInstance.create(path, {
    access_mode: "READ_ONLY", threads: String(threads), memory_limit: memory, home_directory: "/tmp",
  });
  const con = await instance.connect();
  await con.run(`SET allowed_directories = [${q(`${dir}/`)}]`);
  await con.run("SET enable_external_access = false");
  await con.run("SET autoinstall_known_extensions = false");
  await con.run("SET autoload_known_extensions = false");
  await con.run("SET lock_configuration = true");
  return {
    con,
    close() { try { con.closeSync(); } catch {} try { instance.closeSync(); } catch {} },
  };
}

// Tables DuckDB's own parser finds in the SQL (a second check after validator.mjs).
export async function tablesIn(con, sql) {
  let names;
  try {
    names = await con.getTableNames(sql, false);
  } catch (err) {
    throw new QueryError(String(err.message ?? err).split("\n")[0].slice(0, 500));
  }
  return [...new Set(names.map((n) => String(n).toLowerCase()))];
}

const jsonValue = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "object") return v.toString();
  return String(v);
};

// Runs sql; returns { columns, rows, truncated, ms }. rows are arrays of strings (null for NULL).
export async function runQuery(con, sql, { maxRows = 200, timeoutMs = 20_000 } = {}) {
  const t0 = Date.now();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; con.interrupt(); }, timeoutMs);
  try {
    const reader = await con.runAndReadUntil(sql, maxRows + 1);
    const columns = reader.columnNames().map((name, i) => ({ name, type: reader.columnTypes()[i].toString() }));
    const all = reader.getRows();
    return {
      columns,
      rows: all.slice(0, maxRows).map((r) => r.map(jsonValue)),
      truncated: all.length > maxRows,
      ms: Date.now() - t0,
    };
  } catch (err) {
    if (timedOut) throw new QueryError(`query took longer than ${timeoutMs / 1000} s`, "timeout");
    throw new QueryError(String(err.message ?? err).split("\n")[0].slice(0, 500));
  } finally {
    clearTimeout(timer);
  }
}

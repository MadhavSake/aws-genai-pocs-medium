// SQL guard for model-written queries. The model's SQL is untrusted input:
// it only reaches DuckDB if it passes every rule here. (duck.mjs also opens
// the data read-only with file and network access switched off, so a query
// that slips past this check still cannot change data or read other files.)
//
// Rules
//   1. one statement, at most MAX_SQL characters, no comments
//   2. starts with SELECT or WITH
//   3. no write / DDL / admin keyword anywhere (outside string literals)
//   4. FROM / JOIN may only name the allowed tables (or CTEs defined in the query),
//      optionally qualified with this POC's database; no table functions
//   5. a LIMIT at the end: added when missing, lowered to MAX_LIMIT when larger
import { ALLOWED_TABLES } from "./schema.mjs";

export const MAX_SQL = 4000;
export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 200;

const BLOCKED = new Set([
  "insert", "update", "delete", "merge", "drop", "create", "alter", "truncate", "rename",
  "grant", "revoke", "deny", "call", "execute", "prepare", "deallocate", "unload", "msck",
  "repair", "show", "describe", "explain", "use", "vacuum", "optimize", "set", "reset",
  "analyze", "comment", "refresh", "start", "commit", "rollback", "load", "copy", "export",
  "import", "information_schema", "system", "pg_catalog", "fetch",
  // DuckDB: databases, extensions, settings, files, environment
  "attach", "detach", "install", "pragma", "checkpoint", "force", "secret", "getenv", "current_setting",
  "read_csv", "read_csv_auto", "read_parquet", "parquet_scan", "parquet_metadata", "parquet_schema",
  "read_json", "read_json_auto", "read_ndjson", "read_text", "read_blob", "glob", "sniff_csv",
  "query", "query_table", "duckdb_settings", "duckdb_secrets", "duckdb_extensions", "duckdb_databases",
  "duckdb_tables", "duckdb_columns", "duckdb_views", "duckdb_functions", "which_secret", "sqlite_master",
]);

// Words that end a FROM item (so "FROM sales WHERE" is not read as alias "where").
const CLAUSE = new Set([
  "where", "group", "order", "having", "limit", "offset", "join", "inner", "left", "right",
  "full", "cross", "natural", "on", "using", "union", "intersect", "except", "window", "as",
]);

const reject = (reason) => ({ ok: false, reason });

// Replace string literals with '' so keywords inside them are not checked.
// Double-quoted identifiers become plain identifiers (only simple names allowed).
function scrub(sql) {
  let out = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'") {
      let j = i + 1;
      for (; j < sql.length; j++) {
        if (sql[j] === "'" && sql[j + 1] === "'") { j++; continue; }
        if (sql[j] === "'") break;
      }
      if (j >= sql.length) return { error: "unterminated string literal" };
      out += "''";
      i = j;
    } else if (ch === '"') {
      const j = sql.indexOf('"', i + 1);
      if (j < 0) return { error: "unterminated quoted identifier" };
      const name = sql.slice(i + 1, j);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return { error: `quoted name not allowed: "${name.slice(0, 40)}"` };
      out += name;
      i = j;
    } else {
      out += ch;
    }
  }
  return { text: out };
}

function tokenize(text) {
  return text.toLowerCase().match(/[a-z_][a-z0-9_$]*(?:\.[a-z_][a-z0-9_$]*)*|\d+(?:\.\d+)?|[(),*]|[^\s\w]/g) ?? [];
}

export function validateSql(input, { allowedTables = ALLOWED_TABLES, database = "main" } = {}) {
  if (typeof input !== "string" || !input.trim()) return reject("empty SQL");
  let sql = input.trim().replace(/;\s*$/, "").trim();
  if (sql.length > MAX_SQL) return reject(`SQL longer than ${MAX_SQL} characters`);

  const s = scrub(sql);
  if (s.error) return reject(s.error);
  const text = s.text;

  if (text.includes(";")) return reject("more than one statement");
  if (/--|\/\*|\*\//.test(text)) return reject("comments are not allowed");
  if (/[`$\\]/.test(text)) return reject("character not allowed: ` $ or \\");

  const tokens = tokenize(text);
  if (!["select", "with"].includes(tokens[0])) return reject("only SELECT queries are allowed");

  for (const t of tokens) {
    for (const part of t.split(".")) {
      if (BLOCKED.has(part)) return reject(`keyword not allowed: ${part.toUpperCase()}`);
    }
  }

  // CTE names: "name AS (" or "name (a, b) AS ("
  const ctes = new Set();
  for (const m of text.toLowerCase().matchAll(/([a-z_][a-z0-9_]*)\s*(?:\([^()]*\))?\s+as\s*\(/g)) ctes.add(m[1]);

  const allowed = new Set(allowedTables);
  const tables = new Set();
  const checkTable = (name) => {
    const parts = name.split(".");
    let table = name;
    if (parts.length === 2 && parts[0] === database) table = parts[1];
    else if (parts.length > 1) return `table not allowed: ${name}`;
    if (ctes.has(table)) return null;
    if (!allowed.has(table)) return `table not allowed: ${name}`;
    tables.add(table);
    return null;
  };

  // FROM inside EXTRACT(x FROM d), SUBSTRING(s FROM 2), TRIM(' ' FROM s) or
  // "a IS [NOT] DISTINCT FROM b" is not a table reference.
  const FN_FROM = new Set(["extract", "substring", "trim", "overlay"]);
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === "(") { stack.push(tokens[i - 1]); continue; }
    if (tokens[i] === ")") { stack.pop(); continue; }
    if (tokens[i] !== "from" && tokens[i] !== "join") continue;
    if (tokens[i] === "from" && FN_FROM.has(stack.at(-1))) continue;
    if (tokens[i] === "from" && tokens[i - 1] === "distinct" && ["is", "not"].includes(tokens[i - 2])) continue;
    // A FROM item list: item [AS alias] [, item [AS alias]]...
    let j = i + 1;
    for (;;) {
      const t = tokens[j];
      if (t === undefined) return reject("missing table after FROM / JOIN");
      if (t === "(") break; // subquery: its own FROM is checked when the loop reaches it
      if (!/^[a-z_]/.test(t)) return reject(`unexpected token after FROM / JOIN: ${t}`);
      if (tokens[j + 1] === "(") return reject(`table functions are not allowed: ${t}`);
      const err = checkTable(t);
      if (err) return reject(err);
      j++;
      if (tokens[j] === "as") j++;
      if (tokens[j] && /^[a-z_]/.test(tokens[j]) && !CLAUSE.has(tokens[j])) j++; // alias
      if (tokens[i] === "from" && tokens[j] === ",") { j++; continue; }
      break;
    }
  }
  if (tables.size === 0) return reject("query must read from one of: " + [...allowed].join(", "));

  // LIMIT at the end of the statement (only the outermost query's LIMIT can sit there).
  const tail = sql.match(/\blimit\s+(\d+|all)\s*$/i);
  if (!tail) {
    sql = `${sql}\nLIMIT ${DEFAULT_LIMIT}`;
  } else if (tail[1].toLowerCase() === "all" || Number(tail[1]) > MAX_LIMIT) {
    sql = sql.slice(0, tail.index) + `LIMIT ${MAX_LIMIT}`;
  }

  return { ok: true, sql, tables: [...tables].sort() };
}

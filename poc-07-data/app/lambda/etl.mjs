// Pipeline Lambda (the deploy workflow invokes it after apply):
//   1. download raw/<table>/*.csv to /tmp
//   2. load into DuckDB, run the quality gate (stop if any check finds bad rows)
//   3. write curated Parquet: sales partitioned by invoice_month, the rest one file each
//   4. replace curated/ in S3, then write curated/_manifest.json last
//      (the api Lambda reads only what the manifest lists)
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { S3Client, ListObjectsV2Command, GetObjectCommand, PutObjectCommand, DeleteObjectsCommand } from "@aws-sdk/client-s3";
import { log } from "./duck.mjs";
import { QUALITY_CHECKS, RAW_TABLES, curatedCopySql, loadRawSql } from "./schema.mjs";

const s3 = new S3Client({});
export const MANIFEST_KEY = "curated/_manifest.json";

async function listKeys(Bucket, Prefix) {
  const keys = [];
  let token;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken: token }));
    for (const o of page.Contents ?? []) keys.push({ key: o.Key, size: o.Size ?? 0 });
    token = page.NextContinuationToken;
  } while (token);
  return keys;
}

const walk = (dir) => readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

export async function runPipeline({ bucket, workDir = "/tmp/etl" }) {
  const t0 = Date.now();
  rmSync(workDir, { recursive: true, force: true });
  const rawDir = join(workDir, "raw");
  const outDir = join(workDir, "curated");

  // 1. raw CSV
  const raw = {};
  for (const t of RAW_TABLES) {
    mkdirSync(join(rawDir, t), { recursive: true });
    const keys = (await listKeys(bucket, `raw/${t}/`)).filter((k) => k.key.endsWith(".csv"));
    if (!keys.length) throw new Error(`no CSV files under raw/${t}/`);
    for (const k of keys) {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: k.key }));
      writeFileSync(join(rawDir, t, k.key.split("/").pop()), Buffer.from(await res.Body.transformToByteArray()));
    }
    raw[t] = { files: keys.length, bytes: keys.reduce((a, k) => a + k.size, 0) };
  }

  // 2. load + quality gate
  const instance = await DuckDBInstance.create(":memory:", { threads: "2", memory_limit: "1GB", home_directory: "/tmp", temp_directory: "/tmp/duckdb_tmp" });
  const con = await instance.connect();
  try {
    for (const t of RAW_TABLES) {
      await con.run(loadRawSql(rawDir, t));
      raw[t].rows = Number((await con.runAndReadAll(`SELECT count(*) FROM raw_${t}`)).getRows()[0][0]);
    }
    const quality = [];
    for (const [name, sql] of QUALITY_CHECKS) {
      const bad = Number((await con.runAndReadAll(sql)).getRows()[0][0]);
      quality.push({ check: name, bad_rows: bad, passed: bad === 0 });
    }
    const failed = quality.filter((c) => !c.passed);
    if (failed.length) {
      log("quality_failed", { failed });
      const err = new Error(`quality gate failed: ${failed.map((c) => `${c.check} (${c.bad_rows})`).join("; ")}`);
      err.quality = quality;
      throw err;
    }

    // 3. curated Parquet
    mkdirSync(outDir, { recursive: true });
    for (const [t, sql] of Object.entries(curatedCopySql(outDir))) {
      if (t !== "sales") mkdirSync(join(outDir, t), { recursive: true });
      await con.run(sql);
    }

    // 4. upload: clear the old curated files, upload new ones, manifest last
    const old = (await listKeys(bucket, "curated/")).map((k) => ({ Key: k.key }));
    for (let i = 0; i < old.length; i += 1000) {
      await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: old.slice(i, i + 1000), Quiet: true } }));
    }
    const tables = {};
    for (const t of RAW_TABLES) tables[t] = { files: [], bytes: 0, rows: 0 };
    for (const file of walk(outDir)) {
      const rel = relative(outDir, file).split("\\").join("/");
      const t = rel.split("/")[0];
      const key = `curated/${rel}`;
      await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: readFileSync(file), ContentType: "application/vnd.apache.parquet" }));
      const bytes = statSync(file).size;
      tables[t].files.push({ key, bytes });
      tables[t].bytes += bytes;
    }
    for (const t of RAW_TABLES) {
      const glob = t === "sales" ? `${outDir}/sales/*/*.parquet` : `${outDir}/${t}/*.parquet`;
      tables[t].rows = Number((await con.runAndReadAll(`SELECT count(*) FROM read_parquet('${glob}')`)).getRows()[0][0]);
    }
    tables.sales.partitions = tables.sales.files.length;

    const manifest = { generated_at: new Date().toISOString(), raw, quality, tables };
    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: MANIFEST_KEY, Body: JSON.stringify(manifest, null, 2), ContentType: "application/json" }));
    const summary = {
      seconds: Math.round((Date.now() - t0) / 1000),
      raw: Object.fromEntries(Object.entries(raw).map(([t, r]) => [t, r.rows])),
      quality_checks: `${quality.length}/${quality.length} passed`,
      curated: Object.fromEntries(Object.entries(tables).map(([t, v]) => [t, { rows: v.rows, files: v.files.length, bytes: v.bytes }])),
      partitions: tables.sales.partitions,
    };
    log("pipeline_done", summary);
    return summary;
  } finally {
    try { con.closeSync(); } catch {}
    try { instance.closeSync(); } catch {}
    rmSync(workDir, { recursive: true, force: true });
  }
}

// Invoked directly with {} (aws lambda invoke).
export const handler = async (event = {}) => {
  if (event.Records) log("triggered_by_s3", { keys: event.Records.map((r) => r.s3?.object?.key).slice(0, 5) });
  return runPipeline({ bucket: process.env.DATA_BUCKET });
};

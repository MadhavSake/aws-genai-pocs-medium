// UI + API on a Lambda function URL.
//
//   GET    /                     the UI (index.html)
//   GET    /api/health           no key needed
//   GET    /api/documents        list (newest first)
//   GET    /api/documents/{id}   one record (masked values only)
//   POST   /api/upload           { docType, fileName, contentBase64 } -> incoming/<type>/...
//   DELETE /api/documents/{id}   purge: record, upload and results/<id>/
//
// Every /api route except health needs the x-poc-key header. This is a shared
// key for a demo, not user authentication.
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectsCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand, GetCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { DOC_TYPES, log } from "./common.mjs";

const s3 = new S3Client({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

let html;
const page = () => (html ??= readFileSync(new URL("./index.html", import.meta.url), "utf8"));

export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // function URL payload limit is 6 MB incl. base64
const CONTENT_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", pdf: "application/pdf", tif: "image/tiff", tiff: "image/tiff" };
const ID_RE = /^[a-f0-9]{32}$/;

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

export function safeFileName(name) {
  const base = String(name ?? "").split(/[\\/]/).pop();
  return base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(-80) || "upload";
}

export function uploadKey(docType, fileName, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `incoming/${docType}/${stamp}-${safeFileName(fileName)}`;
}

async function listDocuments() {
  const items = [];
  let ExclusiveStartKey;
  do {
    const res = await ddb.send(new ScanCommand({
      TableName: process.env.TABLE_NAME,
      ProjectionExpression: "doc_id, doc_type, #s, created_at, source_file, pii, checks, #e",
      ExpressionAttributeNames: { "#s": "status", "#e": "error" },
      ExclusiveStartKey,
    }));
    items.push(...(res.Items ?? []));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey && items.length < 500);
  items.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return items.map((i) => ({
    doc_id: i.doc_id,
    doc_type: i.doc_type,
    status: i.status,
    created_at: i.created_at,
    source_file: i.source_file,
    pii_count: i.pii?.count ?? 0,
    failed_checks: (i.checks ?? []).filter((c) => c.status === "fail").length,
    error: i.error,
  }));
}

async function upload(body) {
  const { docType, fileName, contentBase64 } = body ?? {};
  if (!DOC_TYPES.includes(docType)) return json(400, { error: `docType must be one of ${DOC_TYPES.join(", ")}` });
  const ext = String(fileName ?? "").split(".").pop().toLowerCase();
  const ContentType = CONTENT_TYPES[ext];
  if (!ContentType) return json(400, { error: "file must be PNG, JPEG, PDF or TIFF" });
  if (docType === "id" && !["png", "jpg", "jpeg"].includes(ext)) return json(400, { error: "ID documents must be PNG or JPEG (AnalyzeID)" });
  const bytes = Buffer.from(String(contentBase64 ?? ""), "base64");
  if (!bytes.length) return json(400, { error: "empty file" });
  if (bytes.length > MAX_UPLOAD_BYTES) return json(413, { error: "file is larger than 4 MB" });

  const Key = uploadKey(docType, fileName);
  await s3.send(new PutObjectCommand({ Bucket: process.env.BUCKET, Key, Body: bytes, ContentType }));
  log("uploaded", { docType, bytes: bytes.length });
  return json(202, { key: Key, message: "Uploaded. Processing starts in a few seconds." });
}

async function purge(docId) {
  const res = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { doc_id: docId } }));
  if (!res.Item) return json(404, { error: "not found" });
  const Bucket = process.env.BUCKET;
  let deleted = 0;

  const key = res.Item.source_key;
  if (typeof key === "string" && key.startsWith("incoming/")) {
    await s3.send(new DeleteObjectCommand({ Bucket, Key: key }));
    deleted++;
  }
  const listed = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: `results/${docId}/` }));
  const objects = (listed.Contents ?? []).map((o) => ({ Key: o.Key }));
  if (objects.length) {
    await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: objects, Quiet: true } }));
    deleted += objects.length;
  }
  await ddb.send(new DeleteCommand({ TableName: process.env.TABLE_NAME, Key: { doc_id: docId } }));
  log("purged", { docId, objects: deleted });
  return json(200, { purged: docId, objects: deleted });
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

    if (method === "GET" && path === "/api/documents") return json(200, { documents: await listDocuments() });

    const m = path.match(/^\/api\/documents\/([^/]+)$/);
    if (m) {
      if (!ID_RE.test(m[1])) return json(400, { error: "bad document id" });
      if (method === "GET") {
        const res = await ddb.send(new GetCommand({ TableName: process.env.TABLE_NAME, Key: { doc_id: m[1] } }));
        return res.Item ? json(200, res.Item) : json(404, { error: "not found" });
      }
      if (method === "DELETE") return await purge(m[1]);
    }

    if (method === "POST" && path === "/api/upload") {
      let raw = event.body ?? "";
      if (event.isBase64Encoded) raw = Buffer.from(raw, "base64").toString("utf8");
      let body;
      try { body = JSON.parse(raw); } catch { return json(400, { error: "invalid JSON" }); }
      return await upload(body);
    }
    return json(404, { error: "not found" });
  } catch (err) {
    console.error(JSON.stringify({ msg: "error", name: err.name, message: err.message }));
    return json(500, { error: "internal error" });
  }
};

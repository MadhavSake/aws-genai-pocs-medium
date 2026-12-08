// Step 4 of the pipeline: Comprehend PII detection, masking, and the DynamoDB
// record. Only masked values leave this function.
import { ComprehendClient, DetectPiiEntitiesCommand } from "@aws-sdk/client-comprehend";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { getJson, putJson, resultKey, log } from "./common.mjs";
import { maskText, maskValue } from "./rules.mjs";

const comprehend = new ComprehendClient({});
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

// DetectPiiEntities accepts up to 100 KB of UTF-8; 30,000 characters is safe
// even for 3-byte characters (₹, Devanagari).
export const MAX_PII_CHARS = 30000;
const MIN_SCORE = () => Number(process.env.PII_MIN_SCORE ?? "0.5");

// Always masked, whatever Comprehend says.
export const SENSITIVE_FIELDS = new Set([
  "panNumber", "name", "fatherName", "dob",
  "firstName", "middleName", "lastName", "dateOfBirth", "documentNumber", "address",
]);
// Never masked: business registration numbers and amounts are needed for review.
const KEEP_FIELDS = new Set(["supplierGstin", "buyerGstin", "subtotal", "total", "invoiceNumber", "invoiceDate", "vendorName"]);

export async function detectPii(text) {
  if (!text?.trim()) return [];
  const res = await comprehend.send(new DetectPiiEntitiesCommand({
    Text: text.slice(0, MAX_PII_CHARS),
    LanguageCode: "en",
  }));
  return (res.Entities ?? []).filter((e) => (e.Score ?? 0) >= MIN_SCORE());
}

// Comprehend does not reliably flag Indian IDs (the first live run returned no
// entity for a PAN), so known ID patterns are masked as well.
export const ID_PATTERNS = [
  { type: "IN_PAN", re: /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g },                 // not inside a GSTIN (no word boundary there)
  { type: "IN_AADHAAR", re: /\b[2-9][0-9]{3}[ -]?[0-9]{4}[ -]?[0-9]{4}\b/g },
];

// After Comprehend: mask ID patterns, then any remaining raw value of a
// sensitive field (e.g. a name Comprehend missed). Returns text + extra counts.
export function maskRemaining(text, rawFields) {
  const counts = {};
  const add = (t, n) => { if (n) counts[t] = (counts[t] ?? 0) + n; };
  let out = text;
  for (const { type, re } of ID_PATTERNS) {
    let n = 0;
    out = out.replace(re, () => { n++; return `[${type}]`; });
    add(type, n);
  }
  for (const [k, v] of Object.entries(rawFields ?? {})) {
    const value = String(v ?? "").trim();
    if (!SENSITIVE_FIELDS.has(k) || value.length < 3) continue;
    const n = out.split(value).length - 1;
    if (n) out = out.split(value).join(`[${k}]`);
    add("FIELD_VALUE", n);
  }
  return { text: out, counts };
}

export function maskDocument(doc, entities) {
  const text = doc.text ?? "";
  const piiValues = entities
    .map((e) => text.slice(e.BeginOffset, e.EndOffset).trim())
    .filter((v) => v.length >= 3);
  const containsPii = (v) => piiValues.some((p) => String(v).includes(p) || p.includes(String(v)));

  const fields = {};
  for (const [k, v] of Object.entries(doc.fields ?? {})) {
    fields[k] = !KEEP_FIELDS.has(k) && (SENSITIVE_FIELDS.has(k) || containsPii(v)) ? maskValue(v) : v;
  }
  const types = {};
  for (const e of entities) types[e.Type] = (types[e.Type] ?? 0) + 1;

  const rest = maskRemaining(maskText(text.slice(0, MAX_PII_CHARS), entities), doc.fields);
  for (const [t, n] of Object.entries(rest.counts)) types[t] = (types[t] ?? 0) + n;

  return {
    fields,
    text: rest.text,
    pii: { count: Object.values(types).reduce((a, b) => a + b, 0), types },
  };
}

export const handler = async (input) => {
  const { docId, bucket, key, docType, fileName, extractedKey, checks, status } = input;
  const doc = await getJson(bucket, extractedKey);
  const entities = await detectPii(doc.text);
  const masked = maskDocument(doc, entities);

  await putJson(bucket, resultKey(docId, "masked.json"), { docId, docType, ...masked });

  const now = new Date();
  const ttlDays = Number(process.env.RECORD_TTL_DAYS ?? "30");
  await ddb.send(new PutCommand({
    TableName: process.env.TABLE_NAME,
    Item: {
      doc_id: docId,
      doc_type: docType,
      status,
      created_at: now.toISOString(),
      expires_at: Math.floor(now.getTime() / 1000) + ttlDays * 86400,
      source_file: fileName,
      source_key: key,
      textract_api: doc.api,
      fields: masked.fields,
      line_items: doc.lineItems ?? [],
      tax_lines: doc.taxes ?? [],
      checks,
      pii: masked.pii,
      masked_text: masked.text.slice(0, 4000),
    },
  }));

  log("stored", { docId, status, piiCount: masked.pii.count });
  return { docId, docType, status, pii: masked.pii };
};

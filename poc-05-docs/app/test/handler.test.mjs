// POC 05 pipeline tests with mocked AWS clients.
// CI copies ../lambda/*.mjs, this file and fixtures/ into one folder, then runs it.
// Fixtures are hand-built in the shape of real Textract responses with fictional
// data; replace them with recorded responses after the first apply.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { S3Client } from "@aws-sdk/client-s3";
import { SFNClient } from "@aws-sdk/client-sfn";
import { TextractClient } from "@aws-sdk/client-textract";
import { ComprehendClient } from "@aws-sdk/client-comprehend";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

Object.assign(process.env, {
  AWS_REGION: "ap-south-1",
  STATE_MACHINE_ARN: "arn:aws:states:ap-south-1:111122223333:stateMachine:genai-poc05-lite-pipeline",
  TABLE_NAME: "genai-poc05-lite-documents",
  RECORD_TTL_DAYS: "30",
});

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const BUCKET = "genai-poc05-lite-docs-111122223333";

// --- mocks --------------------------------------------------------------------
const objects = new Map();
S3Client.prototype.send = async function (cmd) {
  const { Bucket, Key, Body } = cmd.input;
  const id = `${Bucket}/${Key}`;
  if (cmd.constructor.name === "PutObjectCommand") { objects.set(id, Body); return {}; }
  if (cmd.constructor.name === "GetObjectCommand") {
    if (!objects.has(id)) { const e = new Error("NoSuchKey"); e.name = "NoSuchKey"; throw e; }
    return { Body: { transformToString: async () => objects.get(id) } };
  }
  if (cmd.constructor.name === "DeleteObjectCommand") { objects.delete(id); return {}; }
  if (cmd.constructor.name === "ListObjectsV2Command") {
    const prefix = `${Bucket}/${cmd.input.Prefix}`;
    return { Contents: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ Key: k.slice(Bucket.length + 1) })) };
  }
  if (cmd.constructor.name === "DeleteObjectsCommand") {
    for (const o of cmd.input.Delete.Objects) objects.delete(`${Bucket}/${o.Key}`);
    return {};
  }
  throw new Error(`unexpected ${cmd.constructor.name}`);
};

const executions = [];
SFNClient.prototype.send = async function (cmd) {
  if (executions.some((e) => e.name === cmd.input.name)) {
    const e = new Error("exists"); e.name = "ExecutionAlreadyExists"; throw e;
  }
  executions.push(cmd.input);
  return { executionArn: `arn:exec:${cmd.input.name}` };
};

const textractCalls = [];
TextractClient.prototype.send = async function (cmd) {
  textractCalls.push({ name: cmd.constructor.name, input: cmd.input });
  if (cmd.constructor.name === "AnalyzeExpenseCommand") return fixture("analyze-expense-invoice.json");
  if (cmd.constructor.name === "AnalyzeDocumentCommand") return fixture("analyze-document-pan.json");
  throw new Error(`unexpected ${cmd.constructor.name}`);
};

// Comprehend mock: flags known personal values at their real offsets.
const PII = { "RAHUL DESHMUKH": "NAME", "Rahul Deshmukh": "NAME", "SURESH DESHMUKH": "NAME", "15/08/1994": "DATE_TIME", "+91 98220 12345": "PHONE" }; // like the live run: no entity for the PAN
ComprehendClient.prototype.send = async function (cmd) {
  const text = cmd.input.Text;
  const Entities = [];
  for (const [value, Type] of Object.entries(PII)) {
    let i = text.indexOf(value);
    while (i >= 0) { Entities.push({ Type, Score: 0.99, BeginOffset: i, EndOffset: i + value.length }); i = text.indexOf(value, i + 1); }
  }
  Entities.push({ Type: "ADDRESS", Score: 0.2, BeginOffset: 0, EndOffset: 3 }); // below threshold, ignored
  return { Entities };
};

const items = [];
DynamoDBDocumentClient.prototype.send = async function (cmd) {
  const name = cmd.constructor.name;
  if (name === "PutCommand") { items.push(cmd.input.Item); return {}; }
  if (name === "ScanCommand") return { Items: items.map((i) => ({ ...i })) };
  if (name === "GetCommand") return { Item: items.find((i) => i.doc_id === cmd.input.Key.doc_id) };
  if (name === "DeleteCommand") { const i = items.findIndex((x) => x.doc_id === cmd.input.Key.doc_id); if (i >= 0) items.splice(i, 1); return {}; }
  throw new Error(`unexpected ${name}`);
};

const rules = await import("./rules.mjs");
const start = await import("./start.mjs");
const extract = await import("./extract.mjs");
const validate = await import("./validate.mjs");
const mask = await import("./mask.mjs");

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log(`ok - ${name}`); };

// --- rules ----------------------------------------------------------------------
await test("PAN format and holder type", () => {
  assert.equal(rules.checkPan("ABCPD1234E").status, "pass");
  assert.match(rules.checkPan("abcpd 1234e").detail, /individual/);
  assert.equal(rules.checkPan("ABCD1234E").status, "fail");
  assert.equal(rules.checkPan("ABCXD1234E").status, "fail"); // X is not a holder type
  assert.equal(rules.checkPan("").status, "not_found");
});

await test("GSTIN check character, state code and embedded PAN", () => {
  assert.equal(rules.checkGstin("27AAPFU0939F1ZV").status, "pass"); // widely published sample
  assert.equal(rules.checkGstin("27AAACM1234Q1ZB").status, "pass");
  assert.equal(rules.checkGstin("27AAACM1234Q1ZC").detail, "check character does not match");
  assert.match(rules.checkGstin("45AAACM1234Q1ZB").detail, /state code/);
  assert.equal(rules.checkGstin("27AAACM1234Q1Z").status, "fail");
  assert.equal(rules.checkGstin(undefined).status, "not_found");
});

await test("amount parsing", () => {
  assert.equal(rules.parseAmount("₹1,18,000.50"), 118000.5);
  assert.equal(rules.parseAmount("Rs. 1,180"), 1180);
  assert.equal(rules.parseAmount("INR 99.9"), 99.9);
  assert.equal(rules.parseAmount("(500.00)"), -500);
  assert.equal(rules.parseAmount("N/A"), null);
});

const baseInvoice = {
  supplierGstin: "27AAACM1234Q1ZB",
  buyerGstin: "27AABCP5678K1ZV",
  subtotal: "15,000.00",
  total: "17,700.00",
  taxes: [{ label: "CGST @ 9%", amount: "1,350.00" }, { label: "SGST @ 9%", amount: "1,350.00" }],
  lineItems: [{ amount: "10,000.00" }, { amount: "5,000.00" }],
};
const byId = (checks) => Object.fromEntries(checks.map((c) => [c.id, c]));

await test("invoice: all checks pass for a correct intra-state invoice", () => {
  const c = byId(rules.validateInvoice(baseInvoice));
  for (const id of ["supplier_gstin", "buyer_gstin", "line_items_match_subtotal", "total_matches", "tax_split"]) {
    assert.equal(c[id].status, "pass", `${id}: ${c[id].detail}`);
  }
  assert.equal(rules.overallStatus(Object.values(c)), "processed");
});

await test("invoice: wrong total and wrong tax split are caught", () => {
  const c = byId(rules.validateInvoice({ ...baseInvoice, total: "18,000.00" }));
  assert.equal(c.total_matches.status, "fail");
  assert.equal(rules.overallStatus(Object.values(c)), "needs_review");

  const inter = byId(rules.validateInvoice({ ...baseInvoice, buyerGstin: "29AABCP5678K1ZR" }));
  assert.match(inter.tax_split.detail, /should charge IGST/);

  const igstIntra = byId(rules.validateInvoice({ ...baseInvoice, taxes: [{ label: "IGST 18%", amount: "2,700" }] }));
  assert.match(igstIntra.tax_split.detail, /should not charge IGST/);

  const uneven = byId(rules.validateInvoice({ ...baseInvoice, taxes: [{ label: "CGST", amount: "1,350" }, { label: "SGST", amount: "1,000" }] }));
  assert.equal(uneven.tax_split.status, "fail");
});

await test("invoice: ₹1 rounding tolerance and missing values", () => {
  assert.equal(byId(rules.validateInvoice({ ...baseInvoice, total: "17,700.80" })).total_matches.status, "pass");
  const c = byId(rules.validateInvoice({ supplierGstin: "27AAACM1234Q1ZB" }));
  assert.equal(c.total_matches.status, "not_found");
  assert.equal(c.tax_split.status, "not_found");
  assert.equal(rules.overallStatus(Object.values(c)), "processed"); // GSTIN passed

  // Nothing could be verified -> needs_review, not processed.
  const none = Object.values(byId(rules.validateInvoice({ total: "59." })));
  assert.equal(rules.overallStatus(none), "needs_review");
});

await test("amounts: OCR trailing dot and decimal comma", () => {
  assert.equal(rules.parseAmount("50."), 50);
  assert.equal(rules.parseAmount("18,0"), 18);
  assert.equal(rules.parseAmount("9,50"), 9.5);
  assert.equal(rules.parseAmount("1,18,000"), 118000);
  assert.equal(rules.parseAmount("1,180"), 1180);
});

await test("PAN card checks", () => {
  const ok = byId(rules.validatePanCard({ panNumber: "ABCPD1234E", name: "X", dob: "15/08/1994" }));
  assert.deepEqual([ok.pan_format.status, ok.name_present.status, ok.dob_valid.status], ["pass", "pass", "pass"]);
  assert.equal(byId(rules.validatePanCard({ panNumber: "ABCPD1234E", dob: "31/02/1994" })).dob_valid.status, "fail");
  assert.equal(byId(rules.validatePanCard({ dob: "01/01/2999" })).dob_valid.status, "fail");
});

await test("masking", () => {
  assert.equal(rules.maskValue("ABCPD1234E"), "AB******4E");
  assert.equal(rules.maskValue("RAHUL DESHMUKH"), "RA*** ******KH");
  assert.equal(rules.maskValue("abc"), "***");
  const text = "Name RAHUL DESHMUKH DOB 15/08/1994";
  const ents = [{ Type: "NAME", BeginOffset: 5, EndOffset: 19 }, { Type: "NAME", BeginOffset: 11, EndOffset: 19 }, { Type: "DATE_TIME", BeginOffset: 24, EndOffset: 34 }];
  assert.equal(rules.maskText(text, ents), "Name [NAME] DOB [DATE_TIME]");
});

// --- start ----------------------------------------------------------------------
const s3Record = (key, etag = "abc123", size = 2048) => ({ s3: { bucket: { name: BUCKET }, object: { key, eTag: etag, size } } });

await test("start: one execution per document, duplicates and other prefixes skipped", async () => {
  const res = await start.handler({ Records: [
    s3Record("incoming/invoice/Tax+Invoice+0142.pdf"),
    s3Record("incoming/invoice/Tax+Invoice+0142.pdf"), // S3 redelivery
    s3Record("incoming/passport/scan.png"),             // unknown type -> other
    s3Record("results/x/textract.json"),                // not an upload
    s3Record("incoming/pan/huge.png", "e", 11 * 1024 * 1024),
  ] });
  assert.equal(res.started.length, 2);
  const first = JSON.parse(executions[0].input);
  assert.deepEqual([first.key, first.docType, first.fileName], ["incoming/invoice/Tax Invoice 0142.pdf", "invoice", "Tax Invoice 0142.pdf"]);
  assert.equal(executions[0].name, first.docId);
  assert.equal(JSON.parse(executions[1].input).docType, "other");
});

// --- full pipeline: invoice ---------------------------------------------------
const runPipeline = async (key) => {
  const doc = start.parseRecord(s3Record(key, `etag-${key}`));
  const a = await extract.handler(doc);
  const b = await validate.handler(a);
  const c = await mask.handler(b);
  return { a, b, c, item: items.at(-1) };
};

await test("invoice pipeline: extract, validate, mask, store", async () => {
  const { a, b, c, item } = await runPipeline("incoming/invoice/inv-0142.pdf");
  assert.equal(textractCalls.at(-1).name, "AnalyzeExpenseCommand");
  assert.deepEqual(textractCalls.at(-1).input.Document, { S3Object: { Bucket: BUCKET, Name: "incoming/invoice/inv-0142.pdf" } });

  // Step outputs carry pointers and counts, never document values.
  assert.deepEqual(a.extract, { api: "AnalyzeExpense", fieldCount: 8, lineItemCount: 2, taxLineCount: 2, textChars: a.extract.textChars });
  assert.ok(!JSON.stringify([a, b, c]).includes("Rahul"));

  const extracted = JSON.parse(objects.get(`${BUCKET}/${a.extractedKey}`));
  assert.equal(extracted.fields.total, "₹17,700.00"); // highest-confidence TOTAL wins
  assert.equal(extracted.fields.supplierGstin, "27AAACM1234Q1ZB");
  assert.equal(extracted.fields.buyerGstin, "27AABCP5678K1ZV");
  assert.ok(objects.has(`${BUCKET}/results/${a.docId}/textract.json`));

  assert.equal(b.status, "processed");
  assert.equal(item.status, "processed");
  assert.equal(item.fields.supplierGstin, "27AAACM1234Q1ZB"); // business IDs kept
  assert.equal(item.fields.total, "₹17,700.00");
  assert.match(item.masked_text, /Contact: \[NAME\], \[PHONE\]/);
  assert.deepEqual(item.pii, { count: 2, types: { NAME: 1, PHONE: 1 } });
  assert.equal(item.expires_at - Math.floor(Date.parse(item.created_at) / 1000), 30 * 86400);
});

await test("PAN pipeline: queries, fallback-free normalisation, everything personal masked", async () => {
  const { a, item } = await runPipeline("incoming/pan/pan-card.png");
  const call = textractCalls.at(-1);
  assert.deepEqual(call.input.FeatureTypes, ["QUERIES"]);
  assert.equal(call.input.QueriesConfig.Queries.length, 4);

  const extracted = JSON.parse(objects.get(`${BUCKET}/${a.extractedKey}`));
  assert.equal(extracted.fields.panNumber, "ABCPD1234E"); // space removed, best answer chosen

  assert.equal(item.status, "processed");
  assert.deepEqual(item.fields, { panNumber: "AB******4E", name: "RA*** ******KH", fatherName: "SU**** ******KH", dob: "15******94" });
  for (const raw of ["ABCPD1234E", "RAHUL", "SURESH", "15/08/1994"]) assert.ok(!JSON.stringify(item).includes(raw), raw);
  const masked = JSON.parse(objects.get(`${BUCKET}/results/${a.docId}/masked.json`));
  assert.ok(!masked.text.includes("DESHMUKH"));
  assert.ok(!masked.text.includes("ABCPD1234E") && masked.text.includes("[IN_PAN]"));
  assert.equal(item.pii.types.IN_PAN, 1);
});

await test("PAN fallback to text when the query answer is not a PAN", () => {
  const res = fixture("analyze-document-pan.json");
  for (const b of res.Blocks) if (b.Id === "r0") b.Text = "INCOME TAX";
  assert.equal(extract.normalizePan(res).fields.panNumber, "ABCPD1234E");
});

await test("PAN name order follows the card when Queries swap them", () => {
  const res = fixture("analyze-document-pan.json");
  for (const b of res.Blocks) {
    if (b.Id === "r1") b.Text = "SURESH DESHMUKH";
    if (b.Id === "r2") b.Text = "RAHUL DESHMUKH";
  }
  const f = extract.normalizePan(res).fields;
  assert.equal(f.name, "RAHUL DESHMUKH");
  assert.equal(f.fatherName, "SURESH DESHMUKH");

  // Answer geometry wins when present (lower Top = higher on the card).
  for (const b of res.Blocks) {
    if (b.Id === "r1") b.Geometry = { BoundingBox: { Top: 0.6 } };
    if (b.Id === "r2") b.Geometry = { BoundingBox: { Top: 0.4 } };
  }
  assert.equal(extract.normalizePan(res).fields.name, "RAHUL DESHMUKH");
});

await test("FORMS normalisation for other documents", () => {
  const res = { Blocks: [
    { BlockType: "KEY_VALUE_SET", Id: "k1", EntityTypes: ["KEY"], Relationships: [{ Type: "CHILD", Ids: ["w1"] }, { Type: "VALUE", Ids: ["v1"] }] },
    { BlockType: "KEY_VALUE_SET", Id: "v1", EntityTypes: ["VALUE"], Relationships: [{ Type: "CHILD", Ids: ["w2", "w3"] }] },
    { BlockType: "WORD", Id: "w1", Text: "Policy:" },
    { BlockType: "WORD", Id: "w2", Text: "HL-2026" },
    { BlockType: "WORD", Id: "w3", Text: "-0091" },
    { BlockType: "LINE", Id: "l1", Text: "Policy: HL-2026 -0091" },
  ] };
  const out = extract.normalizeForms(res);
  assert.deepEqual(out.fields, { Policy: "HL-2026 -0091" });
  assert.equal(validate.runChecks({ docType: "other", fields: out.fields })[0].status, "pass");
});

await test("pattern masking: PAN, Aadhaar and missed field values, GSTIN kept", () => {
  const text = "GSTIN 27AAACM1234Q1ZB PAN ABCPD1234E Aadhaar 2345 6789 0123 holder Priya Kulkarni";
  const { text: out, counts } = mask.maskRemaining(text, { name: "Priya Kulkarni", supplierGstin: "27AAACM1234Q1ZB" });
  assert.equal(out, "GSTIN 27AAACM1234Q1ZB PAN [IN_PAN] Aadhaar [IN_AADHAAR] holder [name]");
  assert.deepEqual(counts, { IN_PAN: 1, IN_AADHAAR: 1, FIELD_VALUE: 1 });
  assert.equal(mask.maskRemaining("Invoice 1234 5678 total 17700", {}).text, "Invoice 1234 5678 total 17700");
});

await test("Comprehend input stays under the size limit", async () => {
  let sent = 0;
  const orig = ComprehendClient.prototype.send;
  ComprehendClient.prototype.send = async function (cmd) { sent = cmd.input.Text.length; return { Entities: [] }; };
  await mask.detectPii("₹".repeat(mask.MAX_PII_CHARS + 500));
  assert.equal(sent, mask.MAX_PII_CHARS);
  assert.ok(Buffer.byteLength("₹".repeat(sent)) <= 100 * 1024);
  assert.deepEqual(await mask.detectPii("   "), []);
  ComprehendClient.prototype.send = orig;
});


// --- UI / API -------------------------------------------------------------------
process.env.ACCESS_KEY = "test-key";
process.env.BUCKET = BUCKET;
const { writeFileSync, existsSync } = await import("node:fs");
if (!existsSync(new URL("./index.html", import.meta.url))) writeFileSync(new URL("./index.html", import.meta.url), "<html>ui</html>");
const api = await import("./api.mjs");
const req = (method, path, body, headers = { "x-poc-key": "test-key" }) => api.handler({
  rawPath: path, requestContext: { http: { method } }, headers,
  body: body === undefined ? undefined : JSON.stringify(body),
});
const parse = (r) => JSON.parse(r.body);

await test("api: page, health and shared key", async () => {
  const page = await req("GET", "/", undefined, {});
  assert.equal(page.statusCode, 200);
  assert.match(page.headers["content-type"], /text\/html/);
  assert.equal((await req("GET", "/api/health", undefined, {})).statusCode, 200);
  assert.equal((await req("GET", "/api/documents", undefined, {})).statusCode, 401);
  assert.equal((await req("GET", "/api/documents", undefined, { "x-poc-key": "wrong-key" })).statusCode, 401);
  assert.equal((await req("GET", "/nope")).statusCode, 404);
});

await test("api: list is newest first, with counts but no field values", async () => {
  const { documents } = parse(await req("GET", "/api/documents"));
  assert.equal(documents.length, 2);
  assert.ok(documents[0].created_at >= documents[1].created_at);
  assert.equal(documents.find((d) => d.doc_type === "pan").pii_count, 4);
  assert.ok(!JSON.stringify(documents).includes("AB******4E"));
});

await test("api: upload validates type, extension and size", async () => {
  const content = Buffer.from("fake image").toString("base64");
  const ok = await req("POST", "/api/upload", { docType: "invoice", fileName: "../My Invoice (1).png", contentBase64: content });
  assert.equal(ok.statusCode, 202);
  const key = parse(ok).key;
  assert.match(key, /^incoming\/invoice\/\d{14}-My-Invoice-1-.png$/);
  assert.ok(objects.has(`${BUCKET}/${key}`));
  assert.equal((await req("POST", "/api/upload", { docType: "passport", fileName: "a.png", contentBase64: content })).statusCode, 400);
  assert.equal((await req("POST", "/api/upload", { docType: "pan", fileName: "a.exe", contentBase64: content })).statusCode, 400);
  assert.equal((await req("POST", "/api/upload", { docType: "id", fileName: "a.pdf", contentBase64: content })).statusCode, 400);
  const big = Buffer.alloc(api.MAX_UPLOAD_BYTES + 1).toString("base64");
  assert.equal((await req("POST", "/api/upload", { docType: "pan", fileName: "a.png", contentBase64: big })).statusCode, 413);
  assert.equal((await api.handler({ rawPath: "/api/upload", requestContext: { http: { method: "POST" } }, headers: { "x-poc-key": "test-key" }, body: "{" })).statusCode, 400);
});

await test("api: detail and purge remove record, upload and results", async () => {
  const pan = items.find((i) => i.doc_type === "pan");
  objects.set(`${BUCKET}/${pan.source_key}`, "image");
  const detail = parse(await req("GET", `/api/documents/${pan.doc_id}`));
  assert.equal(detail.fields.panNumber, "AB******4E");
  assert.equal((await req("GET", "/api/documents/not-an-id")).statusCode, 400);

  const res = await req("DELETE", `/api/documents/${pan.doc_id}`);
  assert.equal(res.statusCode, 200);
  assert.equal(parse(res).objects, 4); // upload + textract.json + extracted.json + masked.json
  assert.ok(![...objects.keys()].some((k) => k.includes(pan.doc_id) || k.endsWith(pan.source_key)));
  assert.equal((await req("GET", `/api/documents/${pan.doc_id}`)).statusCode, 404);
  assert.equal((await req("DELETE", `/api/documents/${pan.doc_id}`)).statusCode, 404);
});

console.log(`\n${passed} tests passed`);

// Step 2 of the pipeline: Textract -> normalised document JSON in S3.
//
// Raw values (PAN, names, dates of birth) stay in S3 under results/<docId>/;
// the step returns only a pointer and counts, so the Step Functions execution
// history never contains personal data.
import {
  TextractClient,
  AnalyzeExpenseCommand,
  AnalyzeDocumentCommand,
  AnalyzeIDCommand,
} from "@aws-sdk/client-textract";
import { putJson, resultKey, log } from "./common.mjs";
import { GSTIN_SEARCH_RE, PAN_SEARCH_RE } from "./rules.mjs";

const textract = new TextractClient({});

export const PAN_QUERIES = [
  { Alias: "PAN_NUMBER", Text: "What is the Permanent Account Number?" },
  { Alias: "NAME", Text: "What is the name of the card holder?" },
  { Alias: "FATHER_NAME", Text: "What is the father's name?" },
  { Alias: "DOB", Text: "What is the date of birth?" },
];

const linesOf = (blocks) => (blocks ?? []).filter((b) => b.BlockType === "LINE").map((b) => b.Text).join("\n");
const unique = (arr) => [...new Set(arr)];

// --- invoice: AnalyzeExpense --------------------------------------------------
const EXPENSE_FIELD_MAP = {
  VENDOR_NAME: "vendorName",
  INVOICE_RECEIPT_ID: "invoiceNumber",
  INVOICE_RECEIPT_DATE: "invoiceDate",
  RECEIVER_NAME: "buyerName",
  SUBTOTAL: "subtotal",
  TOTAL: "total",
};

export function normalizeExpense(res) {
  const doc = res.ExpenseDocuments?.[0] ?? {};
  const fields = {};
  const best = {};
  const taxes = [];
  const gstinLabelled = [];

  for (const f of doc.SummaryFields ?? []) {
    const type = f.Type?.Text;
    const value = f.ValueDetection?.Text?.trim();
    const label = f.LabelDetection?.Text?.trim() ?? "";
    if (!value) continue;
    if (type === "TAX") {
      taxes.push({ label: label || "TAX", amount: value });
      continue;
    }
    if (/GSTIN|GST\s*(NO|NUMBER|REG)/i.test(label)) gstinLabelled.push(value.toUpperCase().replace(/\s/g, ""));
    const key = EXPENSE_FIELD_MAP[type];
    const conf = f.ValueDetection?.Confidence ?? 0;
    if (key && conf > (best[key] ?? -1)) {
      fields[key] = value;
      best[key] = conf;
    }
  }

  const lineItems = [];
  for (const group of doc.LineItemGroups ?? []) {
    for (const item of group.LineItems ?? []) {
      const get = (t) => item.LineItemExpenseFields?.find((x) => x.Type?.Text === t)?.ValueDetection?.Text?.trim();
      const description = get("ITEM");
      const amount = get("PRICE");
      if (description || amount) {
        lineItems.push({ description: description ?? "", quantity: get("QUANTITY") ?? null, unitPrice: get("UNIT_PRICE") ?? null, amount: amount ?? null });
      }
    }
  }

  const text = linesOf(doc.Blocks);
  // Labelled GSTINs first, then any others in reading order: supplier, buyer.
  const gstins = unique([...gstinLabelled, ...(text.match(GSTIN_SEARCH_RE) ?? [])]);
  if (gstins[0]) fields.supplierGstin = gstins[0];
  if (gstins[1]) fields.buyerGstin = gstins[1];

  return { fields, taxes, lineItems, text };
}

// --- pan: AnalyzeDocument with Queries ---------------------------------------
export function queryAnswers(blocks) {
  const byId = new Map((blocks ?? []).map((b) => [b.Id, b]));
  const answers = {};
  for (const b of blocks ?? []) {
    if (b.BlockType !== "QUERY") continue;
    const ids = b.Relationships?.find((r) => r.Type === "ANSWER")?.Ids ?? [];
    const results = ids.map((id) => byId.get(id)).filter(Boolean).sort((a, c) => (c.Confidence ?? 0) - (a.Confidence ?? 0));
    if (results[0]?.Text) {
      answers[b.Query?.Alias] = results[0].Text.trim();
      const top = results[0].Geometry?.BoundingBox?.Top;
      if (Number.isFinite(top)) (answers._top ??= {})[b.Query?.Alias] = top;
    }
  }
  return answers;
}

export function normalizePan(res) {
  const a = queryAnswers(res.Blocks);
  const text = linesOf(res.Blocks);
  let panNumber = a.PAN_NUMBER?.toUpperCase().replace(/\s/g, "");
  if (!panNumber || !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(panNumber)) {
    panNumber = text.match(PAN_SEARCH_RE)?.[0] ?? panNumber; // fall back to the text
  }
  const fields = {};
  if (panNumber) fields.panNumber = panNumber;
  let [name, father] = [a.NAME, a.FATHER_NAME];
  // Cards without labels: Queries can swap the two. On a PAN card the holder's
  // name is always printed above the father's name, so trust reading order:
  // answer position on the page, else the first LINE that contains it.
  if (name && father && name !== father) {
    const key = (v) => String(v).toUpperCase().replace(/[^A-Z]/g, "");
    const lines = text.split("\n").map(key);
    const lineOf = (v) => lines.findIndex((l) => l.includes(key(v)));
    const t = a._top ?? {};
    const swap = Number.isFinite(t.NAME) && Number.isFinite(t.FATHER_NAME)
      ? t.FATHER_NAME < t.NAME
      : lineOf(father) >= 0 && lineOf(name) >= 0 && lineOf(father) < lineOf(name);
    if (swap) [name, father] = [father, name];
  }
  if (name) fields.name = name;
  if (father) fields.fatherName = father;
  if (a.DOB) fields.dob = a.DOB;
  return { fields, taxes: [], lineItems: [], text };
}

// --- id: AnalyzeID ------------------------------------------------------------
export function normalizeId(res) {
  const doc = res.IdentityDocuments?.[0] ?? {};
  const fields = {};
  for (const f of doc.IdentityDocumentFields ?? []) {
    const value = f.ValueDetection?.Text?.trim();
    if (!value) continue;
    // FIRST_NAME -> firstName
    const key = String(f.Type?.Text ?? "").toLowerCase().replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    if (key) fields[key] = value;
  }
  return { fields, taxes: [], lineItems: [], text: linesOf(doc.Blocks) };
}

// --- other: AnalyzeDocument FORMS --------------------------------------------
export function normalizeForms(res) {
  const blocks = res.Blocks ?? [];
  const byId = new Map(blocks.map((b) => [b.Id, b]));
  const words = (b) => (b?.Relationships ?? [])
    .filter((r) => r.Type === "CHILD")
    .flatMap((r) => r.Ids)
    .map((id) => byId.get(id))
    .filter((w) => w?.BlockType === "WORD" || w?.BlockType === "SELECTION_ELEMENT")
    .map((w) => (w.BlockType === "WORD" ? w.Text : w.SelectionStatus === "SELECTED" ? "[x]" : "[ ]"))
    .join(" ");
  const fields = {};
  for (const b of blocks) {
    if (b.BlockType !== "KEY_VALUE_SET" || !b.EntityTypes?.includes("KEY")) continue;
    const key = words(b).replace(/[:\s]+$/, "");
    const valueIds = b.Relationships?.find((r) => r.Type === "VALUE")?.Ids ?? [];
    const value = valueIds.map((id) => words(byId.get(id))).join(" ").trim();
    if (key && value) fields[key] = value;
  }
  return { fields, taxes: [], lineItems: [], text: linesOf(blocks) };
}

async function analyze(docType, bucket, key) {
  const Document = { S3Object: { Bucket: bucket, Name: key } };
  switch (docType) {
    case "invoice": {
      const raw = await textract.send(new AnalyzeExpenseCommand({ Document }));
      return { raw, api: "AnalyzeExpense", ...normalizeExpense(raw) };
    }
    case "pan": {
      const raw = await textract.send(new AnalyzeDocumentCommand({
        Document, FeatureTypes: ["QUERIES"], QueriesConfig: { Queries: PAN_QUERIES },
      }));
      return { raw, api: "AnalyzeDocument:QUERIES", ...normalizePan(raw) };
    }
    case "id": {
      const raw = await textract.send(new AnalyzeIDCommand({ DocumentPages: [Document] }));
      return { raw, api: "AnalyzeID", ...normalizeId(raw) };
    }
    default: {
      const raw = await textract.send(new AnalyzeDocumentCommand({ Document, FeatureTypes: ["FORMS"] }));
      return { raw, api: "AnalyzeDocument:FORMS", ...normalizeForms(raw) };
    }
  }
}

// Input: { docId, bucket, key, docType, fileName } from the start Lambda.
export const handler = async (input) => {
  const { docId, bucket, key, docType } = input;
  const { raw, api, fields, taxes, lineItems, text } = await analyze(docType, bucket, key);

  await putJson(bucket, resultKey(docId, "textract.json"), raw);
  const extractedKey = await putJson(bucket, resultKey(docId, "extracted.json"), {
    docId, docType, api, fields, taxes, lineItems, text,
  });

  const summary = {
    api,
    fieldCount: Object.keys(fields).length,
    lineItemCount: lineItems.length,
    taxLineCount: taxes.length,
    textChars: text.length,
  };
  log("extracted", { docId, docType, ...summary });
  return { ...input, extractedKey, extract: summary };
};

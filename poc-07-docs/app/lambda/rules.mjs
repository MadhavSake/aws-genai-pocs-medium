// Pure business rules for POC 07: Indian tax IDs, amounts, invoice checks and
// masking. No AWS calls here, so every rule is unit-tested directly.

const BASE36 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

// PAN: AAAAA9999A. The 4th character is the holder type.
export const PAN_HOLDER_TYPES = {
  P: "individual", C: "company", H: "HUF", F: "firm", A: "AOP",
  T: "trust", B: "BOI", L: "local authority", J: "artificial juridical person", G: "government",
};
const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
// Used to find candidates inside free text (no anchors).
export const PAN_SEARCH_RE = /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g;
export const GSTIN_SEARCH_RE = /\b[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/g;

const normalizeId = (s) => String(s ?? "").toUpperCase().replace(/[\s-]/g, "");

export function checkPan(value) {
  const pan = normalizeId(value);
  if (!pan) return { status: "not_found" };
  if (!PAN_RE.test(pan)) return { status: "fail", detail: "PAN is not in AAAAA9999A format" };
  const holder = PAN_HOLDER_TYPES[pan[3]];
  if (!holder) return { status: "fail", detail: `unknown PAN holder type '${pan[3]}'` };
  return { status: "pass", detail: `holder type: ${holder}` };
}

// GSTIN check character: base-36 weighted sum over the first 14 characters
// (weights 1,2,1,2,...; each product split into quotient + remainder by 36).
export function gstinCheckChar(first14) {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const v = BASE36.indexOf(first14[i]);
    if (v < 0) return null;
    const p = v * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return BASE36[(36 - (sum % 36)) % 36];
}

const VALID_STATE_CODE = (code) => {
  const n = Number(code);
  return (n >= 1 && n <= 38) || n === 97 || n === 99;
};

export function checkGstin(value) {
  const g = normalizeId(value);
  if (!g) return { status: "not_found" };
  if (!GSTIN_RE.test(g)) return { status: "fail", detail: "GSTIN is not in the 15-character format" };
  if (!VALID_STATE_CODE(g.slice(0, 2))) return { status: "fail", detail: `invalid state code ${g.slice(0, 2)}` };
  if (gstinCheckChar(g.slice(0, 14)) !== g[14]) return { status: "fail", detail: "check character does not match" };
  const pan = checkPan(g.slice(2, 12));
  if (pan.status !== "pass") return { status: "fail", detail: "embedded PAN is invalid" };
  return { status: "pass", detail: `state code ${g.slice(0, 2)}` };
}

// "₹1,18,000.50", "Rs. 1180", "INR 1,180.00", "(500.00)" -> number, else null.
// OCR quirks: a trailing dot ("50.") is dropped; a comma followed by 1-2
// digits at the end ("18,0", "9,50") is a decimal comma, not grouping.
export function parseAmount(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  let s = String(value).trim();
  const negative = /^\(.*\)$/.test(s) || /^-/.test(s);
  s = s.replace(/(INR|Rs\.?|₹)/gi, "").replace(/[\s()]/g, "").replace(/^-/, "").replace(/\.$/, "");
  if (!s.includes(".") && /,\d{1,2}$/.test(s)) {
    const i = s.lastIndexOf(",");
    s = s.slice(0, i).replace(/,/g, "") + "." + s.slice(i + 1);
  }
  s = s.replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return negative ? -n : n;
}

const round2 = (n) => Math.round(n * 100) / 100;
const TOLERANCE = 1; // ₹1 rounding

function taxKind(label) {
  const l = String(label ?? "").toUpperCase();
  if (/\bIGST\b/.test(l)) return "IGST";
  if (/\bCGST\b/.test(l)) return "CGST";
  if (/\b(SGST|UTGST)\b/.test(l)) return "SGST";
  return "OTHER";
}

// invoice: { supplierGstin, buyerGstin, subtotal, total, taxes:[{label, amount}], lineItems:[{description, amount}] }
// Returns [{ id, status, detail }]. Details never contain the ID values.
export function validateInvoice(inv) {
  const checks = [];
  const add = (id, r) => checks.push({ id, status: r.status, ...(r.detail ? { detail: r.detail } : {}) });

  add("supplier_gstin", checkGstin(inv.supplierGstin));
  if (inv.buyerGstin) add("buyer_gstin", checkGstin(inv.buyerGstin));

  const total = parseAmount(inv.total);
  const subtotal = parseAmount(inv.subtotal);
  const lineAmounts = (inv.lineItems ?? []).map((li) => parseAmount(li.amount)).filter((n) => n !== null);
  const taxes = (inv.taxes ?? [])
    .map((t) => ({ kind: taxKind(t.label), amount: parseAmount(t.amount) }))
    .filter((t) => t.amount !== null);
  const lineSum = round2(lineAmounts.reduce((a, b) => a + b, 0));
  const taxSum = round2(taxes.reduce((a, t) => a + t.amount, 0));

  if (subtotal !== null && lineAmounts.length) {
    const ok = Math.abs(lineSum - subtotal) <= TOLERANCE;
    add("line_items_match_subtotal", { status: ok ? "pass" : "fail", detail: `line items ${lineSum} vs subtotal ${subtotal}` });
  }

  const base = subtotal ?? (lineAmounts.length ? lineSum : null);
  if (total === null || base === null) {
    add("total_matches", { status: "not_found", detail: "total or subtotal/line items missing" });
  } else {
    const expected = round2(base + taxSum);
    const ok = Math.abs(expected - total) <= TOLERANCE;
    add("total_matches", { status: ok ? "pass" : "fail", detail: `subtotal ${base} + tax ${taxSum} = ${expected}, invoice total ${total}` });
  }

  add("tax_split", checkTaxSplit(inv.supplierGstin, inv.buyerGstin, taxes));
  return checks;
}

function checkTaxSplit(supplierGstin, buyerGstin, taxes) {
  const sum = (k) => round2(taxes.filter((t) => t.kind === k).reduce((a, t) => a + t.amount, 0));
  const cgst = sum("CGST"), sgst = sum("SGST"), igst = sum("IGST");
  if (!cgst && !sgst && !igst) return { status: "not_found", detail: "no CGST/SGST/IGST lines" };

  const s = normalizeId(supplierGstin).slice(0, 2);
  const b = normalizeId(buyerGstin).slice(0, 2);
  if (s.length === 2 && b.length === 2) {
    if (s === b) {
      if (igst) return { status: "fail", detail: "intra-state supply should not charge IGST" };
      if (Math.abs(cgst - sgst) > TOLERANCE) return { status: "fail", detail: `CGST ${cgst} != SGST ${sgst}` };
      return { status: "pass", detail: "intra-state: CGST = SGST" };
    }
    if (cgst || sgst) return { status: "fail", detail: "inter-state supply should charge IGST, not CGST/SGST" };
    return { status: "pass", detail: "inter-state: IGST" };
  }
  // Buyer state unknown: only check internal consistency.
  if (igst && (cgst || sgst)) return { status: "fail", detail: "IGST and CGST/SGST on the same invoice" };
  if ((cgst || sgst) && Math.abs(cgst - sgst) > TOLERANCE) return { status: "fail", detail: `CGST ${cgst} != SGST ${sgst}` };
  return { status: "pass", detail: "consistent (buyer state unknown)" };
}

// pan card: { panNumber, name, dob }
export function validatePanCard(card) {
  const checks = [{ id: "pan_format", ...checkPan(card.panNumber) }];
  checks.push({ id: "name_present", status: card.name ? "pass" : "not_found" });
  if (!card.dob) {
    checks.push({ id: "dob_valid", status: "not_found" });
  } else {
    const m = String(card.dob).match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
    const d = m && new Date(`${m[3]}-${m[2]}-${m[1]}T00:00:00Z`);
    const ok = d && !Number.isNaN(d.getTime()) && d.getUTCDate() === Number(m[1]) && d < new Date();
    checks.push({ id: "dob_valid", status: ok ? "pass" : "fail", ...(ok ? {} : { detail: "expected a past DD/MM/YYYY date" }) });
  }
  return checks;
}

// Overall status: any fail -> needs_review. Nothing verified (no check passed)
// -> needs_review too ("could not verify"), never processed.
export const overallStatus = (checks) =>
  checks.some((c) => c.status === "fail") || !checks.some((c) => c.status === "pass") ? "needs_review" : "processed";

// "ABCDE1234F" -> "AB******4F". Short values are fully masked.
export function maskValue(value) {
  const s = String(value ?? "");
  if (s.length <= 4) return "*".repeat(s.length);
  return s.slice(0, 2) + s.slice(2, -2).replace(/[^\s]/g, "*") + s.slice(-2);
}

// Replace Comprehend PII spans in text with [TYPE]. Overlapping spans are merged.
export function maskText(text, entities) {
  const spans = [...(entities ?? [])]
    .filter((e) => Number.isInteger(e.BeginOffset) && Number.isInteger(e.EndOffset) && e.EndOffset > e.BeginOffset)
    .sort((a, b) => a.BeginOffset - b.BeginOffset);
  let out = "", pos = 0;
  for (const e of spans) {
    if (e.EndOffset <= pos) continue;
    const start = Math.max(e.BeginOffset, pos);
    out += text.slice(pos, start) + `[${e.Type}]`;
    pos = e.EndOffset;
  }
  return out + text.slice(pos);
}

// Step 3 of the pipeline: business rules on the extracted (unmasked) values.
// Returns check results only: ids, pass/fail/not_found and value-free details.
import { getJson, log } from "./common.mjs";
import { validateInvoice, validatePanCard, overallStatus } from "./rules.mjs";

export function runChecks(doc) {
  const f = doc.fields ?? {};
  switch (doc.docType) {
    case "invoice":
      return validateInvoice({
        supplierGstin: f.supplierGstin,
        buyerGstin: f.buyerGstin,
        subtotal: f.subtotal,
        total: f.total,
        taxes: doc.taxes,
        lineItems: doc.lineItems,
      });
    case "pan":
      return validatePanCard(f);
    default:
      return [{
        id: "fields_found",
        status: Object.keys(f).length ? "pass" : "not_found",
        detail: `${Object.keys(f).length} fields`,
      }];
  }
}

export const handler = async (input) => {
  const doc = await getJson(input.bucket, input.extractedKey);
  const checks = runChecks(doc);
  const status = overallStatus(checks);
  log("validated", { docId: input.docId, status, failed: checks.filter((c) => c.status === "fail").map((c) => c.id) });
  return { ...input, checks, status };
};

// S3 ObjectCreated notification -> one Step Functions execution per document.
//
// Key layout: incoming/<invoice|pan|id|other>/<file>. The execution name is a
// hash of key + ETag, so S3's at-least-once delivery cannot start the same
// document twice (Standard workflows reject duplicate names for 90 days).
import { createHash } from "node:crypto";
import { SFNClient, StartExecutionCommand } from "@aws-sdk/client-sfn";
import { DOC_TYPES, log } from "./common.mjs";

const sfn = new SFNClient({});
const MAX_BYTES = 10 * 1024 * 1024; // Textract sync limit for S3 objects

export function parseRecord(record) {
  const bucket = record?.s3?.bucket?.name;
  const rawKey = record?.s3?.object?.key;
  if (!bucket || !rawKey) return { skip: "not an S3 record" };
  // Notification keys are URL-encoded with '+' for spaces.
  const key = decodeURIComponent(rawKey.replace(/\+/g, " "));
  const parts = key.split("/");
  if (parts[0] !== "incoming" || parts.length < 3 || !parts[parts.length - 1]) return { skip: "outside incoming/<type>/" };
  const docType = DOC_TYPES.includes(parts[1]) ? parts[1] : "other";
  const size = record.s3.object.size ?? 0;
  if (size > MAX_BYTES) return { skip: "larger than 10 MB" };
  const etag = record.s3.object.eTag ?? record.s3.object.etag ?? "";
  const docId = createHash("sha256").update(`${key}|${etag}`).digest("hex").slice(0, 32);
  return { docId, bucket, key, docType, fileName: parts[parts.length - 1] };
}

export const handler = async (event) => {
  const started = [];
  for (const record of event.Records ?? []) {
    const doc = parseRecord(record);
    if (doc.skip) {
      log("skipped", { reason: doc.skip });
      continue;
    }
    try {
      await sfn.send(new StartExecutionCommand({
        stateMachineArn: process.env.STATE_MACHINE_ARN,
        name: doc.docId,
        input: JSON.stringify(doc),
      }));
      started.push(doc.docId);
      log("started", { docId: doc.docId, docType: doc.docType });
    } catch (err) {
      if (err.name === "ExecutionAlreadyExists") {
        log("duplicate event", { docId: doc.docId });
        continue;
      }
      throw err; // S3 retries the async invocation
    }
  }
  return { started };
};

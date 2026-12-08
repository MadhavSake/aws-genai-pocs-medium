// UI + API on a Lambda function URL.
//
//   GET  /                          the UI (index.html)
//   GET  /api/health                no key needed
//   GET  /api/employees             demo "act as" list
//   GET  /api/balance?employee=E..  balance panel
//   POST /api/upload                { employeeId, language, mimeType, contentBase64 } -> { id }
//                                   recording -> incoming/<employee>/<id>.<ext> (pipeline starts on S3 event)
//   GET  /api/requests/{id}         status, transcript, reply text, reply audio (base64 MP3) when done
//   POST /api/requests/{id}/confirm { decision: "confirm" | "cancel" } -> applies the pending leave
//   POST /api/ask                   { employeeId, language, text } typed question, same brain, no Transcribe
//   POST /api/sample                { language, text } -> MP3 of the text (to test without a microphone)
//
// Every /api route except health needs the x-poc-key header. This is a shared
// key for a demo, not user authentication: anyone with the key can act as any
// demo employee (see README, "Security").
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { TranscribeClient, GetTranscriptionJobCommand } from "@aws-sdk/client-transcribe";
import {
  EMPLOYEE_ID_RE, ID_RE, LANG_CHOICES, createRequest, getRequest, jobName, log, newId, shortLang, speak, updateRequest,
} from "./common.mjs";
import { answer, replies } from "./brain.mjs";
import { applyLeave, leaveSummary, listEmployees } from "./hr.mjs";

const s3 = new S3Client({});
const transcribe = new TranscribeClient({});

let html;
const page = () => (html ??= readFileSync(new URL("./index.html", import.meta.url), "utf8"));

export const MAX_AUDIO_BYTES = 4 * 1024 * 1024; // function URL payload limit is 6 MB incl. base64
export const MAX_TEXT = 300;
export const FORMATS = { "audio/webm": "webm", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "mp4", "audio/x-m4a": "m4a", "audio/wav": "wav", "audio/x-wav": "wav", "audio/flac": "flac" };
const STUCK_MS = 25_000;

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

export function formatFor(mimeType) {
  return FORMATS[String(mimeType ?? "").split(";")[0].trim().toLowerCase()] ?? null;
}

const demoEmployee = (id) => EMPLOYEE_ID_RE.test(id ?? "") && (process.env.DEMO_EMPLOYEES ?? "").split(",").includes(id);

async function upload(body) {
  const { employeeId, language = "auto", mimeType, contentBase64 } = body ?? {};
  if (!demoEmployee(employeeId)) return json(400, { error: "unknown employeeId" });
  if (!LANG_CHOICES.includes(language)) return json(400, { error: `language must be one of ${LANG_CHOICES.join(", ")}` });
  const format = formatFor(mimeType);
  if (!format) return json(400, { error: "audio must be webm, ogg, mp3, mp4/m4a, wav or flac" });
  const bytes = Buffer.from(String(contentBase64 ?? ""), "base64");
  if (bytes.length < 1000) return json(400, { error: "recording is empty or too short" });
  if (bytes.length > MAX_AUDIO_BYTES) return json(413, { error: "recording is larger than 4 MB" });

  const id = newId();
  const Key = `incoming/${employeeId}/${id}.${format}`;
  // Record first, so the S3-triggered function always finds it.
  await createRequest(id, { status: "uploaded", employee_id: employeeId, lang_choice: language, channel: "voice", audio_in_key: Key });
  await s3.send(new PutObjectCommand({ Bucket: process.env.BUCKET, Key, Body: bytes, ContentType: String(mimeType).split(";")[0] }));
  log("uploaded", { id, format, bytes: bytes.length, language });
  return json(202, { id, status: "uploaded" });
}

async function status(id) {
  let req = await getRequest(id);
  if (!req) return json(404, { error: "not found" });

  // A failed Transcribe job writes no transcript, so nothing would trigger
  // respond.mjs. Notice it here when the UI polls.
  if (req.status === "transcribing" && Date.now() - Date.parse(req.transcribe_started_at ?? req.updated_at) > STUCK_MS) {
    try {
      const job = await transcribe.send(new GetTranscriptionJobCommand({ TranscriptionJobName: jobName(id) }));
      if (job.TranscriptionJob?.TranscriptionJobStatus === "FAILED") {
        await updateRequest(id, { status: "failed", error: `Transcribe: ${job.TranscriptionJob.FailureReason ?? "failed"}` });
        req = await getRequest(id);
      }
    } catch (err) {
      log("job_check_failed", { id, name: err.name });
    }
  }

  const out = { ...req };
  delete out.audio_in_key;
  if (req.status === "done" && req.audio_key) {
    const obj = await s3.send(new GetObjectCommand({ Bucket: process.env.BUCKET, Key: req.audio_key }));
    out.audio_base64 = Buffer.from(await obj.Body.transformToByteArray()).toString("base64");
  }
  return json(200, out);
}

async function saveReply(id, text, language) {
  const { audio, voice } = await speak(text, language);
  const Key = `results/${id}-${Date.now()}.mp3`;
  await s3.send(new PutObjectCommand({ Bucket: process.env.BUCKET, Key, Body: audio, ContentType: "audio/mpeg" }));
  return { audio_base64: audio.toString("base64"), voice };
}

async function confirm(id, body) {
  const decision = body?.decision;
  if (!["confirm", "cancel"].includes(decision)) return json(400, { error: "decision must be confirm or cancel" });
  const req = await getRequest(id);
  if (!req) return json(404, { error: "not found" });
  if (!req.pending) return json(409, { error: "nothing is waiting for confirmation" });

  // Take the pending request exactly once (a double click cannot apply twice).
  try {
    await updateRequest(id, { confirmed: decision }, { remove: ["pending"], condition: "attribute_exists(#pending)" });
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return json(409, { error: "already handled" });
    throw err;
  }

  const lang = shortLang(req.language);
  let result = null;
  let text;
  if (decision === "confirm") {
    const p = req.pending;
    // applyLeave re-checks every rule before it writes.
    result = await applyLeave(req.employee_id, { leaveType: p.leave_type, startDate: p.start_date, endDate: p.end_date, reason: p.reason });
    text = replies.applied(result, lang);
  } else {
    text = replies.cancelled(lang);
  }
  const reply = await saveReply(id, text, req.language);
  await updateRequest(id, { confirm_reply_text: text, applied: result ? { submitted: result.submitted, request_id: result.request_id, status: result.status } : undefined });
  log("confirmed", { id, decision, submitted: result?.submitted ?? false });
  return json(200, { decision, result, reply_text: text, ...reply });
}

async function ask(body) {
  const { employeeId, language, text } = body ?? {};
  if (!demoEmployee(employeeId)) return json(400, { error: "unknown employeeId" });
  if (!["hi-IN", "en-IN"].includes(language)) return json(400, { error: "language must be hi-IN or en-IN" });
  const t = String(text ?? "").trim();
  if (!t || t.length > MAX_TEXT) return json(400, { error: `text must be 1-${MAX_TEXT} characters` });

  const id = newId();
  await createRequest(id, { status: "thinking", employee_id: employeeId, lang_choice: language, language, channel: "text", transcript: t });
  const t0 = Date.now();
  const out = await answer(employeeId, t, language);
  const t1 = Date.now();
  const reply = await saveReply(id, out.reply_text, language);
  const record = {
    status: "done", intent: out.intent, understood_by: out.source, slots: out.slots, pending: out.pending, reply_text: out.reply_text,
    voice: reply.voice, timings: { understand_ms: t1 - t0, speak_ms: Date.now() - t1 },
  };
  await updateRequest(id, record);
  return json(200, { id, transcript: t, language, ...record, audio_base64: reply.audio_base64 });
}

async function sample(body) {
  const { language, text } = body ?? {};
  if (!["hi-IN", "en-IN"].includes(language)) return json(400, { error: "language must be hi-IN or en-IN" });
  const t = String(text ?? "").trim();
  if (!t || t.length > MAX_TEXT) return json(400, { error: `text must be 1-${MAX_TEXT} characters` });
  const { audio, voice } = await speak(t, language);
  return json(200, { mimeType: "audio/mpeg", voice, contentBase64: audio.toString("base64") });
}

function readBody(event) {
  let raw = event.body ?? "";
  if (event.isBase64Encoded) raw = Buffer.from(raw, "base64").toString("utf8");
  try { return JSON.parse(raw); } catch { return undefined; }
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

    if (method === "GET" && path === "/api/employees") return json(200, { employees: await listEmployees() });
    if (method === "GET" && path === "/api/balance") {
      const id = event.queryStringParameters?.employee;
      if (!demoEmployee(id)) return json(400, { error: "unknown employee" });
      return json(200, await leaveSummary(id));
    }

    const m = path.match(/^\/api\/requests\/([^/]+)(\/confirm)?$/);
    if (m) {
      if (!ID_RE.test(m[1])) return json(400, { error: "bad request id" });
      if (method === "GET" && !m[2]) return await status(m[1]);
      if (method === "POST" && m[2]) {
        const body = readBody(event);
        return body === undefined ? json(400, { error: "invalid JSON" }) : await confirm(m[1], body);
      }
      return json(404, { error: "not found" });
    }

    if (method === "POST" && ["/api/upload", "/api/ask", "/api/sample"].includes(path)) {
      const body = readBody(event);
      if (body === undefined) return json(400, { error: "invalid JSON" });
      if (path === "/api/upload") return await upload(body);
      if (path === "/api/ask") return await ask(body);
      return await sample(body);
    }
    return json(404, { error: "not found" });
  } catch (err) {
    console.error(JSON.stringify({ msg: "error", name: err.name, message: err.message }));
    return json(500, { error: "internal error" });
  }
};

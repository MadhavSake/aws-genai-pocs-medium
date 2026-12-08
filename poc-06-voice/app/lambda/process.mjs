// S3 incoming/<employee>/<id>.<ext> -> start an Amazon Transcribe batch job.
// The transcript lands in transcripts/<id>.json, which triggers respond.mjs.
import { TranscribeClient, StartTranscriptionJobCommand } from "@aws-sdk/client-transcribe";
import { EMPLOYEE_ID_RE, ID_RE, getRequest, jobName, log, updateRequest } from "./common.mjs";

const transcribe = new TranscribeClient({});
export const FORMATS = ["webm", "ogg", "mp3", "mp4", "m4a", "wav", "flac"];

export function parseKey(rawKey) {
  const key = decodeURIComponent(String(rawKey).replace(/\+/g, " "));
  const m = key.match(/^incoming\/(E\d{4})\/([a-f0-9]{32})\.([a-z0-9]+)$/);
  if (!m || !EMPLOYEE_ID_RE.test(m[1]) || !ID_RE.test(m[2]) || !FORMATS.includes(m[3])) return null;
  return { key, employeeId: m[1], id: m[2], format: m[3] };
}

export function jobInput({ key, id, format }, langChoice, bucket = process.env.BUCKET) {
  const input = {
    TranscriptionJobName: jobName(id),
    Media: { MediaFileUri: `s3://${bucket}/${key}` },
    MediaFormat: format === "m4a" ? "m4a" : format,
    OutputBucketName: bucket,
    OutputKey: `transcripts/${id}.json`,
  };
  if (langChoice === "hi-IN" || langChoice === "en-IN") input.LanguageCode = langChoice;
  else Object.assign(input, { IdentifyLanguage: true, LanguageOptions: ["hi-IN", "en-IN"] });
  return input;
}

export const handler = async (event) => {
  for (const rec of event.Records ?? []) {
    const parsed = parseKey(rec.s3?.object?.key);
    if (!parsed) { log("skip_key"); continue; }
    const req = await getRequest(parsed.id);
    if (!req || req.employee_id !== parsed.employeeId) { log("no_request", { id: parsed.id }); continue; }
    try {
      await transcribe.send(new StartTranscriptionJobCommand(jobInput(parsed, req.lang_choice)));
      await updateRequest(parsed.id, { status: "transcribing", transcribe_started_at: new Date().toISOString() });
      log("transcribe_started", { id: parsed.id, format: parsed.format, lang: req.lang_choice });
    } catch (err) {
      log("transcribe_start_failed", { id: parsed.id, name: err.name });
      await updateRequest(parsed.id, { status: "failed", error: `Transcribe: ${err.name}: ${String(err.message).slice(0, 200)}` });
    }
  }
};

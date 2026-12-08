// S3 transcripts/<id>.json -> understand (Nova + rules) -> reply (Polly) -> results/<id>.mp3
// Then delete the recording, the transcript file and the Transcribe job, so
// only the record (TTL) and the reply audio (lifecycle) remain.
import { S3Client, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { TranscribeClient, GetTranscriptionJobCommand, DeleteTranscriptionJobCommand } from "@aws-sdk/client-transcribe";
import { ID_RE, getRequest, jobName, log, speak, updateRequest } from "./common.mjs";
import { answer } from "./brain.mjs";

const s3 = new S3Client({});
const transcribe = new TranscribeClient({});

export function transcriptText(json) {
  return (json?.results?.transcripts ?? []).map((t) => t.transcript ?? "").join(" ").trim();
}

export const handler = async (event) => {
  const Bucket = process.env.BUCKET;
  for (const rec of event.Records ?? []) {
    const key = decodeURIComponent(String(rec.s3?.object?.key ?? ""));
    const id = key.match(/^transcripts\/([a-f0-9]{32})\.json$/)?.[1];
    if (!id || !ID_RE.test(id)) { log("skip_key"); continue; }
    const req = await getRequest(id);
    if (!req) { log("no_request", { id }); continue; }

    try {
      const [obj, job] = await Promise.all([
        s3.send(new GetObjectCommand({ Bucket, Key: key })),
        transcribe.send(new GetTranscriptionJobCommand({ TranscriptionJobName: jobName(id) })),
      ]);
      const transcript = transcriptText(JSON.parse(await obj.Body.transformToString()));
      const tj = job.TranscriptionJob ?? {};
      const language = tj.LanguageCode ?? (req.lang_choice === "auto" ? "en-IN" : req.lang_choice);
      const transcribeMs = tj.CompletionTime && tj.CreationTime ? new Date(tj.CompletionTime) - new Date(tj.CreationTime) : undefined;
      await updateRequest(id, { status: "thinking", transcript, language, language_score: tj.IdentifiedLanguageScore });

      const t0 = Date.now();
      const out = await answer(req.employee_id, transcript, language);
      const t1 = Date.now();
      const { audio, voice } = await speak(out.reply_text, language);
      const t2 = Date.now();
      const audioKey = `results/${id}.mp3`;
      await s3.send(new PutObjectCommand({ Bucket, Key: audioKey, Body: audio, ContentType: "audio/mpeg" }));

      await updateRequest(id, {
        status: "done",
        intent: out.intent,
        understood_by: out.source,
        slots: out.slots,
        check: out.check ? { allowed: out.check.allowed, working_days: out.check.working_days, balance_after: out.check.balance_after, violations: out.check.violations, notes: out.check.notes } : undefined,
        pending: out.pending,
        reply_text: out.reply_text,
        audio_key: audioKey,
        voice,
        timings: { transcribe_ms: transcribeMs, understand_ms: t1 - t0, speak_ms: t2 - t1 },
        tokens: out.usage ? { input: out.usage.inputTokens, output: out.usage.outputTokens } : undefined,
      });
      log("answered", { id, intent: out.intent, source: out.source, language, ms: t2 - t0 });
    } catch (err) {
      log("respond_failed", { id, name: err.name });
      await updateRequest(id, { status: "failed", error: `${err.name}: ${String(err.message).slice(0, 200)}` });
    } finally {
      // Privacy: the recording and the raw transcript are not kept.
      const cleanup = [
        s3.send(new DeleteObjectCommand({ Bucket, Key: key })),
        // Empty marker Transcribe writes to check it can write the output.
        s3.send(new DeleteObjectCommand({ Bucket, Key: "transcripts/.write_access_check_file.temp" })),
        transcribe.send(new DeleteTranscriptionJobCommand({ TranscriptionJobName: jobName(id) })),
      ];
      if (req.audio_in_key) cleanup.push(s3.send(new DeleteObjectCommand({ Bucket, Key: req.audio_in_key })));
      for (const r of await Promise.allSettled(cleanup)) if (r.status === "rejected") log("cleanup_failed", { name: r.reason?.name });
    }
  }
};

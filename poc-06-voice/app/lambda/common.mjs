// Shared helpers: voice request records, Polly, small utilities.
//
// A voice request is one item in the HR table:
//   pk VOICE#<id>, sk STATUS
//   status: uploaded -> transcribing -> thinking -> done | failed
//   employee_id, lang_choice (auto | hi-IN | en-IN), language (detected),
//   transcript, intent, reply_text, pending (a passed leave check waiting for
//   the employee's confirmation), audio_key, timings, error, expires_at (TTL)
import { randomUUID } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { PollyClient, SynthesizeSpeechCommand } from "@aws-sdk/client-polly";

export const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const polly = new PollyClient({});

export const LANG_CHOICES = ["auto", "hi-IN", "en-IN"];
export const ID_RE = /^[a-f0-9]{32}$/;
export const EMPLOYEE_ID_RE = /^E\d{4}$/;

export const newId = () => randomUUID().replaceAll("-", "");
export const jobName = (id) => `${process.env.NAME_PREFIX}-${id}`;
export const shortLang = (code) => (String(code).startsWith("hi") ? "hi" : "en");

// Structured log line; never log transcripts or reply text (they hold personal data).
export const log = (msg, extra = {}) => console.log(JSON.stringify({ msg, ...extra }));

const voiceKey = (id) => ({ pk: `VOICE#${id}`, sk: "STATUS" });
const ttl = () => Math.floor(Date.now() / 1000) + Number(process.env.RECORD_TTL_DAYS || 1) * 86400;

export async function createRequest(id, fields) {
  const now = new Date().toISOString();
  await ddb.send(new PutCommand({
    TableName: process.env.HR_TABLE,
    Item: { ...voiceKey(id), id, created_at: now, updated_at: now, expires_at: ttl(), ...fields },
    ConditionExpression: "attribute_not_exists(pk)",
  }));
}

export async function getRequest(id) {
  const res = await ddb.send(new GetCommand({ TableName: process.env.HR_TABLE, Key: voiceKey(id) }));
  if (!res.Item) return null;
  const { pk, sk, ...rest } = res.Item;
  return rest;
}

// SET the given fields (undefined values are skipped); REMOVE the names in `remove`.
// `condition` is an optional extra ConditionExpression using the same #names.
export async function updateRequest(id, fields, { remove = [], condition } = {}) {
  const set = { ...fields, updated_at: new Date().toISOString() };
  const names = {};
  const values = {};
  const parts = [];
  for (const [k, v] of Object.entries(set)) {
    if (v === undefined) continue;
    names[`#${k}`] = k;
    values[`:${k}`] = v;
    parts.push(`#${k} = :${k}`);
  }
  for (const k of remove) names[`#${k}`] = k;
  let expr = `SET ${parts.join(", ")}`;
  if (remove.length) expr += ` REMOVE ${remove.map((k) => `#${k}`).join(", ")}`;
  await ddb.send(new UpdateCommand({
    TableName: process.env.HR_TABLE,
    Key: voiceKey(id),
    UpdateExpression: expr,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
    ConditionExpression: condition ? `attribute_exists(pk) AND (${condition})` : "attribute_exists(pk)",
  }));
}

// Text -> MP3 with a bilingual Indian voice (Kajal neural). If the neural
// voice is not available, fall back to Aditi (standard engine).
export async function speak(text, language) {
  const LanguageCode = shortLang(language) === "hi" ? "hi-IN" : "en-IN";
  const attempts = [
    { VoiceId: process.env.POLLY_VOICE || "Kajal", Engine: "neural" },
    { VoiceId: "Aditi", Engine: "standard" },
  ];
  let lastErr;
  for (const a of attempts) {
    try {
      const res = await polly.send(new SynthesizeSpeechCommand({
        Text: text.slice(0, 2500), OutputFormat: "mp3", SampleRate: "24000", LanguageCode, ...a,
      }));
      const audio = Buffer.from(await res.AudioStream.transformToByteArray());
      return { audio, voice: `${a.VoiceId} (${a.Engine})` };
    } catch (err) {
      lastErr = err;
      log("polly_fallback", { voice: a.VoiceId, name: err.name });
    }
  }
  throw lastErr;
}

// POC 06 – understanding and replies.
//
//   transcript ──► Nova (Bedrock Converse) ──► { intent, leave_type, start_date, end_date }
//                  + keyword rules (fallback when the model fails or says "other")
//              ──► hr.mjs (balance / check leave: code decides, not the model)
//              ──► reply text from templates, in the speaker's language (hi / en)
//
// The model only extracts what the employee asked for. Facts in the reply
// (balances, dates, rule violations) come from code, so the voice never
// invents a number. Applying leave needs a confirmation (see api.mjs).
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { addDays, checkLeave, leaveSummary, parseDate, todayIst, weekday } from "./hr.mjs";
import { log, shortLang } from "./common.mjs";

const bedrock = new BedrockRuntimeClient({});
const INTENTS = ["balance", "apply", "other"];

// ---------------------------------------------------------------------------
// Keyword rules (both scripts, plus common romanised Hindi)
// ---------------------------------------------------------------------------
const BALANCE_RE = /balance|left|remaining|how many|बैलेंस|बाकी|बाक़ी|बची|कितनी|कितने|शेष|bachi|baaki|kitni/i;
const APPLY_RE = /apply|book|take|need|want|request|chahiye|चाहिए|लेनी|लेना|लूँगा|लूंगा|लूँगी|आवेदन|अप्लाई|लगा दो|लगाओ|दे दो/i;
const SICK_RE = /sick|ill|fever|unwell|बीमार|बुखार|तबीयत|सिक/i;

export function ruleIntent(text) {
  const t = String(text ?? "");
  if (APPLY_RE.test(t) && !/how many|कितनी|कितने/i.test(t)) return "apply";
  if (BALANCE_RE.test(t)) return "balance";
  return "other";
}

// ---------------------------------------------------------------------------
// Nova: extract intent + slots as JSON
// ---------------------------------------------------------------------------
// Models are unreliable at date arithmetic ("next Monday" -> a Sunday), so the
// prompt carries a calendar to look dates up in.
const HI_DAYS = { Monday: "सोमवार", Tuesday: "मंगलवार", Wednesday: "बुधवार", Thursday: "गुरुवार", Friday: "शुक्रवार", Saturday: "शनिवार", Sunday: "रविवार" };
export function calendar(today, days = 21) {
  return Array.from({ length: days }, (_, i) => {
    const d = addDays(today, i);
    const w = weekday(d);
    return `${d} ${w} ${HI_DAYS[w]}${i === 0 ? " (today)" : i === 1 ? " (tomorrow, कल)" : ""}`;
  }).join("\n");
}

export function systemPrompt(today) {
  return `You read one transcribed voice request from an employee of a fictional company and extract what they want.
The transcript may be Hindi (Devanagari or romanised), English or a mix, and may contain speech-recognition errors.
Today is ${today} (${weekday(today)}). Dates are in India.

Return ONLY one JSON object, no other text:
{"intent": "balance" | "apply" | "other",
 "leave_type": "annual" | "sick" | null,
 "start_date": "YYYY-MM-DD" | null,
 "end_date": "YYYY-MM-DD" | null,
 "reason": string | null}

- balance: asks how much leave is left / leave balance.
- apply: wants to take, book or apply for leave.
- other: anything else (greetings, policy questions, unrelated).
- sick if they mention illness (बीमार, बुखार, sick); annual for planned or vacation leave; null if unclear.
- Convert relative dates (कल/tomorrow, परसों, अगले सोमवार/next Monday) by looking them up in this calendar;
  "next <weekday>" / "अगले <weekday>" is the first such weekday after today. A single day: start_date = end_date.
  Check that the weekday of every date you return matches the weekday that was said.

Calendar:
${calendar(today)}
- Never guess a date that was not said.`;
}

export function parseModelJson(text) {
  const cleaned = String(text ?? "")
    .replace(/<thinking>[\s\S]*?<\/thinking>/g, "")
    .replace(/<\/?response>/g, "");
  const m = cleaned.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const v = JSON.parse(m[0]);
    if (!INTENTS.includes(v.intent)) return null;
    const date = (d) => (parseDate(d) ? d : null);
    return {
      intent: v.intent,
      leave_type: ["annual", "sick"].includes(v.leave_type) ? v.leave_type : null,
      start_date: date(v.start_date),
      end_date: date(v.end_date),
      reason: typeof v.reason === "string" ? v.reason.slice(0, 200) : null,
    };
  } catch {
    return null;
  }
}

export async function understand(transcript, today = todayIst()) {
  const rule = ruleIntent(transcript);
  let model = null;
  let usage;
  try {
    const res = await bedrock.send(new ConverseCommand({
      modelId: process.env.MODEL_ID,
      system: [{ text: systemPrompt(today) }],
      messages: [{ role: "user", content: [{ text: `Transcript: """${String(transcript).slice(0, 1000)}"""` }] }],
      inferenceConfig: { maxTokens: 200, temperature: 0 },
    }));
    usage = res.usage;
    model = parseModelJson(res.output?.message?.content?.map((c) => c.text ?? "").join(""));
  } catch (err) {
    log("model_failed", { name: err.name });
  }

  let source = "model";
  let slots = model;
  if (!slots) {
    source = "rules";
    slots = { intent: rule, leave_type: null, start_date: null, end_date: null, reason: null };
  } else if (slots.intent === "other" && rule !== "other") {
    source = "model+rules";
    slots = { ...slots, intent: rule };
  }
  if (slots.intent === "apply") {
    if (!slots.leave_type) slots.leave_type = SICK_RE.test(transcript) ? "sick" : "annual";
    if (slots.start_date && !slots.end_date) slots.end_date = slots.start_date;
  }
  return { ...slots, source, rule_intent: rule, usage };
}

// ---------------------------------------------------------------------------
// Replies (pure; tested)
// ---------------------------------------------------------------------------
export function sayDate(d, lang) {
  return new Intl.DateTimeFormat(lang === "hi" ? "hi-IN" : "en-IN", {
    weekday: "long", day: "numeric", month: "long", timeZone: "UTC",
  }).format(parseDate(d));
}

const firstName = (name) => String(name ?? "").split(" ")[0];
const typeHi = (t) => (t === "sick" ? "बीमारी की" : "वार्षिक");
const days = (n, lang) => (lang === "hi" ? `${n} कार्य दिवस` : `${n} working day${n === 1 ? "" : "s"}`);

export function violationHi(v) {
  let m;
  if ((m = v.match(/^Not enough (\w+) leave: requested (\d+) working days, balance is (\d+)/))) {
    return `आपकी ${typeHi(m[1])} छुट्टी कम है: ${m[2]} दिन माँगे हैं, बाकी सिर्फ ${m[3]} हैं।`;
  }
  if ((m = v.match(/needs at least (\d+) calendar days of notice.*earliest allowed start date is (\d{4}-\d{2}-\d{2})/))) {
    return `पाँच से ज़्यादा दिन की वार्षिक छुट्टी के लिए ${m[1]} दिन पहले बताना ज़रूरी है। सबसे जल्दी ${sayDate(m[2], "hi")} से ले सकते हैं।`;
  }
  if (/cannot start in the past/.test(v)) return "वार्षिक छुट्टी बीते दिनों के लिए नहीं ली जा सकती।";
  if (/cannot be booked in advance/.test(v)) return "बीमारी की छुट्टी पहले से नहीं ली जाती; योजना वाली छुट्टी के लिए वार्षिक छुट्टी लें।";
  if ((m = v.match(/at most (\d+) days after it started/))) return `बीमारी की छुट्टी शुरू होने के ${m[1]} दिन के अंदर ही दर्ज हो सकती है।`;
  if (/no working days/.test(v)) return "इन तारीखों में कोई कार्य दिवस नहीं है।";
  if ((m = v.match(/Overlaps existing request (\S+)/))) return `ये तारीखें आपकी पहले की छुट्टी ${m[1]} से टकराती हैं।`;
  if (/end_date is before start_date/.test(v)) return "आखिरी तारीख शुरू की तारीख से पहले है।";
  if (/at most \d+ calendar days/.test(v)) return "एक आवेदन में ज़्यादा से ज़्यादा 30 दिन हो सकते हैं।";
  return "यह छुट्टी कंपनी के नियमों के अनुसार नहीं हो सकती।";
}

export const replies = {
  balance(s, lang) {
    const upcoming = s.requests?.length ?? 0;
    if (lang === "hi") {
      const up = upcoming ? ` आपके ${upcoming} छुट्टी आवेदन आने वाले हैं।` : "";
      return `${firstName(s.name)} जी, आपकी ${s.annual_balance} वार्षिक छुट्टियाँ और ${s.sick_balance} बीमारी की छुट्टियाँ बाकी हैं।${up}`;
    }
    const up = upcoming ? ` You have ${upcoming} upcoming leave request${upcoming === 1 ? "" : "s"}.` : "";
    return `${firstName(s.name)}, you have ${s.annual_balance} annual leave days and ${s.sick_balance} sick leave days left.${up}`;
  },
  checkPassed(c, lang) {
    const range = c.start_date === c.end_date
      ? sayDate(c.start_date, lang)
      : lang === "hi" ? `${sayDate(c.start_date, lang)} से ${sayDate(c.end_date, lang)} तक` : `${sayDate(c.start_date, lang)} to ${sayDate(c.end_date, lang)}`;
    if (lang === "hi") {
      return `${range}, ${days(c.working_days, lang)} की ${typeHi(c.leave_type)} छुट्टी नियमों के अनुसार ठीक है। इसके बाद ${c.balance_after} बचेंगी। आवेदन भेजने के लिए स्क्रीन पर पुष्टि करें।`;
    }
    return `${c.leave_type === "sick" ? "Sick" : "Annual"} leave, ${range}, ${days(c.working_days, lang)}, is allowed. You will have ${c.balance_after} left. Please confirm on screen to submit it.`;
  },
  checkFailed(c, lang) {
    if (lang === "hi") return `माफ़ कीजिए, यह आवेदन नहीं हो सकता। ${c.violations.map(violationHi).join(" ")}`;
    return `Sorry, I can't apply this leave. ${c.violations.join(" ")}`;
  },
  askDates(lang) {
    return lang === "hi"
      ? "किस तारीख से किस तारीख तक छुट्टी चाहिए? जैसे, अगले सोमवार से बुधवार तक।"
      : "Which dates do you need? For example, next Monday to Wednesday.";
  },
  help(lang) {
    return lang === "hi"
      ? "मैं आपकी छुट्टी का बैलेंस बता सकती हूँ और छुट्टी का आवेदन कर सकती हूँ। जैसे पूछिए: मेरी कितनी छुट्टियाँ बाकी हैं?"
      : "I can tell you your leave balance and apply for leave. Try: how many leave days do I have left?";
  },
  notHeard(lang) {
    return lang === "hi" ? "माफ़ कीजिए, मुझे कुछ सुनाई नहीं दिया। कृपया फिर से बोलिए।" : "Sorry, I didn't catch that. Please try again.";
  },
  applied(r, lang) {
    if (!r.submitted) return replies.checkFailed(r, lang);
    if (lang === "hi") {
      const st = r.status === "PENDING_APPROVAL" ? "मैनेजर की मंज़ूरी के लिए भेजा गया है" : "दर्ज हो गया है";
      return `आपका आवेदन ${st}। आवेदन नंबर ${r.request_id.split("").join(" ")}। अब ${r.balance_after} छुट्टियाँ बाकी हैं।`;
    }
    const st = r.status === "PENDING_APPROVAL" ? "sent to your manager for approval" : "recorded";
    return `Your leave request ${r.request_id} has been ${st}. You now have ${r.balance_after} days left.`;
  },
  cancelled(lang) {
    return lang === "hi" ? "ठीक है, कोई आवेदन नहीं भेजा गया।" : "Okay, nothing was submitted.";
  },
};

// ---------------------------------------------------------------------------
// One turn: transcript -> { intent, slots, reply_text, pending }
// ---------------------------------------------------------------------------
export async function answer(employeeId, transcript, language) {
  const lang = shortLang(language);
  if (!String(transcript ?? "").trim()) return { intent: "empty", reply_text: replies.notHeard(lang) };

  const u = await understand(transcript);
  const slots = { leave_type: u.leave_type, start_date: u.start_date, end_date: u.end_date };
  const base = { intent: u.intent, source: u.source, slots, usage: u.usage };

  if (u.intent === "balance") {
    const s = await leaveSummary(employeeId);
    if (!s) return { ...base, reply_text: lang === "hi" ? "यह कर्मचारी नहीं मिला।" : "Employee not found." };
    return { ...base, reply_text: replies.balance(s, lang) };
  }
  if (u.intent === "apply") {
    if (!u.start_date) return { ...base, reply_text: replies.askDates(lang) };
    const check = await checkLeave(employeeId, { leaveType: u.leave_type, startDate: u.start_date, endDate: u.end_date });
    if (!check.allowed) return { ...base, check, reply_text: replies.checkFailed(check, lang) };
    return {
      ...base,
      check,
      reply_text: replies.checkPassed(check, lang),
      pending: { leave_type: check.leave_type, start_date: check.start_date, end_date: check.end_date, reason: u.reason ?? "voice request" },
    };
  }
  return { ...base, reply_text: replies.help(lang) };
}


// POC 06 – HR data and leave rules (copied from poc-04-agent/app/lambda/hr.mjs; keep the two in sync)
//
// The agent decides WHAT to do; this module decides WHETHER it is allowed.
// Policy rules are deterministic code, not prompt text, so a persuasive user
// (or a confused model) cannot talk its way past them.
//
// DynamoDB single table (pk, sk):
//   EMP#<id>      PROFILE                      name, manager, annual_balance, sick_balance
//   EMP#<id>      REQ#<start>#<request_id>     leave_type, start_date, end_date, working_days, status, reason
//   SESSION#<id>  OWNER                        employee_id, expires_at (TTL): one runtime session per employee
//
// Rules mirror poc-02-rag/docs/hr/leave-policy.md (the knowledge base the agent cites).

import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { randomUUID } from "node:crypto";

export const TABLE = process.env.HR_TABLE;
export const TIME_ZONE = "Asia/Kolkata";

export const RULES = Object.freeze({
  leaveTypes: ["annual", "sick"],
  longAnnualLeaveDays: 5, // more than this many working days ...
  longAnnualNoticeDays: 14, // ... needs this many calendar days of notice
  sickCertificateDays: 3, // sick leave longer than this needs a medical certificate
  sickBackdateDays: 7, // sick leave may be recorded up to this many days after it started
  maxSpanDays: 30, // one request covers at most this many calendar days
});

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

// ---------------------------------------------------------------------------
// Dates (all calendar dates are IST; leave is booked in whole days)
// ---------------------------------------------------------------------------
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

export function todayIst(now = new Date()) {
  // TODAY_OVERRIDE exists only so tests are independent of the real date.
  if (process.env.TODAY_OVERRIDE) return process.env.TODAY_OVERRIDE;
  return new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE }).format(now); // YYYY-MM-DD
}

export function parseDate(s) {
  if (typeof s !== "string" || !DATE_RE.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : d;
}

export function daysBetween(a, b) {
  return Math.round((parseDate(b) - parseDate(a)) / DAY_MS);
}

export function weekday(s) {
  return parseDate(s).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
}

// Monday-Friday between start and end, inclusive. Public holidays are not
// modelled in this demo.
export function workingDays(start, end) {
  let n = 0;
  for (let t = parseDate(start).getTime(); t <= parseDate(end).getTime(); t += DAY_MS) {
    const dow = new Date(t).getUTCDay();
    if (dow !== 0 && dow !== 6) n += 1;
  }
  return n;
}

const overlaps = (a1, a2, b1, b2) => a1 <= b2 && b1 <= a2; // ISO dates compare as strings

// ---------------------------------------------------------------------------
// Pure policy check (no I/O): the single source of truth for both
// check_leave_request and apply_leave.
// ---------------------------------------------------------------------------
export function evaluateLeave({ leaveType, startDate, endDate, profile, existing = [], today = todayIst() }) {
  const violations = [];
  const notes = [];
  const type = typeof leaveType === "string" ? leaveType.trim().toLowerCase() : "";

  if (!RULES.leaveTypes.includes(type)) violations.push(`Leave type must be one of: ${RULES.leaveTypes.join(", ")}.`);
  if (!parseDate(startDate)) violations.push("start_date must be a valid date in YYYY-MM-DD format.");
  if (!parseDate(endDate)) violations.push("end_date must be a valid date in YYYY-MM-DD format.");
  if (violations.length) return { allowed: false, violations, notes };

  if (endDate < startDate) violations.push("end_date is before start_date.");
  const span = daysBetween(startDate, endDate) + 1;
  if (span > RULES.maxSpanDays) violations.push(`One request can cover at most ${RULES.maxSpanDays} calendar days.`);
  if (violations.length) return { allowed: false, violations, notes };

  const days = workingDays(startDate, endDate);
  const notice = daysBetween(today, startDate);
  if (days === 0) violations.push("The selected dates contain no working days (Monday to Friday).");

  if (type === "annual") {
    if (notice < 0) violations.push("Annual leave cannot start in the past.");
    if (days > RULES.longAnnualLeaveDays && notice < RULES.longAnnualNoticeDays) {
      violations.push(
        `Annual leave of more than ${RULES.longAnnualLeaveDays} working days needs at least ` +
          `${RULES.longAnnualNoticeDays} calendar days of notice; this request gives ${Math.max(notice, 0)}. ` +
          `The earliest allowed start date is ${addDays(today, RULES.longAnnualNoticeDays)}.`,
      );
    }
  } else {
    if (notice < -RULES.sickBackdateDays) violations.push(`Sick leave can be recorded at most ${RULES.sickBackdateDays} days after it started.`);
    if (notice > 0) violations.push("Sick leave cannot be booked in advance; use annual leave for planned absences.");
    if (days > RULES.sickCertificateDays) notes.push(`Sick leave longer than ${RULES.sickCertificateDays} consecutive days needs a medical certificate.`);
  }

  const balanceKey = `${type}_balance`;
  const balance = Number(profile?.[balanceKey] ?? 0);
  if (days > balance) violations.push(`Not enough ${type} leave: requested ${days} working days, balance is ${balance}.`);

  for (const r of existing) {
    if (r.status !== "CANCELLED" && overlaps(startDate, endDate, r.start_date, r.end_date)) {
      violations.push(`Overlaps existing request ${r.request_id} (${r.start_date} to ${r.end_date}, ${r.status}).`);
    }
  }

  if (type === "annual" && days > RULES.longAnnualLeaveDays) notes.push("Needs approval from the reporting manager.");

  return {
    allowed: violations.length === 0,
    leave_type: type,
    start_date: startDate,
    end_date: endDate,
    start_weekday: weekday(startDate),
    end_weekday: weekday(endDate),
    working_days: days,
    notice_days: notice,
    balance_before: balance,
    balance_after: balance - days,
    violations,
    notes,
  };
}

export function addDays(date, n) {
  return new Date(parseDate(date).getTime() + n * DAY_MS).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Data access
// ---------------------------------------------------------------------------
const empKey = (id) => `EMP#${id}`;

export async function getProfile(employeeId) {
  const res = await db.send(new GetCommand({ TableName: TABLE, Key: { pk: empKey(employeeId), sk: "PROFILE" } }));
  return res.Item || null;
}

export async function listRequests(employeeId) {
  const res = await db.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :req)",
      ExpressionAttributeValues: { ":pk": empKey(employeeId), ":req": "REQ#" },
    }),
  );
  return (res.Items || []).map(({ pk, sk, ...rest }) => rest);
}

export async function listEmployees() {
  // Demo directory for the UI's "act as" picker. A real system would take the
  // employee from the signed-in identity instead (see README, prod-ready).
  const ids = (process.env.DEMO_EMPLOYEES || "").split(",").map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const id of ids) {
    const p = await getProfile(id);
    if (p) out.push({ employeeId: id, name: p.name });
  }
  return out;
}

export async function leaveSummary(employeeId) {
  const [profile, requests] = await Promise.all([getProfile(employeeId), listRequests(employeeId)]);
  if (!profile) return null;
  return {
    employee_id: employeeId,
    name: profile.name,
    manager: profile.manager,
    annual_balance: Number(profile.annual_balance),
    sick_balance: Number(profile.sick_balance),
    requests: requests
      .filter((r) => r.end_date >= todayIst())
      .map(({ request_id, leave_type, start_date, end_date, working_days, status }) => ({
        request_id, leave_type, start_date, end_date, working_days, status,
      })),
    today: todayIst(),
  };
}

export async function checkLeave(employeeId, { leaveType, startDate, endDate }) {
  const [profile, existing] = await Promise.all([getProfile(employeeId), listRequests(employeeId)]);
  if (!profile) return { allowed: false, violations: [`Unknown employee ${employeeId}.`], notes: [] };
  return evaluateLeave({ leaveType, startDate, endDate, profile, existing });
}

// Re-checks every rule, then writes atomically: the balance only drops if it is
// still high enough, and the request item is new. Two concurrent confirmations
// cannot both spend the same days.
export async function applyLeave(employeeId, { leaveType, startDate, endDate, reason }) {
  const check = await checkLeave(employeeId, { leaveType, startDate, endDate });
  if (!check.allowed) return { submitted: false, ...check };

  const requestId = `LR-${randomUUID().slice(0, 8).toUpperCase()}`;
  const balanceKey = `${check.leave_type}_balance`;
  const item = {
    pk: empKey(employeeId),
    sk: `REQ#${startDate}#${requestId}`,
    request_id: requestId,
    leave_type: check.leave_type,
    start_date: startDate,
    end_date: endDate,
    working_days: check.working_days,
    status: check.leave_type === "annual" ? "PENDING_APPROVAL" : "RECORDED",
    reason: typeof reason === "string" ? reason.slice(0, 300) : "",
    created_at: new Date().toISOString(),
    created_by: "voice-assistant",
  };

  try {
    await db.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: TABLE,
              Key: { pk: empKey(employeeId), sk: "PROFILE" },
              UpdateExpression: "SET #b = #b - :d",
              ConditionExpression: "#b >= :d",
              ExpressionAttributeNames: { "#b": balanceKey },
              ExpressionAttributeValues: { ":d": check.working_days },
            },
          },
          { Put: { TableName: TABLE, Item: item, ConditionExpression: "attribute_not_exists(pk)" } },
        ],
      }),
    );
  } catch (err) {
    if (err.name === "TransactionCanceledException") {
      return { submitted: false, ...check, allowed: false, violations: ["The balance changed while this request was being submitted. Check the balance and try again."] };
    }
    throw err;
  }

  return {
    submitted: true,
    request_id: requestId,
    status: item.status,
    leave_type: item.leave_type,
    start_date: startDate,
    end_date: endDate,
    working_days: check.working_days,
    balance_after: check.balance_after,
    notes: check.notes,
  };
}

// ---------------------------------------------------------------------------
// Chat sessions: each agent session belongs to one employee
// ---------------------------------------------------------------------------
const sessionKey = (sessionId) => ({ pk: `SESSION#${sessionId}`, sk: "OWNER" });

export async function bindSession(sessionId, employeeId, ttlSeconds) {
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: { ...sessionKey(sessionId), employee_id: employeeId, expires_at: Math.floor(Date.now() / 1000) + ttlSeconds },
      ConditionExpression: "attribute_not_exists(pk)",
    }),
  );
}

export async function sessionOwner(sessionId) {
  const res = await db.send(new GetCommand({ TableName: TABLE, Key: sessionKey(sessionId) }));
  const item = res.Item;
  if (!item || item.expires_at < Math.floor(Date.now() / 1000)) return null;
  return item.employee_id;
}

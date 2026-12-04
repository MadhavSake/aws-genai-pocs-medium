// POC 04 – HR tools behind AgentCore Gateway (Lambda target, exposed to agents as MCP tools)
//
// Gateway invokes this function with:
//   event   = the tool arguments, e.g. {"employee_id":"E1001","leave_type":"annual",...}
//   context.clientContext.custom.bedrockAgentCoreToolName = "<target>___<tool>"
// and turns the returned JSON into the MCP tool result.
//
// Tools: get_leave_balance, check_leave_request, apply_leave.
//
// Who may call: only the Gateway's IAM role can invoke this function, and only
// the agent runtime's role can call the Gateway. The agent sets employee_id
// from the authenticated session in code (a Strands hook), and asks the
// employee to confirm before apply_leave runs. apply_leave still re-checks
// every rule here before writing, so a mistake upstream cannot break policy.

import { applyLeave, checkLeave, leaveSummary } from "./hr.mjs";

const EMPLOYEE_ID_RE = /^E\d{4}$/;

export function toolName(context) {
  const custom = context?.clientContext?.custom || context?.clientContext?.Custom || {};
  const full = custom.bedrockAgentCoreToolName || "";
  return full.includes("___") ? full.slice(full.indexOf("___") + 3) : full;
}

const TOOLS = {
  async get_leave_balance(a) {
    return (await leaveSummary(a.employee_id)) || { error: `Unknown employee ${a.employee_id}.` };
  },
  async check_leave_request(a) {
    return checkLeave(a.employee_id, { leaveType: a.leave_type, startDate: a.start_date, endDate: a.end_date });
  },
  async apply_leave(a) {
    return applyLeave(a.employee_id, { leaveType: a.leave_type, startDate: a.start_date, endDate: a.end_date, reason: a.reason });
  },
};

export const handler = async (event, context) => {
  const name = toolName(context);
  const args = event && typeof event === "object" ? event : {};
  const started = Date.now();
  let result;

  if (!TOOLS[name]) {
    result = { error: `Unknown tool ${name || "(none)"}.` };
  } else if (typeof args.employee_id !== "string" || !EMPLOYEE_ID_RE.test(args.employee_id)) {
    result = { error: "employee_id is missing or invalid." };
  } else {
    try {
      result = await TOOLS[name](args);
    } catch (err) {
      console.error("tool failed", name, err.name, err.message);
      result = { error: "The HR system is unavailable. Try again later." };
    }
  }

  console.log(
    JSON.stringify({
      msg: "hr_tool",
      tool: name,
      employeeId: args.employee_id,
      allowed: result?.allowed,
      submitted: result?.submitted,
      error: result?.error,
      latencyMs: Date.now() - started,
    }),
  );
  return result;
};

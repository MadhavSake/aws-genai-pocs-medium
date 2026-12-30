"""HR tools behind AgentCore Gateway. Fictional data, no permission checks on purpose:
Cedar policies on the Gateway decide who may call what, BEFORE this function runs.
"executed_by" in every result proves that a call really reached the tool."""

import json

EMPLOYEES = {
    "E1001": {"name": "Asha Kulkarni", "annual_balance": 14},
    "E1002": {"name": "Rohan Deshpande", "annual_balance": 3},
    "E1003": {"name": "Meera Joshi", "annual_balance": 22},
}


def run(tool, a):
    if tool == "get_leave_balance":
        return EMPLOYEES.get(a.get("employee_id"), {"message": "Unknown employee"})
    if tool == "submit_expense":
        return {"status": "SUBMITTED", "employee_id": a.get("employee_id"), "amount": a.get("amount")}
    if tool == "approve_expense":
        return {"status": "APPROVED", "expense_id": a.get("expense_id"), "amount": a.get("amount")}
    if tool == "delete_employee":
        return {"status": "DELETED (demo only, nothing is stored)", "employee_id": a.get("employee_id")}
    return {"message": f"Unknown tool {tool}"}


def handler(event, context):
    full = (context.client_context.custom or {}).get("bedrockAgentCoreToolName", "") if context.client_context else ""
    tool = full.split("___", 1)[-1]
    args = event if isinstance(event, dict) else {}
    print(json.dumps({"msg": "tool_executed", "tool": tool, "args": args}))
    return {"executed_by": "tools-lambda", **run(tool, args)}

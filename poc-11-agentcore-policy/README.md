# POC 11 – Governing agent actions with AgentCore Policy (Cedar)

A prompt can ask an agent to behave. A policy makes it. Here every tool call goes through an
AgentCore Gateway whose Cedar policies allow or deny it **before** the Lambda runs.

```
user JWT (Cognito) ──► Gateway ──► policy engine ──► tools Lambda
                                    permit / forbid
```

| Policy | Rule |
|---|---|
| `employee_own_balance` | read your own leave balance |
| `employee_own_expense` | submit your own expense, up to ₹10,000 |
| `manager_approve` | group `managers` approves up to ₹50,000 |
| `hr_read_delete` | group `hr` reads any balance, may delete |
| `never_delete` | `forbid` delete for everyone: beats the permit above |

Anything without a `permit` is denied (default deny).

Run: Actions → **deploy poc-11-agentcore-policy lite** → `plan`, `apply`, `test`, `destroy`.
Run `apply` with mode `LOG_ONLY` to see the same calls recorded but not blocked.

## Practice
1. Change the limit in `employee_own_expense.cedar` to 5000, apply, see which check fails and why.
2. Let managers read any balance. Which file changes? Which check must change with it?
3. Remove `never_delete.cedar`. What can E1003 do now?
4. Switch to `LOG_ONLY`, run the checks, then find the decisions in CloudWatch.

Cost: no fixed cost (Cognito Lite tier, Gateway, Policy and Lambda are pay-per-use).
Data and people are fictional.

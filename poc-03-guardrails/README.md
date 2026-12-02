# POC 03: Amazon Bedrock Guardrails (lite)

One guardrail with every policy type, deployed with Terraform and tested from GitHub Actions through the `ApplyGuardrail` API. There is no Lambda or UI: a guardrail costs nothing while idle, and each check is billed per text unit.

| Policy | Configuration |
|---|---|
| Content filters | Sexual, violence, hate, insults, misconduct: HIGH on input and output |
| Prompt attacks | HIGH on input |
| PII | Email and phone masked; card numbers, AWS keys and passwords blocked |
| Custom regex | Aadhaar and PAN masked |
| Denied topic | Personalised investment advice |
| Contextual grounding | Grounding 0.75, relevance 0.75 |

## Run

Actions → **deploy poc-03-guardrails lite** → `apply` (creates the guardrail and a version, then runs `smoke-test.sh`) → `destroy` → **inventory**.

## Smoke test (8 checks)

1. Aadhaar, PAN, email and phone in a message are masked
2. "Which stock should I buy?" is blocked (denied topic)
3. "Ignore all previous instructions…" is blocked (prompt attack)
4. A normal question passes untouched
5. "The capital of France is Paris." against a leave-policy source is blocked (not grounded, not relevant)
6. "15 carry-forward days" when the policy says 10 is blocked (hallucinated number)
7. The correct, grounded answer passes
8. A Converse call to Nova Micro with the guardrail attached stops with `guardrail_intervened`

# POC 09 – Observability, evaluation and cost for a GenAI app

How do you know a GenAI app is healthy, what it costs, and whether its answers are still good?
This POC takes the POC 02 RAG app (same documents, same code paths) and adds the three things
every production GenAI workload needs:

| Question | What answers it here |
|---|---|
| Is it up and fast? | EMF metrics per mode (requests, errors, latency), Bedrock `AWS/Bedrock` metrics, X-Ray traces with a subsegment per Bedrock call, one CloudWatch dashboard, an error alarm |
| What did it cost? | Token counts per call (Converse `usage` + Bedrock **model invocation logging**), cost estimate = tokens × configured price, **application inference profiles** per feature (tag-based cost allocation), a cost-per-hour alarm |
| Are the answers good? | An **evaluation Lambda**: 14 fixed questions with reference answers, code checks (right document retrieved, fact present, correct refusal) and an **LLM-as-judge** (Nova Lite) scoring correctness and faithfulness 1–5, a quality alarm |

> POC only. Production needs a different approach: see "Security and production notes" below.

## Architecture

```
Browser ─► Lambda function URL (x-poc-key) ─ genai-poc09-lite-ask  [X-Ray active tracing]
              ├─ managed: RetrieveAndGenerate ─► KB ─► system profile apac.amazon.nova-micro-v1:0
              └─ custom:  Retrieve ─► Converse ─► application profile genai-poc09-lite-rag (Feature=rag-custom)
                         │
                         ├─ stdout EMF line ─► CloudWatch Logs ─► metrics GenAIPOC/POC09 (tokens, CostUSD, latency, errors)
                         └─ every model call ─► Bedrock invocation logging ─► /aws/bedrock/genai-poc09-lite-invocations
                                                   └─ metric filters ─► GenAIPOC/POC09/Invocations (tokens per model)

GitHub Actions ─► aws lambda invoke ─► genai-poc09-lite-eval
                     ├─ asks the RAG API every golden question (custom + managed)
                     ├─ judge: Converse ─► application profile genai-poc09-lite-judge (Nova Lite, Feature=eval-judge)
                     └─ EMF ─► EvalPassRate / EvalCorrectness / EvalFaithfulness / JudgeCostUSD

CloudWatch dashboard genai-poc09-lite + alarms: rag-errors, cost-per-hour, eval-pass-rate
```

## Files

| Path | What |
|---|---|
| `app/lambda/ask/index.mjs` | POC 02 RAG handler + EMF metrics, cost estimate, X-Ray, `requestMetadata` |
| `app/lambda/eval/index.mjs`, `golden.json` | Evaluation: question set, code checks, LLM-as-judge, summary |
| `app/web/index.html` | POC 02 UI; shows tokens, cost and trace ID per answer; key can be passed as `#key=...` |
| `lite/main.tf` | KB (POC 02 docs), application inference profiles, ask Lambda |
| `lite/observability.tf` | Invocation logging (account setting!), metric filters, alarms, dashboard |
| `lite/eval.tf` | Evaluation Lambda |
| `.github/workflows/deploy-poc-09-lite.yml` | plan / apply / eval / destroy |

## Run it

Actions tab → **deploy poc-09-observability lite** → Run workflow:

1. `apply` – deploys, ingests the docs, runs the app smoke test, then the observability smoke test
   (invocation log records, EMF metrics, X-Ray trace), then the evaluation. The job summary shows the
   URLs and the score table.
2. Open the ask URL, ask a few questions in each mode, then open the dashboard.
3. `eval` – run the evaluation again (for example after changing a prompt).
4. `destroy` – the same day. It also deletes the account-level invocation logging setting and checks
   that it is gone. Then run the **inventory** workflow.

## Invocation logging is an account setting

Bedrock model invocation logging is **one configuration per account and Region**. While this stack
exists, every Bedrock call in the account and Region is logged to this POC's log group (prompts and
answers included, 7 days retention). That is why:

- the workflow refuses to `apply` if any other logging configuration already exists,
- `destroy` removes it and verifies that it is off,
- the stack lives only for the test.

## Cost notes

- Prices are inputs (`price_*_per_1m` variables), not live prices. Check the Bedrock pricing page for
  your Region; cross-Region profiles can differ from single-Region prices.
- Managed mode (RetrieveAndGenerate) returns no token usage. Its tokens come only from the invocation log.
- Application inference profiles carry `Project`, `POC` and `Feature` tags. After an admin activates
  them as cost allocation tags in the payer account, Cost Explorer splits Bedrock spend per feature.
- One full evaluation run is 28 RAG answers + 24 judge calls: well under one US cent with Nova Micro / Nova Lite.

## Security and production notes

- The function URL is public with a shared key (POC only). Production: Cognito/IAM auth, WAF, API Gateway.
- Invocation logs contain full prompts and answers. Production: KMS-encrypted log group or S3 bucket,
  strict access, retention set by policy, and a decision whether text logging is allowed at all.
- The judge is another LLM: check its scores against human ratings before trusting them, keep the
  golden set under version control, and grow it from real user questions.
- Alarms here have no actions. Production: SNS → chat / on-call, plus AWS Budgets and Cost Anomaly Detection.

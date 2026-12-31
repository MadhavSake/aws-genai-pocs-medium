# aws-genai-pocs-medium

Hands-on generative AI on AWS, built for a Medium blog series and for team knowledge-transfer sessions. Each POC is small, deploys with Terraform from GitHub Actions, runs a smoke test, and is destroyed again the same day.

Everything except POC 08 is **pay-per-use**: no NAT gateways and no hourly charges while idle, so a full deploy → test → destroy run costs cents. **POC 08 runs an EKS cluster that is billed every hour** (about $1.5–2 for a 3–4 hour session) and destroys itself after 4 hours by default.

## POCs in this repository

| # | POC | What you learn | AWS services |
|---|---|---|---|
| 01 | [Chatbot with the Converse API](poc-01-chat/README.md) | Calling a foundation model, response streaming, conversation memory, token usage | Amazon Bedrock (Nova Micro), Lambda function URL, DynamoDB |
| 02 | [RAG with Knowledge Bases on S3 Vectors](poc-02-rag/README.md) | Chunking and embeddings, managed vs custom RAG, metadata filters, citations, strict grounding | Bedrock Knowledge Bases, Amazon S3 Vectors, Titan Text Embeddings V2, Nova Micro, Lambda |
| 03 | [Bedrock Guardrails](poc-03-guardrails/README.md) | PII masking incl. Aadhaar/PAN, denied topics, prompt attacks, contextual grounding, tested with ApplyGuardrail | Bedrock Guardrails, ApplyGuardrail API, Nova Micro |
| 04 | [HR agent on AgentCore](poc-04-agent/README.md) | Tool use through MCP, hooks that pin identity, check-before-write, human confirmation via interrupts, scripted-model unit tests | Bedrock AgentCore Runtime, Gateway and Memory, Strands Agents, Nova Lite, Lambda, DynamoDB |
| 05 | [Invoice and PAN document processing](poc-05-docs/README.md) | OCR with Textract (AnalyzeExpense, Queries), GST/PAN business rules, PII masking with Comprehend + patterns, Step Functions pipeline with retries | Amazon Textract, Amazon Comprehend, AWS Step Functions, Lambda, S3, DynamoDB |
| 06 | [Voice HR assistant in Hindi and English](poc-06-voice/README.md) | Speech to text with language identification, LLM intent and date extraction as JSON with rule fallback, deterministic replies, text to speech, confirmation before writes | Amazon Transcribe, Amazon Bedrock (Nova Lite), Amazon Polly, Lambda, S3 event notifications, DynamoDB |
| 07 | [Data pipeline + Text-to-SQL](poc-07-data/README.md) | CSV to partitioned Parquet with a data-quality gate, Text-to-SQL prompt design, a SQL guard in code, a read-only locked-down query engine, one self-repair retry | Amazon Bedrock (Nova Lite), Lambda (+ DuckDB layer), S3 |
| 08 | [AI on Amazon EKS](poc-08-eks/README.md) | A small open model served inside the cluster on Graviton Spot nodes, RAG in memory, Pod Identity, NetworkPolicy, HPA, automatic destroy | Amazon EKS, EC2 Spot, Application Load Balancer, ECR, DynamoDB, Ollama |
| 09 | [Observability, evaluation and cost](poc-09-observability/README.md) | Model invocation logs, cost per request with EMF, traces, inference profiles per feature, LLM as a judge | Amazon Bedrock, CloudWatch, AWS X-Ray, Lambda, Knowledge Bases |
| 10 | [Agent evaluations](poc-10-agentcore-evals/README.md) | Scoring a team of three agents against ground truth, tokens and cost per agent, a quality gate in GitHub Actions and a bad prompt to test the gate | Bedrock AgentCore Evaluations, Runtime and Gateway, Strands Agents, application inference profiles, Knowledge Bases |
| 11 | [Governing agent actions with Cedar](poc-11-agentcore-policy/README.md) | Per-user and per-argument rules on tool calls, default deny, forbid over permit, LOG_ONLY vs ENFORCE | Bedrock AgentCore Policy and Gateway, Cedar, Amazon Cognito, Lambda |
| 12 | [Multi-agent over A2A](poc-12-multi-agent-a2a/README.md) | Agent cards and `message/send`, MCP vs A2A, passing the user's identity through every hop | Bedrock AgentCore Runtime (HTTP and A2A), Gateway and Policy, Strands Agents, Amazon Cognito |
| 14 | [Prompt Management and Flows](poc-14-prompts-flows/README.md) | Prompts as versioned resources, a routing flow, five tries per test message, release / alias / rollback and why a rollback can fail on IAM | Bedrock Prompt Management and Flows, Nova Lite |
| 15 | [Advanced RAG](poc-15-advanced-rag/README.md) | Vector, hybrid, multi-query, HyDE, rerank and decompose on the same questions, and why the text was found but the answer was wrong | Bedrock Knowledge Bases, Amazon S3 Vectors, Nova Lite |
| 16 | [Cost and latency](poc-16-cost-latency/README.md) | Prompt cache, exact and semantic answer cache, model routing, async jobs, batch inference, all measured | Amazon Bedrock (Nova Micro and Lite), Lambda, DynamoDB, S3 |
| 17 | [Security and red teaming](poc-17-security-redteam/README.md) | 13 attacks at four levels of protection, a guardrail enforced by IAM, permission checks in code, a read-only baseline check | Bedrock Guardrails, IAM, Lambda, Nova Lite |

More POCs will be added together with their blog posts.

## Architecture at a glance

```
GitHub Actions ──OIDC──► IAM deploy role ──Terraform──► AWS (ap-south-1)

POC 01:  Browser ──► Lambda function URL ──► Bedrock Converse (streaming)
                                   └──────► DynamoDB (session memory, TTL)

POC 02:  docs/ ──► S3 ──ingestion──► chunks ──► Titan embeddings ──► S3 Vectors
         Browser ──► Lambda ──► managed: RetrieveAndGenerate
                             └─► custom:  Retrieve ──► own prompt ──► Converse
```

## Repository layout

```
.
├── bootstrap/            # one-time setup: Terraform state bucket, GitHub OIDC deploy role, optional budget
├── modules/              # reusable Terraform modules
│   ├── chat-backend/     # Lambda (Node.js, response streaming) + IAM + function URL
│   ├── chat-frontend/    # optional private S3 + CloudFront
│   ├── knowledge-base/   # Bedrock Knowledge Base on S3 Vectors + docs bucket + data source
│   ├── session-store/    # DynamoDB on-demand table with TTL
│   └── governed-gateway/ # Cognito + AgentCore Gateway + Cedar policy engine + demo tools (POC 11, 12)
├── poc-01-chat/
│   ├── app/              # Lambda handler, web UI, local Python CLI, tests
│   └── lite/             # Terraform root
├── poc-02-rag/
│   ├── app/              # ask Lambda (managed / custom / retrieve), UI, tests
│   ├── docs/             # fictional company policies + metadata sidecars
│   └── lite/             # Terraform root
├── poc-03-guardrails/
│   ├── lite/             # Terraform root: one guardrail + version
│   └── smoke-test.sh     # 8 ApplyGuardrail / Converse checks
├── poc-04-agent/
│   ├── agent/            # Strands agent for AgentCore Runtime, hooks, tests
│   ├── app/              # chat Lambda, HR tools Lambda, web UI
│   ├── lite/             # Terraform root
│   └── scripts/          # smoke test
├── poc-05-docs/
│   ├── app/              # pipeline Lambdas (start, extract, validate, mask), UI/API, tests
│   ├── lite/             # Terraform root: S3, DynamoDB, Step Functions, Lambdas
│   └── samples/          # fictional invoice and PAN images
├── poc-06-voice/
│   ├── app/              # process (Transcribe), respond (Nova + rules + Polly), UI/API, tests
│   └── lite/             # Terraform root: S3, DynamoDB, 3 Lambdas, bucket notifications
├── poc-07-data/
│   ├── data/             # fictional sales / GST data generator, CSVs, expected totals
│   ├── app/              # etl (DuckDB quality gate + Parquet), api (Nova → SQL guard → read-only DuckDB), UI, tests
│   └── lite/             # Terraform root: S3, DuckDB layer, 2 Lambdas, function URL
├── poc-08-eks/
│   ├── app/              # RAG chat (Node.js), Dockerfile, tests
│   ├── k8s/              # Kubernetes manifests
│   ├── lite/             # Terraform root: VPC, EKS, Spot node groups
│   └── KUBECTL.md        # the same deployment by hand
├── poc-09-observability/
│   ├── app/              # ask Lambda, evaluation Lambda, UI, tests
│   └── lite/             # Terraform root: knowledge base, logging, dashboard, alarms
├── poc-10-agentcore-evals/
│   ├── agent/            # supervisor, leave and policy agents (Strands), tests
│   ├── evals/            # 20 questions, thresholds, evaluation runner, tests
│   └── lite/             # Terraform root (uses the POC 02 docs and the POC 04 HR tools)
├── poc-11-agentcore-policy/
│   ├── policies/         # five Cedar policies
│   ├── tests/            # 12 allow / deny checks
│   └── lite/             # Terraform root
├── poc-12-multi-agent-a2a/
│   ├── agent/            # one package, three runtimes (supervisor, leave, expense)
│   ├── tests/            # 8 end-to-end checks
│   └── lite/             # Terraform root (uses the POC 11 policies)
└── .github/workflows/    # CI, deploy, Bedrock access check, inventory
```

## Getting started

**Prerequisites:** an AWS account where you can create IAM roles and a CloudFormation stack, and Bedrock model access in `ap-south-1` for Amazon Nova Micro and Titan Text Embeddings V2.

1. **Fork** this repository.
2. **Bootstrap once per AWS account** (CloudShell or the CloudFormation console): see [`bootstrap/`](bootstrap/README.md). Set the GitHub owner/repo IDs to your fork, otherwise the deploy role trusts only this repository.
3. Add the three stack outputs as **repository variables** (Settings → Secrets and variables → Actions → *Variables*): `AWS_DEPLOY_ROLE_ARN`, `TF_STATE_BUCKET`, `AWS_REGION`.
4. Run **Actions → bedrock access check** to confirm model access.
5. Run **Actions → deploy poc-01-chat lite → apply**. The run ends with a smoke test and prints the app URL. The access key is in SSM Parameter Store (see the POC README).
6. When you are done: **destroy**, then **Actions → inventory** to confirm nothing is left.

No AWS access keys are stored in GitHub. The workflows assume the deploy role with OIDC, and the role trusts only the `main` branch of one repository.

## Workflows

| Workflow | Trigger | What it does |
|---|---|---|
| `ci` | every push and PR | `terraform fmt` + `validate`, Lambda unit tests, shellcheck, cfn-lint, gitleaks secret scan |
| `deploy poc-01-chat lite` | manual (push to `main` runs `plan` only) | `plan`, `apply` or `destroy`; apply ends with a smoke test |
| `deploy poc-02-rag lite` | manual (push to `main` runs `plan` only) | `plan`, `apply`, `ingest` or `destroy`; apply runs an ingestion job and a 7-check RAG smoke test |
| `deploy poc-03-guardrails lite` | manual (push to `main` runs `plan` only) | `plan`, `apply` or `destroy`; apply runs an 8-check guardrail smoke test |
| `deploy poc-04-agent lite` | manual (push to `main` runs `plan` only) | `plan`, `apply`, `ingest`, `test` or `destroy`; apply ends with a 12-check agent smoke test |
| `deploy poc-05-docs lite` | manual (push to `main` runs `plan` only) | `plan`, `apply`, `test`, `purge` or `destroy`; apply ends with a smoke test on 3 fictional documents |
| `deploy poc-06-voice lite` | manual (push to `main` runs `plan` only) | `plan`, `apply`, `test`, `purge` or `destroy`; apply sends Hindi and English sample questions through Transcribe → Nova → Polly and applies one leave |
| `deploy poc-07-data lite` | manual (push to `main` runs `plan` only) | `plan`, `apply`, `etl`, `test` or `destroy`; apply runs the pipeline (quality gate + Parquet), then asks known questions, checks the answers and that write requests are refused |
| `deploy poc-08-eks lite` | manual (push to `main` runs `plan` only), every 2 hours for the auto-destroy check | `plan`, `apply`, `infra`, `test`, `scale-test` or `destroy` |
| `deploy poc-09-observability lite` | manual (push to `main` runs `plan` only) | `plan`, `apply`, `eval` or `destroy`; switches Bedrock invocation logging on for the whole account and Region, and off again on destroy |
| `deploy poc-10-agentcore-evals lite` | manual | `plan`, `apply` (3-question smoke test), `eval` (20 questions with a quality gate), `eval-bad` (the gate must catch a worse prompt) or `destroy` |
| `deploy poc-11-agentcore-policy lite` | manual | `plan`, `apply`, `test` (12 checks) or `destroy`, in `ENFORCE` or `LOG_ONLY` mode |
| `deploy poc-12-multi-agent-a2a lite` | manual | `plan`, `apply`, `test` (8 checks) or `destroy` |
| `deploy poc-14-prompts-flows lite` | manual | `plan`, `apply` (scores the draft), `test` (`test`, `release` or `rollback`) or `destroy` |
| `deploy poc-15-advanced-rag lite` | manual | `plan`, `apply`, `test` (`all` or `quick`) or `destroy` |
| `deploy poc-16-cost-latency lite` | manual | `plan`, `apply`, `test` (`bench`, `batch-start` or `batch-status`) or `destroy` |
| `deploy poc-17-security-redteam lite` | manual | `plan`, `apply`, `test` (`all`, `redteam` or `baseline`) or `destroy` |
| `bedrock access check` | manual | One tiny Converse call per model/Region to diagnose model access |
| `inventory` | manual | Lists any `genai-poc*` resources left after a destroy |

## Cost

| POC | Per test run (deploy, a few questions, destroy) |
|---|---|
| 01 | A few hundred Nova Micro tokens, Lambda and DynamoDB in the free-tier range |
| 02 | A few thousand Titan embedding tokens, a few dozen vectors in S3 Vectors, 1–2K Nova Micro tokens per answer |
| 03 | Eight ApplyGuardrail checks and one Nova Micro call: a fraction of a cent |

Destroy what you are not using. A budget alert, if you create one, notifies you; it does not stop spending.

## Blog posts

- Part 1: I built a streaming chatbot on Amazon Bedrock for almost zero cost *(link coming)*
- Part 2: RAG on AWS for almost nothing: Bedrock Knowledge Bases + Amazon S3 Vectors *(link coming)*
- Part 3: Amazon Bedrock Guardrails in practice *(link coming)*
- Part 5: Reading invoices and PAN cards with Amazon Textract (POC 05) *(link coming)*
- Part 6: A Hindi + English voice assistant with Transcribe, Bedrock and Polly (POC 06) *(link coming)*
- Part 7: Text-to-SQL on AWS with Amazon Bedrock (POC 07) *(link coming)*
- Part 8: Running a small open model inside Amazon EKS (POC 08) *(link coming)*
- Part 9: Watching a GenAI app on AWS: invocation logs, traces and an LLM judge (POC 09) *(link coming)*
- Part 10: Grading a team of AI agents: AgentCore Evaluations, step by step (POC 10) *(link coming)*
- Part 11: Rules an AI agent cannot talk its way around: AgentCore Policy and Cedar (POC 11) *(link coming)*
- Part 12: Agents calling agents: A2A, MCP and the user's identity on AgentCore (POC 12) *(link coming)*
- Part 14: Release a prompt like code: Bedrock Prompt Management and Flows (POC 14) *(link coming)*
- Part 15: The text was found, the answer was wrong: advanced RAG on Bedrock (POC 15) *(link coming)*
- Part 16: Cheaper AI without wrong answers: caching, routing and batch on Bedrock (POC 16) *(link coming)*
- Part 17: I attacked my own AI assistant: red teaming four layers of defence on Bedrock (POC 17) *(link coming)*

## Disclaimer

These are learning POCs, not production systems. The `docs/` content describes a fictional company. Review IAM permissions and security settings before using any of this in a real account.

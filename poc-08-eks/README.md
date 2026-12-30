# POC 08 – AI app on the cheapest useful EKS

A RAG policy assistant running on Amazon EKS with the **model inside the cluster**: Ollama serves a small open model (Qwen3 1.7B) and an embedding model (nomic-embed-text) on a Graviton Spot node, and a Node.js app answers questions about fictional company policies (the same documents as POC 02). No Bedrock model access is needed; one setting switches generation to Bedrock.

> Resource names, repository variables and the Kubernetes namespace start with `poc10`, the working number of this POC before the blog series was renumbered.

Everything is deployed, tested and destroyed from GitHub Actions, or by hand with kubectl ([KUBECTL.md](KUBECTL.md)). The cluster **destroys itself** after a few hours so it cannot run up a bill.

## Architecture

```
Browser ──► ALB (AWS Load Balancer Controller, target-type ip, /readyz health check)
              │
  VPC 10.10.0.0/16 · 2 public subnets · internet gateway · no NAT
              │
  EKS control plane (newest standard-support version, access entries only)
  ├─ node group "spot" (t4g.small/medium Spot ×2): add-ons, controllers, chat app
  │    chat (2–4 pods, HPA)
  │      1. embed the question ───────────────┐
  │      2. top-4 policy sections (in memory) │
  │      3. prompt + stream the answer ───────┤
  │      4. log Q&A to DynamoDB (Pod Identity)│
  └─ node group "llm" (m7g/m6g/t4g.large Spot, 8 GiB, tainted)
       ollama (1 pod): qwen3:1.7b + nomic-embed-text ◄┘   NetworkPolicy: only chat may connect
```

| Piece | Choice | Why |
|---|---|---|
| Model serving | **Ollama** on CPU, models pulled by an init container | Runs on Graviton without GPUs (new accounts usually have 0 GPU quota). |
| Models | `qwen3:1.7b` (chat, Apache 2.0), `nomic-embed-text` (embeddings, Apache 2.0) | Small enough for 8 GiB and a few tokens per second on CPU. `qwen3:0.6b` is faster, weaker. |
| Retrieval | POC 02 policies (4 docs → 22 sections), embedded at app start, cosine top-4 in memory | The corpus is a few KB; no vector database needed for the POC. |
| Generation switch | `LLM_PROVIDER=ollama` or `bedrock` (ConverseStream via Pod Identity) | Same app on Nova/Claude once Bedrock quotas are open. |
| LLM node | Separate Spot node group, taint `poc10/llm=true:NoSchedule` | Model server gets the big node to itself; nothing else lands there. |
| Network policy | VPC CNI `enableNetworkPolicy`, default deny, chat ← anyone, ollama ← chat only | The model endpoint is not reachable from other pods. |
| Control plane | Standard support, `upgrade_policy = STANDARD` | $0.10/h. Extended support is $0.60/h. |
| Network | Public subnets, **no NAT Gateway** | A NAT Gateway costs more per hour than the nodes. Inbound is blocked by the cluster security group. |
| Ingress | Load Balancer Controller v3.6.2, one ALB, idle timeout 180 s | Streaming answers on CPU can take a while. |
| Access | Access entries (`authentication_mode = API`) | No `aws-auth` ConfigMap. Add your IAM identity with `POC10_ADMIN_PRINCIPAL_ARNS`. |
| Pod security | Namespace `restricted`: non-root, read-only root filesystem, no capabilities (Ollama included) | Strictest built-in profile. |

## Cost (ap-south-1, approximate)

| Item | Per hour | Note |
|---|---|---|
| EKS control plane | $0.10 | Fixed while the cluster exists |
| 2 small + 1 large Graviton Spot node | a few cents | Spot prices change; see EC2 → Spot Requests → Pricing history |
| ALB | about $0.02–0.03 + LCU | Only while the Ingress exists |
| Public IPv4 | $0.005 per address | 3 nodes + 2 ALB addresses |
| DynamoDB, ECR, SSM | ~0 | |

A 3–4 hour session is roughly **$1.5–2**. Left running for a month it would be over $73 for the control plane alone, hence the auto-destroy.

## Run it

1. **One-time bootstrap**: see [`bootstrap/`](../bootstrap/README.md). The deploy role it creates already includes the EKS permissions.
2. Repository variables (optional):
   - `POC10_VIEWER_PRINCIPAL_ARNS` – JSON list of IAM ARNs that may **only look** at Kubernetes objects with kubectl (`AmazonEKSViewPolicy`): `["arn:aws:iam::<account-id>:user/<you>"]`.
   - `POC10_ADMIN_PRINCIPAL_ARNS` – same format, cluster-admin (only for the by-hand `infra` route).
   - `POC10_TTL_HOURS` – auto-destroy age (default `4`).
   - `POC10_LLM_PROVIDER=bedrock` and `POC10_BEDROCK_MODEL_ID` – only once Bedrock works.
3. **Actions → deploy poc-08-eks lite → Run workflow**:

| Action | What it does | Time |
|---|---|---|
| `plan` | Terraform changes | 1 min |
| `apply` | Terraform → Load Balancer Controller + metrics-server (Helm) → arm64 image to ECR → Ollama (pulls the models) + chat app → smoke test | ~25 min |
| `infra` | Terraform + image only; you do the rest with helm/kubectl: **[KUBECTL.md](KUBECTL.md)** | ~15–20 min |
| `test` | Smoke test only | 2–4 min |
| `scale-test` | 3 minutes of CPU load on the chat pods; HPA adds pods | 4 min |
| `destroy` | Deletes the Ingress (ALB), removes leftovers tagged for the cluster, then `terraform destroy` | ~15 min |

   Inputs: `chat_model` (`qwen3:1.7b` / `qwen3:0.6b`), `capacity` (`SPOT` / `ON_DEMAND` if Spot is short).
4. The run summary shows the app URL, the smoke question and answer with tokens/second, nodes and pods. Access key for the page: `aws ssm get-parameter --name /genai-poc10-lite/access-key --with-decryption --query Parameter.Value --output text`.
5. Every 2 hours a scheduled run destroys the cluster when it is older than `POC10_TTL_HOURS`. Run **inventory** after any destroy.

## Smoke test checks

- ALB answers `/readyz` → a chat pod has built its index (so Ollama embeddings work).
- `/api/info`: ready, more than 10 chunks. UI page renders. Asking without the key → 401.
- RAG: "How many days of paid annual leave…" retrieves `hr/leave-policy.md#Annual leave` and the model streams an answer (mentions 24 → notice; otherwise a warning, small models vary).
- The question appears in `/api/history` (DynamoDB through Pod Identity).
- A pod in another namespace **cannot** reach Ollama (NetworkPolicy).

## App

`app/` – Node.js 22, no framework:

| File | Role |
|---|---|
| `src/rag.mjs` | Load Markdown, split by `##` section, cosine top-k, prompt ("answer only from the context, cite [n]") |
| `src/providers.mjs` | Ollama (`/api/embed`, `/api/chat` streaming, `think:false`) and Bedrock ConverseStream |
| `src/app.mjs` | HTTP: `/` page, `/healthz`, `/readyz`, `/api/info`, `/api/ask` (key, NDJSON stream), `/api/history`, `/api/burn` (key, HPA test) |
| `src/server.mjs` | Builds the index in the background (retries until Ollama is up), warms the model, graceful SIGTERM |
| `src/store.mjs` | History in DynamoDB |

```bash
node --test poc-08-eks/app/test/*.test.mjs   # 25 tests, no npm install needed
```

The image gets the POC 02 documents through a named build context: `docker buildx build --build-context docs=poc-02-rag/docs poc-08-eks/app`.

## Gotchas this POC handles

- **Model download on every new Ollama pod** (~2 GB). Fine for a POC; production bakes models into the image or keeps them on a volume.
- **qwen3 "thinking"** is turned off (`think: false`), otherwise CPU time goes into hidden reasoning before the first visible token.
- **Readiness = can answer.** The chat pod is ready only after its embeddings index is built, and the ALB health check uses `/readyz`.
- **ALB blocks VPC deletion.** `destroy` deletes the Ingress first and removes anything tagged `elbv2.k8s.aws/cluster=genai-poc10-lite`.
- **Extended support trap.** Default version = newest in standard support, `upgrade_policy = STANDARD`.
- **arm64 everywhere.** Graviton nodes; app image built with Buildx + QEMU; Ollama's image is multi-arch.

## Production gaps

| Area | lite | Production |
|---|---|---|
| Model serving | 1 Ollama pod on CPU, models downloaded at start | GPU/Inferentia nodes or Bedrock; vLLM/TGI; models in the image or on a volume; ≥2 replicas; request queue |
| Vector store | In memory, rebuilt per pod | OpenSearch / pgvector / S3 Vectors, ingestion pipeline |
| Guardrails | Prompt says "only from context" | Bedrock Guardrails or input/output filters, evaluation set, prompt-injection tests |
| Network | Public subnets, public API endpoint | Private subnets + VPC endpoints, private or IP-limited endpoint |
| TLS / auth | HTTP + shared key | ACM + HTTPS, Cognito/OIDC, WAF |
| Nodes | Fixed node groups | Karpenter (Spot + On-Demand fallback, consolidation) |
| Delivery | `kubectl apply` from CI | GitOps (Argo CD / Flux), image signing, Kyverno |
| Observability | Run summary, `kubectl top` | Prometheus/Grafana (tokens/s, queue time), traces, control plane logs |

## Next (phase 2)

1. Bedrock switch test once quotas open (same question, Nova Lite vs Qwen3 on CPU: speed, quality, cost).
2. Karpenter for the llm pool (scale to zero when idle).
3. Models baked into an ECR image (no download per pod).
4. Argo CD (GitOps), Kyverno policies.

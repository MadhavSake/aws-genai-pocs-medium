# POC 02 – RAG with Bedrock Knowledge Bases and Amazon S3 Vectors

Ask questions about a small document set and get answers grounded in it, with citations. The vector store is **Amazon S3 Vectors**, so there is no OpenSearch Serverless collection billing by the hour: the stack costs almost nothing while idle.

```
docs/**  ──terraform──►  S3 docs bucket ──(ingestion job)──► chunk 300 tokens, 20% overlap
                                                            │
                                                            ▼
                                     Titan Text Embeddings V2 (1024 dims)
                                                            │
                                                            ▼
                                     S3 Vectors bucket + index (cosine)
                                                            ▲
Browser ──► Lambda function URL (x-poc-key) ── /api/ask ────┘
              managed:  RetrieveAndGenerate (KB picks chunks, builds prompt, calls Nova Micro)
              custom:   Retrieve ─► our own prompt ─► Converse API
              retrieve: Retrieve only (see chunks and similarity scores)
```

## What it shows

| Topic | Where |
|---|---|
| Knowledge base on S3 Vectors in Terraform | [`modules/knowledge-base`](../modules/knowledge-base/main.tf) |
| Chunking strategy and embedding dimensions | `chunk_max_tokens`, `chunk_overlap_percentage`, `embedding_dimensions` |
| Metadata filtering (`department`) | `docs/**/*.metadata.json` sidecars + `filter` in the retrieval config |
| Managed vs custom RAG | `mode` in [`app/lambda/index.mjs`](app/lambda/index.mjs) |
| Grounding and prompt-injection hygiene | custom-mode system prompt; sources wrapped in `<sources>` as data |
| Follow-up questions | `sessionId` returned by RetrieveAndGenerate |
| Ingestion as a pipeline step | `start-ingestion-job` in the deploy workflow |

The corpus in [`docs/`](docs) is a **fictional** company (Sahyadri Cloud Labs): leave, travel, laptop/access policies and an on-call runbook. Facts are specific (10 carry-forward days, ₹7,000 hotel cap, 5-minute SEV1 acknowledgement) so you can tell a grounded answer from a guess.

## Gotchas this POC handles

- **S3 Vectors filterable metadata is capped at 2 KB per vector.** Bedrock stores each chunk's text in `AMAZON_BEDROCK_TEXT` and its bookkeeping in `AMAZON_BEDROCK_METADATA`. Unless the index declares both as *non-filterable*, ingestion of normal-sized chunks fails. Non-filterable keys are fixed when the index is created.
- **Dimensions must match.** The index `dimension` and the KB `bedrock_embedding_model_configuration.dimensions` come from one variable. Changing it replaces the index; re-ingest afterwards.
- **Ingestion is not a Terraform resource.** Uploading files changes nothing until an ingestion job runs; the workflow runs one after every apply (`ingest` re-runs it alone).
- **RetrieveAndGenerate uses the caller's model permissions.** The Lambda role needs `bedrock:InvokeModel` on the inference profile and the foundation model, plus `bedrock:Retrieve`/`RetrieveAndGenerate` on the KB.
- **Teardown.** The data source uses `data_deletion_policy = "RETAIN"` and the vector bucket `force_destroy = true`, so `destroy` does not get stuck deleting vectors one by one.

## Deploy (GitHub Actions)

**Actions → deploy poc-02-rag lite → Run workflow**:

| Action | Does |
|---|---|
| `plan` | Shows changes (also runs on every push touching this POC) |
| `apply` | Deploys, runs an ingestion job, waits, then a 7-check smoke test |
| `ingest` | Re-syncs the knowledge base and re-runs the smoke test |
| `destroy` | Removes everything; then run the `inventory` workflow |

The smoke test checks: the right document ranks first, the `department` filter excludes other departments, managed and custom answers contain the expected fact with citations, an out-of-scope question gets "could not find" with no sources in **both** custom and managed mode, and a request without the key gets 401.

## Strict grounding (both modes)

Bedrock's default `RetrieveAndGenerate` prompt let the model answer "What is the capital of France?" from general knowledge, with sources still attached. Managed mode now sends its own `promptTemplate` (only the search results, no outside knowledge, `$search_results$` + `$output_format_instructions$`), and a "could not find" answer always returns an empty `sources` list, in both modes. For a policy assistant this strict behaviour is the safe default.

Access key for the UI:

```bash
aws ssm get-parameter --name /genai-poc02-lite/access-key --with-decryption \
  --query Parameter.Value --output text
```

## Deploy locally

```bash
cd poc-02-rag/lite
cp backend.hcl.example backend.hcl   # set your state bucket
terraform init -backend-config=backend.hcl
terraform apply
aws bedrock-agent start-ingestion-job --region ap-south-1 \
  --knowledge-base-id "$(terraform output -raw knowledge_base_id)" \
  --data-source-id "$(terraform output -raw data_source_id)"
```

Open `terraform output -raw ask_url`. Try the same question in `retrieve`, `custom` and `managed` mode and compare sources, latency and token use.

## Cost

Pay-per-use only. For this corpus (4 documents, about 20 chunks):

- Embeddings at ingestion: a few thousand tokens of Titan Text Embeddings V2, fractions of a cent per run.
- S3 Vectors: storage and queries for a few dozen vectors, effectively zero.
- Each `managed`/`custom` answer: about 1–2K input tokens of Nova Micro.
- Lambda, S3, SSM: free-tier range.

No hourly charges, but destroy when you are done anyway.

## Requires

Bedrock model access for the account in `ap-south-1`: **Titan Text Embeddings V2** (ingestion and retrieval) and the generation model (`apac.amazon.nova-micro-v1:0` by default). The workflow preflight reports each model's authorization status.

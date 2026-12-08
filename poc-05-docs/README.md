# POC 05 – Document processing with Textract + Comprehend

Upload an invoice or a KYC document (PAN card, ID) to S3; a Step Functions workflow extracts the fields with Amazon Textract, finds and masks personal data with Amazon Comprehend, checks the result against Indian business rules (GSTIN, PAN, totals) and stores a masked, structured record in DynamoDB.

This POC needs **no Bedrock access**: every step uses Textract, Comprehend, Lambda and Step Functions only.

> Status: `lite` built and tested end to end (pipeline, state machine, UI, deploy workflow with smoke test, 21 unit tests). Includes fixes found on real documents: OCR amounts like `50.` and `18,0`, "could not verify" goes to needs review, PAN name order from position on the card. Use only the fictional samples in `samples/`. **POC only, not for real personal data** (see Production gaps).

## Flow (`lite`)

```
Browser / aws s3 cp
      │  PUT incoming/<doc-type>/<file>
      ▼
S3 bucket  genai-poc05-lite-docs-<account>
      │  s3:ObjectCreated (bucket notification)
      ▼
Lambda  genai-poc05-lite-start ──► StartExecution
      ▼
Step Functions  genai-poc05-lite-pipeline (Standard)
  1. extract   Lambda: Textract by doc type (prefix incoming/<type>/)
                 invoice → AnalyzeExpense   (vendor, GSTINs, line items, tax, total)
                 pan     → AnalyzeDocument + Queries (PAN, name, father's name, DOB)
                 id      → AnalyzeID
                 other   → AnalyzeDocument (FORMS)
               writes results/<doc-id>/textract.json + extracted.json
  2. validate  Lambda: GSTIN, PAN, totals, tax split on the raw values
               returns pass / fail / not_found only, no values
  3. mask      Lambda: Comprehend DetectPiiEntities, mask fields and text,
               write results/<doc-id>/masked.json and the DynamoDB record
      │
      ▼
DynamoDB  genai-poc05-lite-documents  ◄── small UI / API (Lambda function URL) lists results
```

Everything is pay-per-use. Idle cost is S3 storage for a few test files.

## Design decisions

| Decision | Why |
|---|---|
| S3 bucket notification → starter Lambda, not EventBridge | The bootstrap deploy role has no `events:*` permission; a notification needs only S3 + Lambda, which it already manages. |
| Synchronous Textract APIs | Single-page invoices and ID images; no SNS topic or polling loop. Multi-page PDFs (async `StartExpenseAnalysis`) are a `prod-ready` item. |
| Textract and Comprehend called by the Lambda role, not the deploy role | The deploy role only creates resources; no bootstrap change needed. |
| PAN via AnalyzeDocument Queries, not AnalyzeID | AnalyzeID is built for specific identity documents (mainly US); Queries works on any layout. |
| Store masked values only; raw uploads expire after 1 day | The record is useful for review without keeping PAN/Aadhaar/phone numbers. |
| Steps pass S3 pointers, not document values | Step Functions keeps input/output in the execution history; only counts and check results go there. |
| Validate before masking | Rules need the raw PAN/GSTIN; the validate step returns only check ids and statuses. |
| Execution name = hash of key + ETag | S3 notifications are at-least-once; a duplicate event cannot process a document twice. |
| Standard (not Express) state machine | Execution history in the console is the main learning tool; volume is tiny. |

## Validation rules

| Check | Rule |
|---|---|
| GSTIN format | 15 characters: 2-digit state code, 10-character PAN, entity number, `Z`, check character |
| GSTIN check digit | Base-36 weighted checksum on the first 14 characters |
| GSTIN ↔ PAN | Characters 3–12 of the GSTIN match the PAN, when both are present |
| PAN format | `[A-Z]{5}[0-9]{4}[A-Z]`; 4th character is the holder type (`P` person, `C` company, …) |
| Totals | Sum of line items + tax = invoice total, within ₹1 rounding |
| Tax split | CGST = SGST for intra-state; IGST only for inter-state (state code of supplier vs buyer) |

Every check is reported as `pass`, `fail` or `not_found`; a document with any `fail` gets status `needs_review`.

## Masking

| What | How |
|---|---|
| PAN card fields (PAN, name, father's name, DOB) and ID fields | Always masked: `ABCPD1234E` → `AB******4E` |
| Any other field that contains a value Comprehend flagged (score ≥ 0.5) | Masked the same way |
| Supplier/buyer GSTIN, vendor, invoice number, date, amounts | Kept: business data needed for review |
| Extracted text | Each PII span replaced by its type, e.g. `Contact: [NAME], [PHONE]` |

Raw Textract output stays in `results/<doc-id>/` for 7 days for debugging, and the raw upload for 1 day.

## Findings from the first live run (2026-10-24, ap-south-1)

| Question | Result |
|---|---|
| Textract Queries in `ap-south-1` | Works: PAN, name, father's name and DOB returned from the specimen card |
| AnalyzeExpense on a GST invoice | Vendor, buyer, invoice number, date, subtotal, total, CGST/SGST lines and both GSTINs extracted; all checks passed on `invoice-ok`, and `invoice-needs-review` was flagged (`total_matches`, `tax_split`) |
| Comprehend India-specific PII | **No entity returned for the PAN** (only NAME, DATE_TIME, ADDRESS, PHONE). Fixed by also masking PAN and Aadhaar patterns and any remaining raw value of a sensitive field (`maskRemaining` in `mask.mjs`) |
| Comprehend false positives | One `AWS_ACCESS_KEY` on the invoice text; harmless (text only, business fields are kept) |

The smoke test checks that no raw PAN appears anywhere in the stored records; that check caught the Comprehend gap.

## Repository layout

```
poc-05-docs/
├── README.md
├── lite/                 # Terraform root
│   ├── versions.tf       # providers, S3 backend (partial config)
│   ├── variables.tf
│   ├── main.tf           # S3 docs bucket, DynamoDB table
│   ├── pipeline.tf       # 5 Lambdas + roles, state machine, S3 notification, UI function URL
│   ├── outputs.tf
│   ├── backend.hcl.example
│   └── terraform.tfvars.example
├── app/
│   ├── lambda/           # start, extract, validate, mask, api + rules.mjs (pure), common.mjs (S3 helpers)
│   ├── web/              # index.html: upload, list, detail, delete
│   └── test/             # handler.test.mjs + Textract-shaped fixtures (fictional data)
├── samples/              # fictional SPECIMEN images + make_samples.py
└── prod-ready/           # (later, not planned now) see Production gaps
```

## Build plan

1. ~~README + Terraform skeleton~~ (this commit): bucket, table, CI `fmt` + `validate`.
2. ~~Lambdas `start`, `extract`, `validate`, `mask` (Node.js 22) with 14 tests on Textract-shaped fixtures; rules in `rules.mjs`.~~ Replace fixtures with recorded responses after the first apply.
3. ~~State machine (retries, Catch → `failed` record), one IAM role per Lambda, S3 notification.~~
4. ~~Fictional samples: `invoice-ok.png` (all checks pass), `invoice-needs-review.png` (inter-state buyer charged CGST+SGST, wrong total), `pan-specimen.png`.~~
5. ~~Workflow `deploy poc-05-docs lite`: `plan` / `apply` / `test` / `purge` / `destroy`.~~
6. ~~UI on a Lambda function URL (shared key in SSM): upload, list, checks, masked fields, delete.~~
7. Blog draft.

## Production gaps (future `prod-ready/` stack)

`lite` uses the production architecture (the AWS Intelligent Document Processing pattern) but only its first layer. A later `poc-05-docs/prod-ready/` stack, sharing `app/`, would add the items below. Not planned for now.

| Area | `lite` today | Production |
|---|---|---|
| Large documents | Synchronous Textract, single page, ≤ 10 MB | Async `StartExpenseAnalysis` / `StartDocumentAnalysis`; SNS completion + Step Functions `waitForTaskToken` |
| Load and failures | Direct S3 notification → Lambda | SQS buffer in front of the pipeline, retries with backoff, dead-letter queue, concurrency kept under Textract/Comprehend quotas |
| Human review | `needs_review` status only | Review queue on low confidence or failed checks (Amazon A2I or own review screen), reviewer decisions stored with audit trail |
| Accuracy | Textract defaults + regex fallbacks | Textract Adapters trained on real invoice layouts; optional LLM / Bedrock Data Automation step once Bedrock access exists |
| Authenticity | Format checks only (a well-formed PAN/GSTIN can still be fake) | Verification against official sources: PAN verification service, GST portal API for GSTIN status, DigiLocker documents |
| Encryption and network | SSE-S3, TLS-only bucket policy | Customer-managed KMS keys (S3, DynamoDB, logs, Step Functions), VPC endpoints, Lambdas in private subnets |
| Data protection (India) | Raw uploads 1 day, records 30 days, masked values only | Retention and deletion per the DPDP Act 2023 and client policy; Aadhaar stored only masked (last 4 digits) per UIDAI rules; RBI KYC rules for regulated entities; Amazon Macie scan on the bucket |
| Access and audit | Shared key on the UI (planned) | Cognito / SSO with roles (uploader, reviewer, auditor), CloudTrail data events on the bucket |
| Observability | Lambda logs, execution history | CloudWatch dashboard and alarms (failures, review rate, latency), X-Ray, cost per document |
| Multi-tenant | One bucket and table | Per-client prefixes or accounts, tenant-scoped IAM, per-client retention |

## Deploy and use

Actions → **deploy poc-05-docs lite**:

| Action | What it does |
|---|---|
| `plan` | Show changes (also runs on every push to this POC) |
| `apply` | Deploy, then the smoke test: uploads the 3 samples (one through the API, two straight to S3) and checks the records |
| `test` | Smoke test only |
| `purge` | Delete every upload, result and record; the stack stays |
| `destroy` | Remove everything; then run **inventory** |

The app URL is in the run summary. The access key is in SSM:

```bash
aws ssm get-parameter --name /genai-poc05-lite/access-key --with-decryption --query Parameter.Value --output text
```

In the UI: enter the key, pick the document type, upload a file from `samples/`, and the record appears in about 10–20 seconds. **Delete document and its data** removes the record, the upload and `results/<doc-id>/` at once.

Notes:
- Upload limit in the UI is 4 MB (function URL payload limit with base64). Larger files can go straight to `s3://<bucket>/incoming/<type>/` (Textract sync limit 10 MB).
- `failed` records (written by the state machine's Catch) carry no TTL; remove them with **Delete** or `purge`.

Local run:

```bash
cd poc-05-docs/lite
cp backend.hcl.example backend.hcl   # set the state bucket
terraform init -backend-config=backend.hcl
terraform plan
```

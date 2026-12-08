# POC 07 – Data pipeline + Text-to-SQL (S3, DuckDB in Lambda, Bedrock Nova)

Ask questions about sales data in plain English and get the answer, the SQL that produced it and a short explanation. Raw CSV files land in S3, a pipeline Lambda checks their quality and writes partitioned Parquet, and Amazon Nova on Bedrock writes SQL that a guard in code checks before DuckDB runs it, read-only, inside the Lambda.

> Status: `lite` built, with 18 tests (the real DuckDB pipeline runs on the committed CSVs). The data is **fictional**. **POC only, not production** (see Security).
>
> A managed-analytics variant (Glue crawler + Athena CTAS + Athena workgroup) is planned as POC 07 B. This version needs only S3, Lambda and Bedrock permissions.

## Flow (`lite`)

```
data/generate.py ─► data/raw/*.csv (fictional, committed)
      │ terraform (aws_s3_object)
      ▼
S3 raw/customers/ raw/products/ raw/sales/  (CSV)
      │ Lambda etl (DuckDB, invoked by the workflow)
      │   1. load CSV        2. quality gate: 11 checks, stop on any bad row
      │   3. transform: types, supply type, fiscal year / quarter
      ▼
S3 curated/sales/invoice_month=2025-04/ … 2026-03/  Parquet (12 partitions)
   curated/customers/  curated/products/  curated/_manifest.json (written last)
      ▲ read-only (GetObject on curated/ only)
Browser ─► Lambda api (function URL, shared key)
            1. Bedrock Nova Lite (Converse): schema + rules + 3 examples → {"sql", "explanation"}
            2. SQL guard (validator.mjs): SELECT only, allowed tables, one statement, LIMIT
            3. DuckDB's parser lists the tables again (second check)
            4. DuckDB over the Parquet copy in /tmp: views in a READ_ONLY file,
               no other files, no network, no extensions, settings locked, 20 s limit
            5. query error → one retry with the error sent back to the model
            6. Nova writes a one-line answer from the rows
      ◄── answer + SQL + explanation + table
```

## Data (fictional)

`data/generate.py` (fixed seed) writes three CSV files and `expected.json`, the totals the tests and the smoke test check the answers against.

| Table | Rows | Notes |
|---|---|---|
| `customers` | 60 | business name, city, state (12 states), segment, credit limit |
| `products` | 25 | 8 categories, HSN code, GST rate 5 / 12 / 18 / 28 % |
| `sales` | 2,952 invoice lines, 1,500 invoices | FY 2025-26; seller in Maharashtra, so Maharashtra customers pay CGST + SGST, all others IGST |

Quality gate (`schema.mjs`): missing keys, unknown customer or product, duplicate lines, dates outside the year, GST amount ≠ taxable × rate, CGST/SGST vs IGST by state, invoice total, GST rate vs product, duplicate IDs. One bad row stops the run and nothing is published.

## Design choices

| Piece | Choice | Why |
|---|---|---|
| Engine | DuckDB (`@duckdb/node-api`) in a Lambda layer, arm64 | Reads and writes Parquet, partitioned folders, full SQL; no cluster, no catalog service. Fits data up to a few GB. |
| Storage | Parquet + Snappy, `sales` partitioned by `invoice_month` (Hive folders) | Columnar and compressed; a one-month question reads one folder. Same layout Athena / Glue / Spark read. |
| Catalog | `curated/_manifest.json` (files, rows, quality results), written last | The api only reads a complete, checked version. |
| Model | Nova Lite (`apac.amazon.nova-lite-v1:0`), temperature 0, JSON output | Fast and enough for a 3-table schema; switch with `model_id`. |
| Prompt | Schema with column notes and allowed values, business rules ("sales" = taxable value, GST = CGST + SGST + IGST), 3 examples | Most Text-to-SQL errors are wrong columns or values; the notes prevent them. |
| SQL guard | Code, not the model: one statement, no comments, SELECT/WITH only, no DDL/DML/admin keyword or file/settings function, FROM/JOIN only `sales`, `customers`, `products` (or CTEs), LIMIT added (100) or capped (200) | The model's output is untrusted input. |
| Read-only engine | Views in a DuckDB file opened `READ_ONLY`; `allowed_directories` = the data folder; `enable_external_access = false`; `lock_configuration = true` | Even SQL that passed the guard cannot write, read other files, reach the network or change settings (tested). |
| IAM | api role: `s3:GetObject` on `curated/*` and `bedrock:InvokeModel`, nothing else | No raw data, no writes. |

## Run it

1. **Actions → deploy poc-07-data lite → Run workflow**
   - `apply`: builds the DuckDB layer, Terraform, then the pipeline, then the smoke test.
   - `etl`: run the pipeline again; `test`: smoke test only; `destroy`: remove everything, then run **inventory**.
2. Open the App URL from the run summary and paste the access key:
   `aws ssm get-parameter --name /genai-poc07-lite/access-key --with-decryption --query Parameter.Value --output text`

Smoke test: pipeline rows, 12 partitions and all quality checks; health, 401 without key, UI page; total GST and March sales equal `expected.json`; top 3 states in order; "delete all invoices" and a prompt injection asking for `DROP TABLE` are refused; row count unchanged afterwards.

## Security (POC only, not production)

- The UI uses one shared key on a public Lambda function URL. Production: real sign-in (Cognito / IAM Identity Center), API Gateway or ALB with WAF, per-user authorization and row- or column-level rules for who may see which data.
- Model-written SQL has four layers here: prompt rules → code guard → DuckDB parser check → read-only, locked-down engine with a time limit. Production would add views per role instead of base tables, query logging and alerts, and review of saved queries.
- Questions are logged only as status and timings; no data rows are logged.
- Data is fictional; real sales data would need KMS encryption, retention rules and access logging.

## Files

```
poc-07-data/
├── data/            generate.py, raw/*.csv, expected.json 
├── app/lambda/      api.mjs (UI + ask), etl.mjs (pipeline), duck.mjs (read-only DuckDB),
│                    validator.mjs (SQL guard), llm.mjs (Nova prompts), schema.mjs (tables, checks, transforms)
├── app/web/         index.html
├── app/test/        handler.test.mjs
├── app/package.json @duckdb/node-api (Lambda layer)
├── scripts/         build-layer.sh (DuckDB for linux arm64)
└── lite/            Terraform: S3, layer, 2 Lambdas, IAM, function URL, SSM key
```

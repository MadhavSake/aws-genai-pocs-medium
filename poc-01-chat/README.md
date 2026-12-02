# POC 01 – Chatbot with the Bedrock Converse API

A multi-turn chatbot that streams replies from Amazon Bedrock, remembers the conversation per session, and costs close to nothing when idle.

## What gets deployed (`lite/`)

```
Browser ──► CloudFront ──► S3 (static UI, private)            via OAC
                       └─► /api/* ► Lambda function URL       via OAC (IAM auth, RESPONSE_STREAM)
                                       ├─► Bedrock ConverseStream (Nova Micro, APAC inference profile)
                                       └─► DynamoDB (history, on-demand, TTL 7 days)
```

| Component | Why this choice keeps cost low |
|---|---|
| Lambda function URL instead of API Gateway | No API Gateway charges; native response streaming |
| Node.js 22 on arm64 | Streaming is built into the Node.js runtime; Graviton is cheaper per GB-second |
| Amazon Nova Micro | Lowest-cost text model on Bedrock; swap with `model_id` |
| DynamoDB on-demand + TTL | Pay per request; old history deletes itself |
| Optional CloudFront + private S3 | Static UI, no servers; only CloudFront can read the bucket or call the function (`enable_cloudfront = true`) |
| 7-day log retention | Logs do not pile up |
| `max_tokens`, `max_turns`, input length limit | Bounds the tokens a single request can spend |

**Protection in the lite stack:** by default (`enable_cloudfront = false`) the Lambda serves the UI itself from a public function URL, and every API call must send a shared access key (`x-poc-key`, stored in SSM). With `enable_cloudfront = true` the function URL switches to IAM auth so only CloudFront can call it. Either way this stops casual abuse but is not user authentication; a production version would add Cognito sign-in, WAF and per-user quotas.

## Prerequisites

- AWS CLI v2, Terraform ≥ 1.10, credentials with admin (or equivalent) access
- [`bootstrap/`](../bootstrap/README.md) deployed (state bucket + budget alert)
- Confirm the model profile exists in your Region:

```bash
aws bedrock list-inference-profiles --region ap-south-1 \
  --query "inferenceProfileSummaries[?contains(inferenceProfileId,'nova-micro')].[inferenceProfileId,status]" \
  --output table
```

If the ID differs from `apac.amazon.nova-micro-v1:0`, set `model_id` in `lite/terraform.tfvars`.

## Step 0 – try Bedrock locally (no infrastructure)

```bash
pip install boto3
python app/cli/chat.py
```

## Step 1 – deploy the lite stack

### Option A: GitHub Actions (recommended)

After `bootstrap/` is applied and the repository variables are set:

1. **Actions → deploy poc-01-chat lite → Run workflow**, choose `apply`.
2. The run summary shows the chat URL and the command to read the access key:

   ```bash
   aws ssm get-parameter --name /genai-poc01-lite/access-key --with-decryption \
     --query Parameter.Value --output text
   ```

3. When you are done, run the same workflow with `destroy`.

Every push to `main` that touches this POC or `modules/` runs a **plan only**, so you can see the effect of a change before applying it.

### Option B: from your machine

```bash
cd lite
cp backend.hcl.example backend.hcl        # put your state bucket name in it
terraform init -backend-config=backend.hcl
terraform apply

terraform output chat_url                 # open in a browser
terraform output -raw access_key          # paste when the UI asks
```

The first CloudFront deployment takes a few minutes.

## Step 2 – look at what happened

```bash
# Streaming API test from the terminal (needs the payload hash for OAC)
URL=$(terraform output -raw chat_url); KEY=$(terraform output -raw access_key)
BODY='{"sessionId":"cli-test-0001","message":"Explain Bedrock cross-Region inference in two lines"}'
curl -N "$URL/api/chat" -H "content-type: application/json" -H "x-poc-key: $KEY" \
  -H "x-amz-content-sha256: $(printf %s "$BODY" | sha256sum | cut -d' ' -f1)" -d "$BODY"

# Token usage per turn (CloudWatch Logs Insights)
#   fields @timestamp, sessionId, inputTokens, outputTokens
#   | filter msg = "chat_turn" | sort @timestamp desc
```

## Step 3 – tear down

```bash
terraform destroy
```

## Things to notice (AIP-C01)

- **Converse vs InvokeModel:** Converse gives one request/response shape across model providers; switching from Nova to Claude is a `model_id` change.
- **Models are stateless:** the full history is resent each turn, so input tokens grow with conversation length. `max_turns` is a cost control, not just a UX setting.
- **Cross-Region inference:** in Mumbai, Nova Micro is reached through a geographic (APAC) profile. IAM must allow the profile in the source Region and the foundation model in the destination Regions.
- **Streaming:** improves time-to-first-token for users; billing is the same as non-streaming.
- **Least privilege:** the function can only invoke one model, read/write one table, and write to one log group.

## Next

- A production version (not in this repository yet): Cognito sign-in, API Gateway with streaming and throttling, WAF, per-user token quota, Bedrock Guardrails, KMS, dashboard and alarms.

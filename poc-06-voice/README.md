# POC 06 – Voice HR assistant (Transcribe + Bedrock Nova + Polly)

Ask about your leave by voice, in Hindi or English, and hear the answer. The browser records your question, Amazon Transcribe turns it into text, Amazon Nova on Bedrock works out what you want, the same leave rules as POC 04 decide the answer, and Amazon Polly speaks it back in the same language.

> Status: `lite` built and tested end to end (smoke test: Hindi and English questions detected at 99%+, relative dates resolved, leave applied after confirmation, recordings deleted). Fictional company and employees only. **POC only, not production** (see Security).

## Flow (`lite`)

```
Browser (mic, MediaRecorder webm/opus)
      │  POST /api/upload  (shared key)
      ▼
Lambda api ──► S3  incoming/<employee>/<id>.webm        DynamoDB VOICE#<id> status = uploaded
      │  s3:ObjectCreated
      ▼
Lambda process ──► Amazon Transcribe batch job
                     language: identify hi-IN / en-IN, or the one picked in the UI
      │  Transcribe writes transcripts/<id>.json
      ▼  s3:ObjectCreated
Lambda respond
  1. read transcript + detected language
  2. understand: Bedrock Nova Lite (Converse) → { intent, leave type, dates } as JSON
                 keyword rules as fallback (model down, or model says "other")
  3. decide:     hr.mjs (same rules as POC 04): balance, check leave
  4. reply text: templates in Hindi or English (numbers and dates from code)
  5. speak:      Amazon Polly, Kajal (neural, bilingual en-IN / hi-IN) → results/<id>.mp3
  6. delete the recording, the transcript file and the Transcribe job
      ▼
Browser polls GET /api/requests/<id> → transcript, reply text, reply audio
      │  apply leave? confirmation card
      ▼
POST /api/requests/<id>/confirm ──► hr.mjs applyLeave (re-checks every rule) ──► Polly reply
```

## Design decisions

| Decision | Why |
|---|---|
| Nova for understanding, not Amazon Lex | Hindi + English, mixed speech and relative dates ("अगले सोमवार") without building a Lex bot, locale and slots. No Lex permissions needed for the deploy role. |
| Model extracts, code decides and speaks | The model only returns intent, leave type and dates. Balances, rule checks and the reply text come from code, so the voice never says a wrong number, even if someone tells it to. |
| Keyword rules next to the model | Balance questions still work if Bedrock throttles or fails. |
| Confirmation before applying leave | Voice is easy to mishear. The assistant reads the dates back and the employee confirms on screen; `applyLeave` re-checks the rules and writes atomically. |
| Batch Transcribe, S3 → Lambda notifications | Simple and pay-per-use. About 10–20 s per question. Streaming Transcribe is the production path for real-time conversations. |
| Recording and transcript deleted after use | Voice is personal data. Only the record (1-day TTL) and the reply MP3 (1-day lifecycle) stay. |
| Polly Kajal (neural), fallback Aditi (standard) | Both are bilingual Indian English + Hindi voices; one voice for both languages. |
| `hr.mjs` copied from POC 04 | Same rules, own table. CI fails if the two copies drift. |

## Try it

1. Actions → **deploy poc-06-voice lite** → Run workflow → `apply`. The smoke test sends Polly-made Hindi and English questions through the full voice path and applies one leave for E1003.
2. Open the App URL from the run summary, enter the access key (SSM `/genai-poc06-lite/access-key`), pick an employee.
3. Click the mic and ask, for example:
   - "मेरी कितनी छुट्टियाँ बाकी हैं?"
   - "मुझे अगले सोमवार से बुधवार तक छुट्टी चाहिए"
   - "How many leave days do I have left?"
   - "I need sick leave today"
   No microphone? The ▶ sample buttons let Polly speak a sample question, which then goes through the same Transcribe path. The text box skips Transcribe.
4. Same day: run `destroy`, then the `inventory` workflow.

## API

| Route | |
|---|---|
| `GET /` | UI |
| `GET /api/health` | no key |
| `GET /api/employees`, `GET /api/balance?employee=E1001` | demo employee list, balance panel |
| `POST /api/upload` | `{ employeeId, language: auto\|hi-IN\|en-IN, mimeType, contentBase64 }` → `{ id }` |
| `GET /api/requests/{id}` | status, transcript, detected language, intent, reply text, reply MP3 (base64) |
| `POST /api/requests/{id}/confirm` | `{ decision: confirm\|cancel }` |
| `POST /api/ask` | typed question, same brain, no Transcribe |
| `POST /api/sample` | Polly MP3 of a text, for tests without a microphone |

## Security: POC only, not production

This is a proof of concept. A production voice assistant needs a different approach:

- **Authentication.** The UI uses one shared key and an "act as" employee picker. Production needs real sign-in (for example Cognito or the company IdP) and takes the employee from the token.
- **Public function URL.** Production would sit behind API Gateway or CloudFront with WAF, rate limits and quotas per user.
- **Voice data.** Recordings are deleted after transcription, but production needs a consent notice, a retention policy, KMS keys and logging rules agreed with the privacy team.
- **Voice is not identity.** Never approve anything because a voice "sounds right"; keep the on-screen confirmation or a second factor.
- **Latency.** Batch Transcribe takes seconds; a real-time assistant would use Transcribe streaming (WebSocket) and Polly streaming.

## Run the tests locally

```bash
T=$(mktemp -d); cp app/lambda/*.mjs app/web/index.html app/test/handler.test.mjs "$T/"; cd "$T"
npm init -y >/dev/null && npm i --silent @aws-sdk/client-s3 @aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb \
  @aws-sdk/client-transcribe @aws-sdk/client-polly @aws-sdk/client-bedrock-runtime
node handler.test.mjs
```

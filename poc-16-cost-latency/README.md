# POC 16 – Cheaper and faster: caching, routing, async and batch

**Status: deployed and tested on 31 December 2026.** Prompt cache: about 72% less model cost. With routing: about 84% (assumed prices). Batch: 100/100 records.

```
ask ─► exact cache ─► semantic cache ─► router ─► Nova Micro or Nova Lite, long system prompt cached
submit ─► job table ─► worker (retry once) ─► DONE        after the last retry ─► dead ─► FAILED
batch ─► S3 file ─► Bedrock batch job ─► S3 file
```

| Trick | What it saves | When it does not help |
|---|---|---|
| **Prompt cache** (`cachePoint`) | input tokens of a long, unchanged start of the prompt | Nova needs at least about 1,000 tokens before the cache point; it lasts 5 minutes |
| **Exact cache** | the whole model call | only for the same words |
| **Semantic cache** | the model call for "same question, other words" | close is not the same: SEV1 is not SEV2 |
| **Routing** | easy questions go to the cheaper model | a wrong route gives a weaker answer |
| **Async** | the user does not wait; retries are safe | not for chat |
| **Batch** | lower price for bulk work | results can take hours |

## Three details that matter
1. **Order of the prompt.** The cache works on the unchanged beginning. Put policies and rules first, the question last.
   A date or user name at the top means the cache is never hit.
2. **The semantic cache can give a wrong answer.** So a short model call checks whether the stored answer really fits the new question. Numbers, codes and negations must match too, each user group has its own
   `scope`, and the key contains a hash of the prompt and documents: change a policy and old answers are unreachable.
3. **Async work arrives at least once.** `worker` checks the job state first, so a second delivery does nothing.

## Run
Actions → **deploy poc-16-cost-latency lite** → `apply` (deploy + benchmark), `test` with `bench`, `batch-start` or `batch-status`, `destroy`.
The benchmark fails if the semantic cache mixes up two different questions. A missed hit is only a missed saving.

## Practice
1. Put today's date at the start of `SYSTEM`. What happens to `cache read`?
2. Remove the check (`same_question`) and try thresholds from 0.6 to 0.95. Is there one without a wrong answer and with a hit?
3. Why is the scope part of the cache key? Describe the data leak without it.
4. 10,000 documents must be summarised by tomorrow morning. Which of the six tricks do you choose?

Cost: pay-per-use, no fixed cost. One benchmark is about 40 short model calls: a few US cents at most (estimate).
Prices in `app/core.py` are assumptions. Exam topics: prompt caching, response caching, model cascading, asynchronous patterns, batch.

## What the live runs taught
- **No similarity threshold is safe.** "Hotel limit in / outside metros": 0.928. Two wordings of the same question: 0.691 and 0.837. Vectors find the candidate, a model decides: 3 of 4 same questions reused, 0 wrong answers in 5 different ones.
- **The safe semantic cache saves almost nothing here:** a hit costs about $0.0155 per 1,000 because of the check, a new answer with prompt cache and routing $0.0159. It pays off when full answers are expensive.
- Prompt caching did not make these calls faster (about 390 ms with and without).
- Production: SQS with a dead-letter queue instead of Lambda's own async queue, and a vector index instead of reading 200 cache rows.

# POC 15 – Advanced RAG: which retrieval trick is worth it?

**Status: deployed and tested on 31 December 2026.** Best search: rerank (MRR 0.92). Right answers: 11/18 with the strict prompt, 18/18 with quote-first.

POC 02 used plain vector search. Here six strategies answer the same 18 questions from the same knowledge base,
and a table shows what each one gains and what it costs in model calls and time.

| Strategy | Helps when | Extra cost |
|---|---|---|
| `vector` | the question sounds like the document | none (baseline) |
| `hybrid` | exact terms matter: `SEV2`, `CFO`, product codes | none: BM25 runs in memory |
| `multiquery` | users use other words than the policy | 1 model call, 4 searches |
| `hyde` | short or vague questions, other languages | 1 model call |
| `rerank` | the right text is found but not on top | 1 longer model call |
| `decompose` | one question asks for two facts | 1 model call, up to 3 searches |

The questions are grouped: easy, other words, exact term, near miss, Hindi, two parts.
A two-part question counts as found only if **both** facts are in the top 3.

**hit@k**: the needed text is in the first k results. **MRR**: 1 for place one, 1/2 for place two, 1/3 for place three, averaged.

## Why it is built this way
- **BM25 runs in the client.** Since 16 November 2026 S3 Vectors has its own full-text (BM25) and hybrid search. This POC
  does not use it: the index has no full-text key. A good exercise is to switch to it and compare.
- **The Bedrock rerank models are not offered in Mumbai** (AWS docs, Dec 2026). A small prompt does the reranking.
- **Reciprocal rank fusion** merges lists by position, because vector and BM25 scores have different scales.

## Run
Actions → **deploy poc-15-advanced-rag lite** → `apply` (deploy, ingest, benchmark), `test` with `quick` or `all`, `destroy`.
Details of every question: artifact `results-*`.

## Practice
1. Before you look: which strategy wins on Hindi? Which one wins on `SEV2`?
2. Change `chunk_max_tokens` to 300 and `apply`. Which question group changes most?
3. Combine `decompose` and `rerank`. Is the gain worth the extra calls?
4. Add a question that every strategy misses. Is it a retrieval problem or a document problem?

Cost: pay-per-use, no fixed cost. One full run is about 90 short model calls and a few hundred searches: a few US cents (estimate).
Exam topics: chunking, hybrid search, query transformation, reranking, retrieval evaluation.

## What the live runs taught
- **The text was found 18 of 18 times, the answer was "Not found" 7 times.** The strict prompt made "Not found" the easy way out. Asking for a quote first fixed it, and none of the three prompts invented an answer to four questions that the documents do not cover.
- **Hybrid was worse than plain vector search** here: on questions with other words, BM25 pushes the right text down.
- The corpus has only 10 chunks and 18 questions: one question more or less is noise.
- The grader was wrong twice ("two working days" is as right as "2 working days"). It still checks key words only; a judge model would be stricter.

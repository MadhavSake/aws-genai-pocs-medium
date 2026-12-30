# POC 10 – AgentCore Evaluations + Observability

An HR help desk made of three agents, and an automatic test that scores how well they work.

**Status: tested on AWS (ap-south-1) on 30 December 2026, then destroyed.**

```
GitHub Actions: evals/run_eval.py ──► AgentCore Runtime ─┬─ supervisor
      │   ▲ answer + spans                               ├─ leave agent  ──► Gateway ──► HR tools Lambda ──► DynamoDB
      │   └──────────────────────────────────────────────┴─ policy agent ──► Knowledge Base (S3 Vectors)
      └──► AgentCore Evaluations ──► scores ──► pass / fail
```

## What it shows

| Question | How |
|---|---|
| Is the answer right? | `Builtin.Correctness` against the expected answer |
| Was the job done? | `Builtin.GoalSuccessRate` against assertions |
| Right agent, right tool? | `ToolSelectionAccuracy`, `ToolParameterAccuracy`, `TrajectoryAnyOrderMatch` |
| Which agent costs what? | One application inference profile per agent, plus tokens and latency per agent in the report and in the runtime log |
| Would we notice a worse prompt? | `eval-bad` runs a deliberately worse supervisor prompt; the gate must catch it |

## No account-level settings

CloudWatch Transaction Search is one switch for the whole account and Region. This POC leaves it alone: the agent
keeps its own OpenTelemetry spans in memory, returns them with the answer when asked, and the runner sends them to the
on-demand Evaluate API. The trade-off: no online evaluation of live traffic, and no traces in the CloudWatch GenAI
Observability page.

## Run

Actions → **deploy poc-10-agentcore-evals lite** → `plan`, `apply`, `eval`, `eval-bad`, `destroy`; then **inventory**.
Results are in the run summary and in the `evaluation-*` artifact.

Tests: `pip install -r agent/requirements.txt pytest && pytest agent/tests evals/tests`

## What the live runs showed

- The Evaluate API accepts these spans for a nested multi-agent trace.
- The trajectory evaluator reads tools in the order they finish, so a specialist's tool comes before the supervisor's call. That is why the any-order matcher is used.
- Tool choice is judged with one agent's spans at a time. With all spans together, the judge calls the supervisor's question redundant.
- The first minimum scores let the bad prompt pass. The values in `evals/thresholds.json` now come from measured runs, but only a few of them.
- Model prices in the report are assumptions (`--price-in`, `--price-out`).

## Learning only

Demo data only: evaluator inference from Mumbai can be processed in other Regions. Production also needs user sign-in,
private networking, Guardrails, a larger test set, human review of the scores, and online evaluation.

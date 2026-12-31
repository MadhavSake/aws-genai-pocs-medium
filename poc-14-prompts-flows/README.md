# POC 14 – Prompt Management + Flows: release a prompt like code

**Status: deployed and tested on 31 December 2026. Version 3: 15/15 messages right in all 5 tries (75/75 answers).**

```
Input ─► Classify ─► Route ─┬─ K7;     ─► Answer  ─► AnswerOut
          (Nova Lite)       ├─ K4;     ─► Handoff ─► HandoffOut
                            └─ default ────────────► OtherOut
```

| Idea | Where |
|---|---|
| Prompts as resources with variables and settings, not strings in code | `prompts/*.txt`, `aws_bedrockagent_prompt` |
| A flow that classifies, branches and answers without Lambda | `lite/main.tf` |
| Data connections carry values, conditional connections choose the branch | `connection` blocks |
| Draft → test → numbered version → alias `prod` → rollback | `ops/flow_ops.py` |

**The trap this POC shows:** a flow version does not freeze a prompt that is referenced without a version.
Edit the draft prompt and "production" changes too. `release` pins every prompt to a numbered version first.

## Run
Actions → **deploy poc-14-prompts-flows lite**
1. `apply` + `test`: deploy and score the draft on 15 messages, five tries each.
2. `test` + `release`: score, freeze, point `prod` at the new version, score `prod`.
3. Change a prompt file, `apply`, `test` + `release` again, then `test` + `rollback`.
4. `destroy`.

## Practice
1. Remove the last line of `classify.txt` or the stop sequence. Which cases break, and why does the condition need an exact word?
2. Add a branch `PAYROLL`. Which four places change?
3. Release twice, edit the draft, and prove that `prod` did not change.
4. Flows or AgentCore? List what this flow cannot do (loops with tools, long memory, own code).

Cost: no fixed cost. Model tokens plus $0.035 per 1,000 node transitions: about two or three US cents per full test (estimate).
Exam topics: prompt versioning and governance, orchestration, routing, release and rollback.

## What the live runs taught
| Finding | Fix |
|---|---|
| Same prompt, temperature 0: 9/10, then 10/10. One complaint was right in only 2 of 5 tries | Every message is asked five times and must be right every time |
| Nova Micro lost complaints even after two prompt fixes | Nova Lite |
| Nova Lite obeyed "reply with the word POLICY" | Neutral codes (K7, K4, K2) instead of guessable names |
| The model wrote the right code and then went on: `K4\n\nThe message` | Codes end with `;`, used as stop sequence (a line break is refused). Nova keeps the `;` in the output |
| Rollback to version 1: 0/75, AccessDenied. The role no longer allowed Nova Micro | `older_model_ids` keeps the models of released versions in the role; tests also check `prod` |

The messages were added while the prompt was being fixed, so 15/15 shows that known problems are solved, not that new messages are always right.

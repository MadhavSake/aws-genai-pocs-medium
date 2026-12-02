# On-call and Incident Runbook – Sahyadri Cloud Labs

*Fictional company used for the aws-genai-pocs RAG demo. Effective 1 April 2026.*

## Rotation

Each platform team runs a **weekly on-call rotation** that hands over every Monday at 10:00 IST. Primary and secondary on-call are always from different teams. Engineers join the rotation after 3 months in the company.

On-call engineers receive an allowance of **₹2,000 per weekday** and **₹4,000 per weekend day or public holiday** they are on call.

## Severity levels

| Severity | Definition | Acknowledge within | Update cadence |
|---|---|---|---|
| SEV1 | Customer-facing outage or data loss | 5 minutes | Every 30 minutes |
| SEV2 | Major feature degraded, workaround exists | 15 minutes | Every 2 hours |
| SEV3 | Minor issue, no customer impact | Next business day | Daily |

## Handling a SEV1

1. Acknowledge the page and open an incident channel named `inc-<date>-<short-name>`.
2. Assign an incident commander (IC). The IC coordinates and does not debug.
3. Post the first customer status update within **20 minutes** of the page.
4. Prefer rollback over a forward fix when a recent deployment is the likely cause.
5. After resolution, keep the channel open for 24 hours.

## Postmortems

Every SEV1 and SEV2 needs a blameless postmortem published within **5 working days**. It lists the timeline, root cause, customer impact and action items with owners and due dates.

## Escalation

If the primary on-call does not acknowledge within the target time, the page escalates to the secondary after 10 minutes, then to the engineering manager after another 10 minutes.

# POC 12 – Multi-agent over A2A, with the user's identity passed all the way

```
user JWT ─► supervisor ─A2A─► leave agent ───┐
                      └─A2A─► expense agent ─┴─MCP─► Gateway ─► Cedar ─► tools Lambda
```

- **Three AgentCore Runtimes**, one code package. `AGENT_ROLE` picks the agent.
- **A2A** (agent to agent): the supervisor sends JSON-RPC `message/send`; each specialist publishes an agent card.
- **MCP** (agent to tool): specialists get their tools from the Gateway.
- **Identity**: the same user token goes through every hop. The runtime role has no tool permission at all,
  so an agent can never do more than its user. Same question, different user, different result.

This is *token pass-through*. A full *on-behalf-of token exchange* (RFC 8693) swaps the user token for a new,
narrower token per hop (audience, scope, `act` claim). Cognito supports
token exchange since November 2026, but this POC does not use it yet.

Run: Actions → **deploy poc-12-multi-agent-a2a lite** → `plan`, `apply`, `test`, `destroy`.

## Practice
1. Remove `Authorization` from the supervisor's `request_header_allowlist`. Where does the chain break?
2. Add a third specialist with one tool. Which files change?
3. Ask the same question as E1001 and E1003 and compare the logs of all three runtimes.
4. Why is pass-through riskier than token exchange? (Hint: what can the expense agent do with the token?)

Cost: pay-per-use only; idle sessions stop after 2 minutes. Data and people are fictional.

# cf_ai_incident_copilot

An on-call incident copilot built on Cloudflare. You describe what you're seeing, it helps you work the problem and keeps the incident timeline for you. When things are stable, a background workflow drafts a blameless postmortem, and nothing is saved until a person approves it.

**Live demo:** https://cf-ai-incident-copilot.yadav-sunny.workers.dev

## How it maps to the assignment

| Requirement             | What this project uses                                                                                                                                                   | Where                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| LLM                     | Llama 3.3 70B (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) on Workers AI                                                                                                 | `MODEL` in `src/server.ts`               |
| Workflow / coordination | Agent (Durable Object) per incident, plus a Cloudflare Workflow for analyze → draft → human review → publish                                                             | `IncidentAgent`, `InvestigationWorkflow` |
| User input              | Chat UI over WebSocket (`useAgent` + `useAgentChat`)                                                                                                                     | `src/app.tsx`                            |
| Memory / state          | Messages persisted in the agent's SQLite; incident state (timeline, severity, rolling summary, investigation) synced live to the UI; approved postmortems in a SQL table | `IncidentState`, `postmortems` table     |

## Architecture

```mermaid
flowchart LR
  UI[Browser: chat + incident record] <-- WebSocket --> A[IncidentAgent<br/>one Durable Object per incident]
  A -- stream --> LLM[Workers AI<br/>Llama 3.3]
  A -- runWorkflow --> W[InvestigationWorkflow]
  W -- analyze, draft --> LLM
  W -- waitForApproval --> A
  UI -- approve / reject --> A
  A -- approveWorkflow / rejectWorkflow --> W
  W -- publishPostmortem RPC --> A
```

## Design decisions

**One Durable Object per incident.** Each incident is addressed by name (`?incident=<id>`), so every chat turn, tool call, and workflow callback for that incident lands on the same single-threaded instance. That gives one writer per incident without a lock or lease. Reloading the page reconnects to the same incident and the same conversation. If the tab closes mid-reply, the turn keeps running on the server and the reply is there when the incident is reopened.

**The chat agent stays fast; slow work goes to a Workflow.** Drafting a postmortem takes two model calls and then an open-ended wait for a human. Doing that inside a chat turn would block the conversation. The Workflow runs each model call as its own durable step with retries, so a failed call is retried alone and finished steps are not re-run. The wait for approval costs nothing while it waits.

**A human approves before anything is saved.** The model drafts; a person approves or rejects with notes. Rejection feedback is passed into the next draft. The agent is told it cannot run commands or change systems and must not claim an action happened unless the responder said so.

**Idempotent publish.** The publish step can be retried, so `publishPostmortem` uses `INSERT OR IGNORE` keyed on the workflow instance ID and skips the timeline entry if that instance is already published.

**Token-budgeted context window.** Long incidents produce long chats. The model sees a rolling summary of older turns plus recent turns verbatim. When the unsummarized tail exceeds the budget, the oldest part is folded into the summary down to half the budget, so compaction runs once every several turns rather than on every turn. The logic is a pure function (`src/context.ts`) with unit tests. Token counts are a length-based estimate, not a tokenizer.

**State is written before the workflow starts.** The agent generates the workflow instance ID itself and records `running` before calling `runWorkflow`, so the workflow's first update can't be overwritten by a late write from the agent.

## Run locally

```bash
npm install
npx wrangler login
npx wrangler types
npm run dev
```

Open the local URL, click **Use a sample alert**, and send it. Then try:

1. "I rolled back to v2.30, latency is recovering." → added to the timeline
2. "It's stable now, write up the postmortem." → workflow starts
3. Reject the draft with a note, draft again, then approve

Note: Workers AI calls go to Cloudflare even in local dev, so you need to be logged in.

## Deploy

```bash
npm run deploy
```

## Tests

```bash
npm test
```

## Limitations

- Token counts are estimated from text length.
- Latency is not instrumented.
- There is no authentication: anyone with an incident URL can open it. A real deployment would put Cloudflare Access in front.
- Sample incidents are made up.

## AI assistance

Built with AI coding assistance. Prompts are in [PROMPTS.md](./PROMPTS.md).

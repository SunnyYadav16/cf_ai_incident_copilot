# Prompts

AI-assisted coding was used on this project. This file records the prompts I used, in order, and what I changed in the output.

## 1. Planning (Claude, claude.ai)

**Prompt:**
> We plan to fast track candidates who complete an assignment to build a type of [AI-powered application](https://agents.cloudflare.com/) on Cloudflare. An AI-powered application should include the following components:
>
> * LLM (recommend using Llama 3.3 on Workers AI), or an external LLM of your choice
> * Workflow / coordination (recommend using Workflows, Workers or Durable Objects)
> * User input via chat or voice (recommend using Pages or Realtime)
> * Memory or state
>
> Find additional documentation - https://developers.cloudflare.com/agents/
> Note: AI-assisted coding is encouraged, but you have to submit prompt history.
>
> This is what i submitted last time - https://github.com/SunnyYadav16/cf_ai_study_assistant

**Outcome:** Review of the previous submission: no PROMPTS.md, the README contradicted itself on the model and the storage, only 3 commits, and a generic idea. Suggested direction: an incident copilot built on the Agents SDK, with a Workflow for postmortem drafting and human approval.

**What I changed / decided:** Went with the incident copilot as proposed instead of rebuilding the study assistant.

## 2. Initial implementation (Claude, claude.ai)

**Prompt:**
> lets start working on it right now

**Outcome:** First draft of `src/server.ts`, `src/context.ts`, `src/app.tsx`, `src/incident.css`, `tests/context.test.ts`, `wrangler.jsonc`, `README.md`, and a template for this file. Only the context-window logic in `src/context.ts` was run at this point (checked under Node). The rest had not been compiled.

**What I changed / decided:** Used the draft as the starting point. Changes are recorded in the sections below.

## 3. Scaffolding error (Claude, claude.ai)

**Prompt:**
> `ERROR Error: Project names must only contain lowercase characters, numbers, and dashes.`

**Outcome:** create-cloudflare uses the folder name as the project name and rejects underscores. Fix: scaffold as `cf-ai-incident-copilot`, then rename the folder to `cf_ai_incident_copilot`. The GitHub repo keeps underscores (`cf_ai_` prefix), and the Worker name keeps dashes.

**What I changed / decided:** Applied the fix as given.

## 4. Merge wrangler config (Claude Code)

**Prompt:**
> Merge my wrangler.jsonc into the starter's: the AI binding, IncidentAgent, the workflow, and the migration. Remove the starter's own chat class before your first deploy, so the migration stays clean.
>
> [wrangler.jsonc snippet from step 2: AI binding, IncidentAgent DO, investigation-workflow, migration v1 = IncidentAgent]

**Outcome:** Merged into the starter's `wrangler.jsonc`: compatibility date `2026-11-30`, `keep_names`, the `IncidentAgent` binding, and the `investigation-workflow` binding. Kept the starter's `ai.remote`, `assets.directory`, the `/oauth/*` route that runs the worker first, and `upload_source_maps`. Ran `wrangler types`, did a build, and ran `wrangler deploy --dry-run` to check the bindings.

**What I changed / rejected:**
- Rejected the clean `v1` migration from the prompt. The starter had already been deployed with `v1 = ChatAgent`, so reusing tag `v1` would not apply. I chose a `v2` migration: `new_sqlite_classes: [IncidentAgent]`, `deleted_classes: [ChatAgent]`. This deletes the starter's demo chat storage. The other option was `wrangler delete` plus a clean `v1`, which I rejected because it takes the whole worker down.
- `ChatAgent` had already been removed from `src/server.ts` in step 2, so nothing else needed to change.
- `tsc --noEmit` found type errors in `src/server.ts`: the RPC result type at line 430, and `instanceId` missing on `InvestigationWorkflow` at lines 439, 459 and 470. They were flagged, not fixed in this step.

## 5. Commit history (Claude Code)

**Prompt:**
> Before you submit
>
> Commit as you go. Make small commits like "skeleton deployed," "chat working," "workflow + approval," and "tests."
>

**Outcome:** Claude proposed splitting the uncommitted work into four commits that each build: context helpers + tests, then server + config together, then UI, then README. After that, commit at each working milestone.

**What I changed / rejected:**
- Made the four commits as proposed.
- Rejected backfilling milestone names like "skeleton deployed" or "chat working". At this point my app had not been deployed and the type errors from step 4 were still open, so those names would not be true.

## 6. Debugging: chat gives no reply (Claude Code)

**Prompt:**
> there is no  Draft postmortem to click and no response for the request. The responses are coming empty for any kind of requests

(Confirmed that I had resent a message while Claude watched the live logs with `wrangler tail`.)

**Outcome:** Root cause found and fixed.
- `wrangler tail` showed the request succeeding with no exception and no logs. Claude reproduced it locally with `vite dev` and Playwright, then logged `streamText` steps. Every step ended in `tool-error`, and the tool arguments were doubled: `{"kind": "{"kind": "action"action"…`. After 5 failed steps the stream stopped with no text.
- A temporary log in `node_modules` showed that Workers AI sends each tool-call fragment twice in one chunk, as top-level `tool_calls` and as `choices[0].delta.tool_calls`. `workers-ai-provider` 3.3.1 emits both copies. The log was reverted.
- Fix in `src/server.ts`: wrap the chat model with the AI SDK's built-in `simulateStreamingMiddleware`. It makes one non-streaming call and replays it as a stream. The provider's non-streaming path reads only one tool-call source.
- The step limit went from 5 to 10, because Llama makes one tool call per step and the sample alert alone needs five.
- An `onError` log was added so stream errors stop failing silently.
- Verified locally: the sample alert now fills the timeline, sets SEV2 and the title, gives a text reply, and shows "Draft postmortem".

**What I changed / rejected:**
- Rejected upgrading to `workers-ai-provider` 4.0.1. It has the same duplicate handling and needs `ai@7`, which is a major migration.
- Rejected swapping back to the starter's model (`@cf/moonshotai/kimi-k2.7-code`). Workers AI returned `5028`: deprecated on 2026-11-20.
- Rejected patching the provider with `patch-package`, because the middleware fix needs no new dependency. The trade-off is that replies now appear all at once instead of token by token.
- Lowered `compatibility_date` from `2026-11-30` to `2026-07-28`. Local `vite dev` refused to start with the newer date, because `2026-07-28` is the newest date the local runtime supports.
- Committed the fix as "Fix silent chat failure: duplicated streamed tool calls from Workers AI" and deployed it.

## 7. Workflow type errors (Claude Code)

**Prompt:**
> fix the tsc errors in the workflow

**Outcome:** Two fixes in `InvestigationWorkflow` in `src/server.ts`. `tsc` now reports no errors in `src/server.ts`. The only error left is that `vitest` is not installed, which `src/context.test.ts` needs.
- `this.instanceId` → `this.workflowId`, in 3 places. `AgentWorkflow` has no `instanceId`, so this was a runtime bug as well as a type error. The workflow wrote state with an `undefined` instance ID and called `publishPostmortem(undefined, …)`, which would have broken approval.
- In the `load-incident` step, the snapshot is now annotated as `IncidentSnapshot`. The return value of `this.agent.getSnapshot()` over RPC carries a `Disposable` wrapper that `step.do` cannot serialize, and the annotation drops it.
- Verified locally with `vite dev` and Playwright: sample alert → Draft postmortem → "Approve and save" appeared → approved → "Saved. Approved by test-reviewer", with the approval entry added to the timeline. Reject and redraft was not tested.

**What I changed / rejected:**
- Asked Claude to amend the fix into the previous commit instead of making a new one: `git commit --amend --no-edit`. This was safe because the repo has no remote yet. The commit message still describes only the chat fix.
- Deployed with `npm run deploy` (version `50a3e810`).
- Left for later:
  - The postmortem draft displays as raw Markdown.
  - Its timeline uses the times the entries were recorded instead of the times of the events themselves.

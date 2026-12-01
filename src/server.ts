import { AIChatAgent } from "@cloudflare/ai-chat";
import { callable, routeAgentRequest } from "agents";
import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowEvent, AgentWorkflowStep } from "agents/workflows";
import { createWorkersAI } from "workers-ai-provider";
import {
  convertToModelMessages,
  generateText,
  pruneMessages,
  simulateStreamingMiddleware,
  stepCountIs,
  streamText,
  tool,
  wrapLanguageModel
} from "ai";
import { z } from "zod";
import { messageText, planCompaction, renderTranscript } from "./context";

// One place to change the model. Check the Workers AI catalog that this ID supports
// function calling; if tool calls misbehave, swap the model here.
export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

const CONTEXT_BUDGET_TOKENS = 6000;
const KEEP_RECENT_MESSAGES = 8;

export type Severity = "SEV1" | "SEV2" | "SEV3" | "SEV4";
export type TimelineKind = "symptom" | "action" | "finding" | "decision";
export type TimelineEntry = { at: string; kind: TimelineKind; note: string };

export type InvestigationStatus =
  | "running"
  | "awaiting-approval"
  | "published"
  | "rejected"
  | "failed";

export type Investigation = {
  instanceId: string;
  status: InvestigationStatus;
  step?: string;
  draft?: string;
  feedback?: string;
  error?: string;
  approvedBy?: string;
};

export type IncidentState = {
  title: string;
  severity: Severity | null;
  timeline: TimelineEntry[];
  summary: string; // rolling summary of messages before summarizedThrough
  summarizedThrough: number;
  investigation: Investigation | null;
};

export type IncidentSnapshot = {
  title: string;
  severity: Severity | null;
  timeline: TimelineEntry[];
  summary: string;
  transcript: string;
};

// ---------------------------------------------------------------------------
// The agent. One instance per incident, addressed by name (the incident ID).
// A Durable Object processes one event at a time, so every write to this
// incident's state goes through a single writer. No lease or lock needed.
// ---------------------------------------------------------------------------
export class IncidentAgent extends AIChatAgent<Env, IncidentState> {
  initialState: IncidentState = {
    title: "Untitled incident",
    severity: null,
    timeline: [],
    summary: "",
    summarizedThrough: 0,
    investigation: null
  };

  async onChatMessage() {
    const workersai = createWorkersAI({ binding: this.env.AI });

    // Chat history was cleared: drop the summary that described it.
    if (this.state.summarizedThrough > this.messages.length) {
      this.setState({ ...this.state, summary: "", summarizedThrough: 0 });
    }

    await this.compactIfNeeded();

    const recent = this.messages.slice(this.state.summarizedThrough);

    const result = streamText({
      // Workers AI streams each tool-call fragment twice (top-level tool_calls and
      // choices[0].delta.tool_calls) and workers-ai-provider 3.x/4.0 emits both, so
      // streamed tool arguments arrive as invalid JSON. Generate non-streamed and
      // replay as a stream instead.
      // ponytail: replies arrive whole, not token by token; drop the middleware once
      // the provider dedupes streamed tool calls.
      model: wrapLanguageModel({
        model: workersai(MODEL),
        middleware: simulateStreamingMiddleware()
      }),
      system: this.systemPrompt(),
      messages: pruneMessages({
        messages: await convertToModelMessages(recent),
        toolCalls: "before-last-2-messages"
      }),
      tools: this.tools(),
      // Llama makes one tool call per step; leave room for several calls plus the reply.
      stopWhen: stepCountIs(10),
      // Without this, model and tool errors vanish: the UI shows no reply and
      // nothing is logged.
      onError: ({ error }) => console.error("chat stream error", error)
    });

    return result.toUIMessageStreamResponse();
  }

  // Fold old turns into the rolling summary once the unsummarized tail is over
  // budget. Runs before the model call, only on the turns that need it.
  private async compactIfNeeded() {
    const plan = planCompaction(
      this.messages.map(messageText),
      this.state.summarizedThrough,
      { budgetTokens: CONTEXT_BUDGET_TOKENS, keepRecent: KEEP_RECENT_MESSAGES }
    );
    if (!plan) return;

    const workersai = createWorkersAI({ binding: this.env.AI });
    const chunk = renderTranscript(
      this.messages.slice(this.state.summarizedThrough, plan.foldUntil)
    );

    const { text } = await generateText({
      model: workersai(MODEL),
      system:
        "You maintain a running summary of an incident-response chat. " +
        "Merge the new transcript into the existing summary. Keep facts, " +
        "timestamps, error messages, hypotheses (marked as hypotheses), actions " +
        "taken, and open questions. Drop pleasantries. Under 250 words.",
      prompt:
        `Existing summary:\n${this.state.summary || "(none)"}\n\n` +
        `New transcript:\n${chunk}`
    });

    if (!text.trim()) return; // keep the old window rather than lose context
    this.setState({
      ...this.state,
      summary: text.trim(),
      summarizedThrough: plan.foldUntil
    });
  }

  private systemPrompt(): string {
    const s = this.state;
    const timeline = s.timeline.length
      ? s.timeline
          .slice(-15)
          .map((e) => `- ${e.at} [${e.kind}] ${e.note}`)
          .join("\n")
      : "(empty)";

    return [
      "You are an incident copilot helping an on-call engineer stabilize a production issue, keep an accurate record, and hand off cleanly.",
      "",
      "Rules:",
      "- Ask for the specific signal (exact error text, which graph moved, recent deploys or config changes) before suggesting a cause. Label guesses as hypotheses.",
      "- When the responder reports a symptom, an action they took, a finding, or a decision, record it with recordTimeline. Record what they said, not what you suspect.",
      "- Set severity only when the responder states it or confirms your suggestion.",
      "- Call startInvestigation only when the responder asks for a postmortem, write-up, or investigation.",
      "- You cannot run commands or change any system. Never say an action happened unless the responder said so.",
      "- Keep replies short. Lead with the next concrete step.",
      "",
      `Incident: ${s.title} | Severity: ${s.severity ?? "not set"}`,
      `Timeline (latest 15):\n${timeline}`,
      s.summary ? `Summary of earlier conversation:\n${s.summary}` : ""
    ]
      .filter(Boolean)
      .join("\n");
  }

  private tools() {
    return {
      recordTimeline: tool({
        description:
          "Add an entry to the incident timeline when the responder reports a symptom, an action they took, a finding, or a decision.",
        inputSchema: z.object({
          kind: z.enum(["symptom", "action", "finding", "decision"]),
          note: z.string().min(1).max(300)
        }),
        execute: async ({ kind, note }) => {
          const entry: TimelineEntry = {
            at: new Date().toISOString(),
            kind,
            note
          };
          this.setState({
            ...this.state,
            timeline: [...this.state.timeline, entry]
          });
          return { recorded: true, entries: this.state.timeline.length };
        }
      }),

      setIncidentDetails: tool({
        description:
          "Set the incident title and/or severity. Only use a severity the responder stated or confirmed.",
        inputSchema: z.object({
          title: z.string().min(3).max(120).optional(),
          severity: z.enum(["SEV1", "SEV2", "SEV3", "SEV4"]).optional()
        }),
        execute: async ({ title, severity }) => {
          this.setState({
            ...this.state,
            title: title ?? this.state.title,
            severity: severity ?? this.state.severity
          });
          return { title: this.state.title, severity: this.state.severity };
        }
      }),

      startInvestigation: tool({
        description:
          "Start a background investigation that analyzes the incident and drafts a postmortem for human review. Only call when the responder asks for it.",
        inputSchema: z.object({
          focus: z
            .string()
            .max(200)
            .optional()
            .describe("Anything the responder wants the write-up to focus on")
        }),
        execute: async ({ focus }) => this.launchInvestigation(focus)
      })
    };
  }

  // Shared by the chat tool and the UI button.
  private async launchInvestigation(focus?: string) {
    const current = this.state.investigation;
    if (
      current &&
      (current.status === "running" || current.status === "awaiting-approval")
    ) {
      return {
        started: false,
        reason: `An investigation is already ${current.status}.`
      };
    }
    if (this.state.timeline.length === 0) {
      return {
        started: false,
        reason: "The timeline is empty. Record what happened first."
      };
    }

    // Write state BEFORE starting the workflow, using our own instance ID, so the
    // workflow's first state update can never be overwritten by this one.
    const instanceId = crypto.randomUUID();
    const previousFeedback =
      current?.status === "rejected" ? current.feedback : undefined;

    this.setState({
      ...this.state,
      investigation: { instanceId, status: "running", step: "starting" }
    });

    try {
      await this.runWorkflow(
        "INVESTIGATION_WORKFLOW",
        { focus, previousFeedback },
        { id: instanceId }
      );
    } catch (err) {
      this.setState({
        ...this.state,
        investigation: {
          instanceId,
          status: "failed",
          error: err instanceof Error ? err.message : String(err)
        }
      });
      return { started: false, reason: "The investigation could not start." };
    }
    return { started: true, instanceId };
  }

  // ---- Called from the UI -------------------------------------------------

  @callable()
  async startInvestigationFromUI(focus?: string) {
    return this.launchInvestigation(focus);
  }

  @callable()
  async approvePostmortem(approvedBy: string) {
    const inv = this.state.investigation;
    if (!inv || inv.status !== "awaiting-approval") {
      throw new Error("No draft is waiting for review.");
    }
    await this.approveWorkflow(inv.instanceId, {
      reason: "Approved in the incident UI",
      metadata: { approvedBy: approvedBy.trim() || "on-call" }
    });
    return { approved: true };
  }

  @callable()
  async rejectPostmortem(feedback: string) {
    const inv = this.state.investigation;
    if (!inv || inv.status !== "awaiting-approval") {
      throw new Error("No draft is waiting for review.");
    }
    const reason = feedback.trim() || "Rejected without notes";
    this.setState({
      ...this.state,
      investigation: { ...inv, status: "rejected", feedback: reason }
    });
    await this.rejectWorkflow(inv.instanceId, { reason });
    return { rejected: true };
  }

  // ---- Called by the workflow over RPC ------------------------------------

  async getSnapshot(): Promise<IncidentSnapshot> {
    const s = this.state;
    const transcript = renderTranscript(
      this.messages.slice(s.summarizedThrough)
    );
    return {
      title: s.title,
      severity: s.severity,
      timeline: s.timeline,
      summary: s.summary,
      transcript: transcript.slice(-12000)
    };
  }

  // Idempotent: a retried workflow step must not publish twice or add a second
  // timeline entry.
  async publishPostmortem(
    instanceId: string,
    draft: string,
    approvedBy: string
  ) {
    const approvedAt = new Date().toISOString();
    this.sql`CREATE TABLE IF NOT EXISTS postmortems (
      instance_id TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      approved_by TEXT NOT NULL,
      approved_at TEXT NOT NULL
    )`;
    this
      .sql`INSERT OR IGNORE INTO postmortems (instance_id, body, approved_by, approved_at)
      VALUES (${instanceId}, ${draft}, ${approvedBy}, ${approvedAt})`;

    const inv = this.state.investigation;
    if (inv?.instanceId === instanceId && inv.status === "published") return;

    this.setState({
      ...this.state,
      investigation: {
        instanceId,
        status: "published",
        draft,
        approvedBy
      },
      timeline: [
        ...this.state.timeline,
        {
          at: approvedAt,
          kind: "decision",
          note: `Postmortem approved by ${approvedBy}`
        }
      ]
    });
  }

  // ---- Workflow lifecycle callbacks ---------------------------------------

  async onWorkflowProgress(
    _workflowName: string,
    instanceId: string,
    progress: unknown
  ) {
    const inv = this.state.investigation;
    const step = (progress as { step?: string })?.step;
    if (inv?.instanceId === instanceId && inv.status === "running" && step) {
      this.setState({ ...this.state, investigation: { ...inv, step } });
    }
  }

  async onWorkflowError(
    _workflowName: string,
    instanceId: string,
    error: string
  ) {
    const inv = this.state.investigation;
    if (inv?.instanceId === instanceId && inv.status !== "rejected") {
      this.setState({
        ...this.state,
        investigation: { ...inv, status: "failed", error }
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Investigation workflow: analyze -> draft -> wait for a human -> publish.
// Each model call is its own durable step with retries, so a flaky call is
// retried on its own and finished steps are never re-run.
// ---------------------------------------------------------------------------
type InvestigationParams = { focus?: string; previousFeedback?: string };

const RETRY = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "2 minutes"
} as const;

export class InvestigationWorkflow extends AgentWorkflow<
  IncidentAgent,
  InvestigationParams
> {
  async run(
    event: AgentWorkflowEvent<InvestigationParams>,
    step: AgentWorkflowStep
  ) {
    const { focus, previousFeedback } = event.payload;

    const snapshot = await step.do(
      "load-incident",
      async (): Promise<IncidentSnapshot> => {
        // Annotate to drop the RPC stub's Disposable wrapper, which step.do
        // cannot serialize.
        const s: IncidentSnapshot = await this.agent.getSnapshot();
        return s;
      }
    );

    await this.reportProgress({ step: "analyzing", status: "running" });
    const analysis = await step.do("analyze", RETRY, async () =>
      this.complete(
        "You analyze production incidents. Using only the provided record, list: " +
          "1) what users experienced, 2) the sequence of events, 3) the most likely " +
          "cause, clearly marked as a hypothesis when the record does not confirm it, " +
          "4) what is still unknown. Do not invent facts.",
        incidentRecord(snapshot) +
          (focus ? `\n\nResponder focus: ${focus}` : "")
      )
    );

    await this.reportProgress({ step: "drafting", status: "running" });
    const draft = await step.do("draft-postmortem", RETRY, async () =>
      this.complete(
        "Write a blameless postmortem in Markdown with these sections: Summary, " +
          "Impact, Timeline, Root cause, What went well, What went poorly, Action " +
          "items (each with an owner placeholder). Use only facts from the record " +
          "and the analysis. Mark anything unconfirmed as unconfirmed.",
        `${incidentRecord(snapshot)}\n\nAnalysis:\n${analysis}` +
          (previousFeedback
            ? `\n\nA reviewer rejected the previous draft with this feedback. Address it:\n${previousFeedback}`
            : "")
      )
    );

    await step.mergeAgentState({
      investigation: {
        instanceId: this.workflowId,
        status: "awaiting-approval",
        step: "waiting for review",
        draft
      }
    });

    let approval: { approvedBy?: string } | null | undefined;
    try {
      approval = await this.waitForApproval<{ approvedBy?: string }>(step, {
        timeout: "24 hours"
      });
    } catch {
      // Rejected. The agent already stored the reviewer's feedback.
      return { published: false };
    }

    if (!approval) {
      await step.mergeAgentState({
        investigation: {
          instanceId: this.workflowId,
          status: "rejected",
          draft,
          feedback: "No review within 24 hours."
        }
      });
      return { published: false };
    }

    const approvedBy = approval.approvedBy ?? "on-call";
    await step.do("publish", async () =>
      this.agent.publishPostmortem(this.workflowId, draft, approvedBy)
    );

    await step.reportComplete({ published: true });
    return { published: true };
  }

  private async complete(system: string, prompt: string): Promise<string> {
    const workersai = createWorkersAI({ binding: this.env.AI });
    const { text } = await generateText({
      model: workersai(MODEL),
      system,
      prompt
    });
    if (!text.trim()) throw new Error("Model returned an empty response");
    return text.trim();
  }
}

function incidentRecord(s: IncidentSnapshot): string {
  const timeline = s.timeline
    .map((e) => `- ${e.at} [${e.kind}] ${e.note}`)
    .join("\n");
  return [
    `Incident: ${s.title}`,
    `Severity: ${s.severity ?? "not set"}`,
    `Timeline:\n${timeline || "(empty)"}`,
    s.summary ? `Earlier conversation summary:\n${s.summary}` : "",
    `Recent conversation:\n${s.transcript}`
  ]
    .filter(Boolean)
    .join("\n\n");
}

export default {
  async fetch(request: Request, env: Env) {
    return (
      (await routeAgentRequest(request, env)) ||
      new Response("Not found", { status: 404 })
    );
  }
} satisfies ExportedHandler<Env>;

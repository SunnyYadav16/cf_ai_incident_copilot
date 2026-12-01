import { useEffect, useRef, useState } from "react";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import type { IncidentState, TimelineEntry } from "./server";
import "./incident.css";

const SAMPLE_ALERT = `Paged at 02:14 UTC: checkout-api p99 latency 4.8s (normal ~300ms), 5xx rate 7%.
Grafana shows DB connection pool at 100% on orders-db since 02:09.
We deployed checkout-api v2.31 at 02:05. Severity looks like SEV2 to me.`;

function incidentIdFromUrl(): string {
  const params = new URLSearchParams(window.location.search);
  let id = params.get("incident");
  if (!id) {
    id = `inc-${new Date().toISOString().slice(0, 10)}-${crypto
      .randomUUID()
      .slice(0, 6)}`;
    window.history.replaceState(null, "", `?incident=${id}`);
  }
  return id;
}

function openNewIncident() {
  window.location.search = ""; // reload; incidentIdFromUrl() makes a fresh ID
}

export default function App() {
  const [incidentId] = useState(incidentIdFromUrl);
  const [record, setRecord] = useState<IncidentState | null>(null);

  const agent = useAgent<IncidentState>({
    agent: "IncidentAgent",
    name: incidentId,
    onStateUpdate: (state) => setRecord(state)
  });

  const { messages, sendMessage, status, stop } = useAgentChat({ agent });
  const [draftText, setDraftText] = useState("");
  const busy = status === "submitted" || status === "streaming";

  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages]);

  const severity = record?.severity ?? null;

  function send() {
    const text = draftText.trim();
    if (!text || busy) return;
    sendMessage({ text });
    setDraftText("");
  }

  return (
    <div className="shell" data-severity={severity ?? "none"}>
      <header className="topbar">
        <span className="sev-pill">{severity ?? "No severity"}</span>
        <h1 className="incident-title">
          {record?.title ?? "Loading incident"}
        </h1>
        <span className="incident-id">{incidentId}</span>
        <button className="btn quiet" onClick={openNewIncident}>
          New incident
        </button>
      </header>

      <main className="layout">
        <section className="chat" aria-label="Conversation">
          <div className="messages">
            {messages.length === 0 && (
              <div className="empty">
                <p>
                  Describe what you're seeing: the alert, the graph that moved,
                  anything that changed recently.
                </p>
                <button
                  className="btn quiet"
                  onClick={() => setDraftText(SAMPLE_ALERT)}
                >
                  Use a sample alert
                </button>
              </div>
            )}

            {messages.map((msg) => (
              <article key={msg.id} className={`msg ${msg.role}`}>
                {msg.parts.map((part, i) => {
                  if (part.type === "text") {
                    return (
                      <p key={i} className="msg-text">
                        {part.text}
                      </p>
                    );
                  }
                  if (
                    part.type.startsWith("tool-") &&
                    "state" in part &&
                    part.state === "output-available"
                  ) {
                    return (
                      <p key={i} className="tool-note">
                        {toolLabel(part.type.slice(5))}
                      </p>
                    );
                  }
                  return null;
                })}
              </article>
            ))}
            <div ref={endRef} />
          </div>

          <div className="composer">
            <textarea
              value={draftText}
              onChange={(e) => setDraftText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              placeholder="What's happening? Enter to send, Shift+Enter for a new line"
              rows={3}
              aria-label="Message"
            />
            {busy ? (
              <button className="btn" onClick={() => stop()}>
                Stop
              </button>
            ) : (
              <button
                className="btn primary"
                onClick={send}
                disabled={!draftText.trim()}
              >
                Send
              </button>
            )}
          </div>
        </section>

        <aside className="record" aria-label="Incident record">
          <Timeline entries={record?.timeline ?? []} />
          <InvestigationPanel
            record={record}
            onStart={() => agent.call("startInvestigationFromUI", [])}
            onApprove={(name) => agent.call("approvePostmortem", [name])}
            onReject={(feedback) => agent.call("rejectPostmortem", [feedback])}
          />
        </aside>
      </main>
    </div>
  );
}

function toolLabel(name: string): string {
  if (name === "recordTimeline") return "Added to timeline";
  if (name === "setIncidentDetails") return "Updated incident details";
  if (name === "startInvestigation") return "Started investigation";
  return `Ran ${name}`;
}

function Timeline({ entries }: { entries: TimelineEntry[] }) {
  return (
    <section className="panel">
      <h2>Timeline</h2>
      {entries.length === 0 ? (
        <p className="muted">
          Nothing recorded yet. Symptoms, actions, and decisions you mention in
          chat show up here.
        </p>
      ) : (
        <ol className="timeline">
          {entries.map((e, i) => (
            <li key={i} className={`tl-${e.kind}`}>
              <time dateTime={e.at}>
                {new Date(e.at).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit"
                })}
              </time>
              <span className="tl-kind">{e.kind}</span>
              <span className="tl-note">{e.note}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function InvestigationPanel({
  record,
  onStart,
  onApprove,
  onReject
}: {
  record: IncidentState | null;
  onStart: () => Promise<unknown>;
  onApprove: (name: string) => Promise<unknown>;
  onReject: (feedback: string) => Promise<unknown>;
}) {
  const [reviewer, setReviewer] = useState("");
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState<string | null>(null);
  const inv = record?.investigation ?? null;
  const canStart =
    !!record &&
    record.timeline.length > 0 &&
    (!inv || ["published", "rejected", "failed"].includes(inv.status));

  async function run(action: () => Promise<unknown>) {
    setError(null);
    try {
      const result = (await action()) as { started?: boolean; reason?: string };
      if (result && result.started === false && result.reason) {
        setError(result.reason);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <section className="panel">
      <h2>Postmortem</h2>

      {!inv && (
        <p className="muted">
          When the incident is stable, draft a postmortem from the timeline and
          conversation. You review it before it's saved.
        </p>
      )}

      {inv?.status === "running" && (
        <p className="status">Working: {inv.step ?? "starting"}</p>
      )}
      {inv?.status === "failed" && (
        <p className="status bad">
          Draft failed: {inv.error ?? "unknown error"}
        </p>
      )}
      {inv?.status === "rejected" && (
        <p className="status">
          Draft rejected: {inv.feedback}. The next draft will address this.
        </p>
      )}
      {inv?.status === "published" && (
        <p className="status good">Saved. Approved by {inv.approvedBy}.</p>
      )}

      {inv?.draft && <div className="draft">{inv.draft}</div>}

      {inv?.status === "awaiting-approval" && (
        <div className="review">
          <label>
            Your name
            <input
              value={reviewer}
              onChange={(e) => setReviewer(e.target.value)}
              placeholder="on-call"
            />
          </label>
          <button
            className="btn primary"
            onClick={() => run(() => onApprove(reviewer))}
          >
            Approve and save
          </button>
          <label>
            What needs to change?
            <textarea
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
              rows={2}
            />
          </label>
          <button
            className="btn"
            disabled={!feedback.trim()}
            onClick={() => run(() => onReject(feedback))}
          >
            Reject draft
          </button>
        </div>
      )}

      {canStart && (
        <button className="btn primary" onClick={() => run(onStart)}>
          {inv?.status === "rejected" ? "Draft again" : "Draft postmortem"}
        </button>
      )}

      {error && <p className="status bad">{error}</p>}
    </section>
  );
}

// Context-window planning for long incident chats.
//
// Rule: the model sees [summary of messages 0..summarizedThrough) + every message
// after that. When the unsummarized tail grows past the budget, fold the oldest part
// into the summary and keep the newest turns verbatim. Folding down to HALF the
// budget (not just under it) gives headroom, so compaction runs once every several
// turns instead of on every turn.
//
// Kept free of Workers imports so it can be unit tested in plain Node.

export type MinimalPart = { type: string; text?: string; output?: unknown };
export type MinimalMessage = { role: string; parts: MinimalPart[] };

export type CompactionOptions = {
    budgetTokens: number;
    keepRecent: number;
};

export type CompactionPlan = {
    foldUntil: number; // messages [summarizedThrough, foldUntil) go into the summary
    tailTokensBefore: number;
};

// Rough estimate (about 4 characters per token for English). Good enough to decide
// when to compact. It is not a real tokenizer count.
export function estimateTokens(text: string): number {
    return Math.ceil(text.length / 4);
}

export function messageText(message: MinimalMessage): string {
    return message.parts
        .map((part) => {
            if (part.type === "text") return part.text ?? "";
            if (part.type.startsWith("tool-") && part.output !== undefined) {
                return `[${part.type.slice(5)} -> ${JSON.stringify(part.output)}]`;
            }
            return "";
        })
        .filter(Boolean)
        .join(" ");
}

export function renderTranscript(messages: MinimalMessage[]): string {
    return messages
        .map((m) => `${m.role.toUpperCase()}: ${messageText(m)}`)
        .join("\n\n");
}

export function planCompaction(
    texts: string[],
    summarizedThrough: number,
    { budgetTokens, keepRecent }: CompactionOptions,
): CompactionPlan | null {
    const start = Math.min(Math.max(summarizedThrough, 0), texts.length);
    const tokens = texts.map(estimateTokens);
    const tailTokens = tokens.slice(start).reduce((sum, t) => sum + t, 0);

    if (tailTokens <= budgetTokens) return null;

    // Walk back from the newest message. Always keep `keepRecent` messages, then keep
    // adding older ones while the kept set fits in half the budget.
    const target = Math.floor(budgetTokens / 2);
    let kept = 0;
    let keptTokens = 0;
    for (let i = texts.length - 1; i >= start; i--) {
        const fits = keptTokens + tokens[i] <= target;
        if (kept < keepRecent || fits) {
            kept++;
            keptTokens += tokens[i];
        } else {
            break;
        }
    }

    const foldUntil = texts.length - kept;
    if (foldUntil <= start) return null; // nothing old enough to fold
    return { foldUntil, tailTokensBefore: tailTokens };
}

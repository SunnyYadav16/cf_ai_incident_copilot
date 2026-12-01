import { describe, expect, it } from "vitest";
import { estimateTokens, messageText, planCompaction } from "../src/context";

const opts = { budgetTokens: 100, keepRecent: 2 };
const msg = (tokens: number) => "x".repeat(tokens * 4); // 4 chars ~ 1 token

describe("planCompaction", () => {
    it("does nothing while the tail fits the budget", () => {
        expect(planCompaction([msg(30), msg(30), msg(30)], 0, opts)).toBeNull();
    });

    it("folds old messages and keeps the newest ones once over budget", () => {
        const texts = [msg(40), msg(40), msg(40), msg(20), msg(20)];
        const plan = planCompaction(texts, 0, opts);
        expect(plan).not.toBeNull();
        // keeps the last two (40 tokens), which fits in half the budget
        expect(plan!.foldUntil).toBe(3);
    });

    it("always keeps keepRecent messages even when they are large", () => {
        const texts = [msg(10), msg(80), msg(80)];
        const plan = planCompaction(texts, 0, opts);
        expect(plan!.foldUntil).toBe(1);
    });

    it("only counts messages after summarizedThrough", () => {
        const texts = [msg(500), msg(30), msg(30)];
        expect(planCompaction(texts, 1, opts)).toBeNull();
    });

    it("returns null when only recent messages exist", () => {
        expect(planCompaction([msg(200), msg(200)], 0, opts)).toBeNull();
    });

    it("handles summarizedThrough past the end (history cleared)", () => {
        expect(planCompaction([msg(10)], 50, opts)).toBeNull();
    });
});

describe("messageText", () => {
    it("joins text parts and tool outputs", () => {
        const text = messageText({
            role: "assistant",
            parts: [
                { type: "text", text: "Logged it." },
                { type: "tool-recordTimeline", output: { recorded: true } },
                { type: "step-start" },
            ],
        });
        expect(text).toBe('Logged it. [recordTimeline -> {"recorded":true}]');
    });

    it("estimates tokens from length", () => {
        expect(estimateTokens("abcdefgh")).toBe(2);
    });
});

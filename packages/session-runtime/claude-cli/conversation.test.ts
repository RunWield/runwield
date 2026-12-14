import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { readNamedInvocationText } from "../named-invocation-record.ts";
import { buildClaudeCliInput } from "./conversation.ts";

test("Claude CLI replays partial Named Invocation records and skips their compact message", () => {
    const manager = SessionManager.inMemory();
    manager.appendCustomEntry("runwield.named_invocation", {
        version: 1,
        expandedRequest: "Expanded historic request",
        compactInvocation: "/historic",
    });
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "/historic" }], timestamp: 1 });
    manager.appendCustomEntry("runwield.named_invocation", {
        version: 1,
        expandedRequest: "Expansion without compact text",
    });
    const malformedEntryId = manager.appendCustomEntry("runwield.named_invocation", {
        version: 1,
        expandedRequest: "Expansion with malformed compact text",
        compactInvocation: 42,
    });
    manager.appendCustomEntry("runwield.named_invocation", { version: 1, expandedRequest: 42 });
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "Next request" }], timestamp: 2 });
    const malformedEntry = manager.getEntry(malformedEntryId);
    assertEquals(malformedEntry && readNamedInvocationText(malformedEntry), {
        expandedRequest: "Expansion with malformed compact text",
        compactInvocation: "",
    });

    assertEquals(
        buildClaudeCliInput(manager, "Current request"),
        [
            "USER: Expanded historic request",
            "USER: Expansion without compact text",
            "USER: Expansion with malformed compact text",
            "USER: Next request",
            "USER: Current request",
        ].join("\n\n"),
    );
});

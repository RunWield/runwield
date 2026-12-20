export interface ArtifactConversationEvent {
    type?: string;
    delta?: string;
    messageId?: string;
    agentName?: string;
    message?: string;
    level?: string;
}

export interface ArtifactConversationFeedbackInput {
    message: string;
    attachedFeedback?: string;
    agentLabel?: string;
    artifactKind?: "plan" | "code";
}

export function buildArtifactConversationFeedback(input: ArtifactConversationFeedbackInput): string {
    const message = input.message.trim();
    const attachedFeedback = input.attachedFeedback?.trim() || "";
    const codeReview = input.artifactKind === "code";
    return [
        `## ${input.agentLabel || "Planner"} conversation`,
        "",
        ...(message ? ["### User message", message] : []),
        ...(attachedFeedback ? ["", "### Attached review annotations", attachedFeedback] : []),
        "",
        "### Continue the review",
        codeReview
            ? "Reply in chat to explain, clarify, or ask back. Edit the working files only when the request needs a code change. " +
              "A reply without an edit keeps Code Review open with the same diff. " +
              "An agreed scope change requires a confirmed Plan Deviation through `record_plan_deviation` before implementation."
            : "Reply in chat to explain, clarify, or ask back. Read the Plan with `read_plan`, revise with `write_plan`, and submit in review mode when the answer " +
              "changes scope, behavior, a decision, or verification. When in doubt, revise. " +
              "A reply without a revision keeps the review open.",
    ].join("\n");
}

export function collectArtifactConversationReply(
    events: ArtifactConversationEvent[],
    startIndex: number,
): { text: string; agentName: string } {
    const messages = new Map<string, { text: string; agentName: string }>();
    let anonymousIndex = 0;
    for (const event of events.slice(Math.max(0, startIndex))) {
        const isError = event.type === "terminal_error" || (event.type === "system_status" && event.level === "error");
        const text =
            isError && typeof event.message === "string"
                ? `Agent error: ${event.message}`
                : event.type === "assistant_text_delta"
                  ? event.delta
                  : undefined;
        if (typeof text !== "string") continue;
        const messageId = event.messageId || `anonymous-${anonymousIndex++}`;
        const current = messages.get(messageId) || { text: "", agentName: event.agentName || "Planner" };
        current.text += text;
        if (event.agentName) current.agentName = event.agentName;
        messages.set(messageId, current);
    }
    const completed = [...messages.values()].filter((message) => message.text.trim());
    const latest = completed.at(-1);
    return {
        text: latest?.text.trim() || "",
        agentName: latest?.agentName || "Planner",
    };
}

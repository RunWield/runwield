// @ts-nocheck: Browser tests install happy-dom globals around the real review surface.
import { test } from "node:test";
import { act } from "react";
import { assertEquals, assertStringIncludes } from "../../../test-support/assertions.ts";
import { withReview } from "../../../test-support/browser-review/plan-review-dom.tsx";

const plan = "# Saved Plan\n\nPlan round N.\n";
const nextPlan = "# Saved Plan\n\nPlan round N+1.\n";
const payload = { savedConversation: true, reviewRevisionUrl: "/revision", reviewRevision: 0, agentLabel: "Claude" };

function savedConversation() {
    return {
        reviewRevision: 0,
        revision: 0,
        pending: true,
        plan,
        rawPatch: "",
        events: [],
        turns: [{ turnId: "queued", message: "Question queued before MCP restart" }],
    };
}

const poll = () =>
    act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 800));
    });

test("Plan Review restores the queued user message on a new page and displays the polled answer", async () => {
    let snapshot = savedConversation();
    await withReview(
        async ({ container, openChat, reload }) => {
            await openChat();
            assertStringIncludes(container.textContent, "Question queued before MCP restart");
            snapshot = {
                ...snapshot,
                pending: false,
                revision: 1,
                turns: [{ ...snapshot.turns[0], reply: "Answer after MCP restart" }],
                events: [{ messageId: "queued", delta: "Answer after MCP restart" }],
            };
            await poll();
            assertStringIncludes(container.textContent, "Answer after MCP restart");
            await reload();
            await openChat();
            assertStringIncludes(container.textContent, "Question queued before MCP restart");
            assertStringIncludes(container.textContent, "Answer after MCP restart");
        },
        plan,
        { payload, conversation: () => snapshot },
    );
});

test("Plan Review stops waiting after 180 seconds and still displays a late saved revision", async () => {
    let snapshot = savedConversation();
    const now = Date.now;
    let elapsed = 0;
    Date.now = () => now() + elapsed;
    try {
        await withReview(
            async ({ container, openChat }) => {
                await openChat();
                assertStringIncludes(container.textContent, "Claude is reviewing the Plan");
                elapsed = 179_000;
                await poll();
                assertEquals(container.textContent.includes("Claude is still working"), false);
                elapsed = 180_000;
                await poll();
                assertStringIncludes(container.textContent, "Claude is still working");
                assertEquals(container.textContent.includes("Claude is reviewing the Plan"), false);
                await poll();
                assertEquals(container.textContent.includes("Claude is reviewing the Plan"), false);
                snapshot = { ...snapshot, pending: false, plan: nextPlan, reviewRevision: 1, revision: 1, turns: [] };
                await poll();
                assertStringIncludes(container.textContent, "Plan round N+1.");
                assertEquals(container.textContent.includes("Claude is still working"), false);
            },
            plan,
            { payload, conversation: () => snapshot },
        );
    } finally {
        Date.now = now;
    }
});

test("Plan Review can chat and approve on the same page after the artifact advances to N+1", async () => {
    let snapshot = savedConversation();
    await withReview(
        async ({ container, openChat, submitted, button }) => {
            snapshot = { ...snapshot, plan: nextPlan, reviewRevision: 1, revision: 1, pending: false, turns: [] };
            await poll();
            assertStringIncludes(container.textContent, "Plan round N+1.");
            await openChat();
            const composer = container.querySelector("textarea");
            const browser = composer.ownerDocument.defaultView;
            await act(() => {
                const setter = Object.getOwnPropertyDescriptor(browser.HTMLTextAreaElement.prototype, "value").set;
                setter.call(composer, "Question about N+1");
                composer.dispatchEvent(new browser.Event("input", { bubbles: true }));
            });
            const send = container.querySelector(".rw-review-action-button");
            assertEquals(send.disabled, false);
            await act(() => send.click());
            assertEquals(submitted.at(-1).conversationTurn, true);
            assertEquals(submitted.at(-1).reviewRevision, 1);
            assertEquals(submitted.at(-1).feedback, "Question about N+1");
            await act(() => button("Approve & Run").click());
            assertEquals(submitted.at(-1).approvalAction, "run");
            assertEquals(submitted.at(-1).reviewRevision, 1);
            assertStringIncludes(container.textContent, "Approved & Run");
            assertStringIncludes(
                container.textContent,
                "RunWield will return to the Session and start execution handoff.",
            );
            assertEquals(container.textContent.includes("Approve & Ready"), false);
        },
        plan,
        { payload, conversation: () => snapshot },
    );
});

test("Attached Plan approval for later saves the Plan without claiming execution", async () => {
    await withReview(
        async ({ container, submitted, button }) => {
            await act(() => button("More approval options").click());
            await act(() =>
                [...container.querySelectorAll("button")]
                    .find((element) => element.textContent.includes("Approve for Later"))
                    .click(),
            );
            assertEquals(submitted.at(-1).approvalAction, "save");
            assertStringIncludes(container.textContent, "Approved for later");
            assertStringIncludes(container.textContent, "This Plan is approved and saved for later execution.");
            assertEquals(container.textContent.includes("Approve & Ready"), false);
        },
        plan,
        { payload, conversation: () => ({ ...savedConversation(), pending: false, turns: [] }) },
    );
});

const sequenceDocuments = [
    {
        planId: "sequence",
        plan: "# Sequence\n\nSequence overview text.\n",
        frontmatter: { classification: "PROJECT", type: "sequence" },
        reviewRevision: "sequence-freshness",
    },
    {
        planId: "child",
        plan: "# Child\n\nOriginal child text.\n",
        frontmatter: { classification: "PLANNED_CHANGE" },
        executionAgent: "engineer",
        collaborationRecommendation: "autonomous",
        reviewRevision: "child-freshness",
    },
];

test("Attached Sequence submits the browser revision from a child tab", async () => {
    await withReview(
        async ({ submitted, button }) => {
            await act(() => button("1. Child").focus());
            await act(() => button("Approve & Run").click());
            assertEquals(submitted.at(-1).reviewRevision, 0);
            assertEquals(
                submitted.at(-1).documents.map(({ planId }) => planId),
                ["sequence", "child"],
            );
        },
        sequenceDocuments[0].plan,
        {
            payload: {
                ...payload,
                agentTurnOwner: "host",
                savedConversation: false,
                conversationStatusUrl: undefined,
                sequenceDocuments,
            },
        },
    );
});

test("Attached Sequence chat refreshes each tab from its own document", async () => {
    let snapshot = {
        ...savedConversation(),
        plan: sequenceDocuments[0].plan,
        sequenceDocuments,
        pending: false,
        turns: [],
    };
    await withReview(
        async ({ submitted, button, container }) => {
            const child = { ...sequenceDocuments[1], plan: "# Child\n\nRevised child text.\n" };
            snapshot = {
                ...snapshot,
                reviewRevision: 1,
                revision: 1,
                sequenceDocuments: [sequenceDocuments[0], child],
            };
            await poll();
            await act(() => button("1. Child").focus());
            assertStringIncludes(container.textContent, "Revised child text.");
            await act(() => button("Approve & Run").click());
            assertEquals(submitted.at(-1).reviewRevision, 1);
            assertEquals(
                submitted.at(-1).documents.map(({ plan }) => plan),
                [sequenceDocuments[0].plan, child.plan],
            );
        },
        sequenceDocuments[0].plan,
        { payload: { ...payload, agentTurnOwner: "host", sequenceDocuments }, conversation: () => snapshot },
    );
});

test("Attached Sequence keeps child annotations for final feedback after sending chat", async () => {
    await withReview(
        async ({ submitted, button, container, openChat, addNote, fill }) => {
            await act(() => button("1. Child").focus());
            await addNote("Add a rollback step here.");
            await openChat();
            const panel = container.querySelector('[role="tabpanel"]:not([hidden])');
            await fill(panel.querySelector("textarea"), "Can we roll back this step?");
            await act(() => panel.querySelector(".rw-review-action-button").click());
            assertEquals(submitted.at(-1).conversationTurn, true);
            assertStringIncludes(submitted.at(-1).documents[1].feedback, "Add a rollback step here.");

            await act(() => panel.querySelector('button[role="tab"][title="Annotations"]').click());
            await act(() => button("Save Sequence Feedback").click());
            assertEquals(submitted.at(-1).conversationTurn, undefined);
            assertEquals(submitted.at(-1).documents[0].feedback, "");
            assertStringIncludes(submitted.at(-1).documents[1].feedback, "Add a rollback step here.");
            assertStringIncludes(container.textContent, "Feedback saved");
        },
        sequenceDocuments[0].plan,
        {
            payload: { ...payload, agentTurnOwner: "host", sequenceDocuments },
            conversation: () => ({ ...savedConversation(), pending: false, turns: [], sequenceDocuments }),
        },
    );
});

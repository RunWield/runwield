// @ts-nocheck: Browser fixtures install happy-dom globals around the real review surface.
// @ts-nocheck: Browser fixtures install happy-dom globals around the real review surface.
import { test } from "node:test";
import { act } from "react";
import { assertEquals, assertStringIncludes } from "../../../test-support/assertions.ts";
import { withReview } from "../../../test-support/browser-review/plan-review-dom.tsx";

test("review history selects an older base without replacing the current Plan", async () => {
    const plan = "# Plan\n\nCurrent scope.\n";
    await withReview(
        async ({ container, button, submitted }) => {
            await act(() => button("Versions").click());
            assertStringIncludes(container.textContent, "Version 3 of 3");
            const initial = [...container.querySelectorAll("button")].find((node) => node.textContent.trim() === "v1");
            await act(() => initial.click());
            assertStringIncludes(container.textContent, "Comparing current revision with version 1");
            assertStringIncludes(container.textContent, "Original");
            assertStringIncludes(container.textContent, "Current scope");
            await act(() => button("Approve & Run").click());
            assertEquals(submitted[0].plan, plan);
        },
        plan,
        { planVersions: [{ plan: "# Plan\n\nOriginal scope.\n" }, { plan: "# Plan\n\nMiddle scope.\n" }, { plan }] },
    );
});

test("reviewed execution style survives changing the owner and reaches approval", async () => {
    await withReview(async ({ container, button, submitted }) => {
        assertEquals(button("Pair Execution").getAttribute("aria-pressed"), "true");
        await act(() => button("Engineer").click());
        assertEquals(button("Engineer").getAttribute("aria-pressed"), "true");
        assertEquals(button("Pair Execution").getAttribute("aria-pressed"), "true");
        await act(() => button("Approve & Run").click());
        assertEquals(submitted[0].executionAgent, "engineer");
        assertEquals(submitted[0].collaborationRecommendation, "pair");
        assertStringIncludes(container.textContent, "Approved & Run");
    }, "# Plan\n\nKeep the chosen execution policy.\n");
});

test("compact review keeps both sidebars reachable without hiding the approval action", async () => {
    await withReview(async ({ browser, container, button }) => {
        await act(() => browser.happyDOM.setWindowSize({ width: 390, height: 844 }));
        assertEquals(Boolean(button("Collapse contents sidebar")), false);
        assertEquals(Boolean(button("Collapse annotations sidebar")), false);
        await act(() => button("Open contents sidebar").click());
        assertEquals(Boolean(button("Collapse contents sidebar")), true);
        await act(() => button("Open annotations sidebar").click());
        assertEquals(Boolean(button("Collapse contents sidebar")), false);
        assertEquals(Boolean(button("Collapse annotations sidebar")), true);
        await act(() => button("Collapse annotations sidebar").click());
        assertEquals(Boolean(button("Open annotations sidebar")), true);
        assertEquals(button("Approve & Run").disabled, false);
        assertStringIncludes(container.textContent, "Review me");
    }, "# Plan\n\n## Scope\n\nReview me.\n");
});

test("a stale approval preserves the review and offers an actual reload", async () => {
    await withReview(async ({ container, button }) => {
        globalThis.fetch = () =>
            Promise.resolve(Response.json({ error: "Plan changed while review was open" }, { status: 409 }));
        let reloads = 0;
        globalThis.location = { reload: () => reloads++ };
        await act(() => button("Approve & Run").click());
        assertStringIncludes(container.querySelector('[role="alert"]').textContent, "Review is out of date");
        assertEquals(button("Approve & Run").disabled, false);
        assertStringIncludes(container.textContent, "Keep this scope");
        await act(() => button("Reload review").click());
        assertEquals(reloads, 1);
    }, "# Plan\n\nKeep this scope.\n");
});

test("Plan evidence recovery pauses decisions and offers to reload the review", async () => {
    await withReview(async ({ container, button }) => {
        globalThis.fetch = () =>
            Promise.resolve(
                Response.json(
                    {
                        status: "recovery_required",
                        message: "The saved Plan source needs recovery.",
                        reloadReview: true,
                    },
                    { status: 409 },
                ),
            );
        let reloads = 0;
        globalThis.location = { reload: () => reloads++ };
        await act(() => button("Approve & Run").click());
        assertStringIncludes(
            container.querySelector('[role="alert"]').textContent,
            "The saved Plan source needs recovery.",
        );
        assertEquals(button("Approve & Run").disabled, true);
        assertStringIncludes(container.textContent, "Keep this scope");
        await act(() => button("Reload review").click());
        assertEquals(reloads, 1);
    }, "# Plan\n\nKeep this scope.\n");
});

interface OwnerPlanApprovalPost {
    requestId: string;
    runwieldSessionId: string;
    response: {
        outcome: "accepted";
        _meta: { approvalAction: "run" | "later"; documentRevision: string };
    };
}

test("a live Plan approval reuses its ID until the decision changes or Workspace acknowledges it", async () => {
    const answerUrl = "/answers/review-1/answer";
    await withReview(
        async ({ container, button }) => {
            const posts: OwnerPlanApprovalPost[] = [];
            const destinations: string[] = [];
            container.ownerDocument.addEventListener(
                "runwield:workspace-navigate",
                (event: CustomEvent<{ href: string }>) => {
                    event.preventDefault();
                    destinations.push(event.detail.href);
                },
            );
            const originalFetch = globalThis.fetch;
            globalThis.fetch = async (url, options) => {
                if (String(url) !== answerUrl || options?.method !== "POST" || typeof options.body !== "string")
                    return await originalFetch(url, options);
                posts.push(JSON.parse(options.body));
                if (posts.length === 1) throw new Error("Reply lost");
                if (posts.length === 2) return Response.json({ error: "Try again shortly." }, { status: 503 });
                if (posts.length === 3) {
                    return new Response('{"status":', {
                        status: 202,
                        headers: { "content-type": "application/json" },
                    });
                }
                return Response.json({ status: "accepted" }, { status: 202 });
            };

            await act(() => button("Approve & Run").click());
            assertStringIncludes(container.textContent, "The review response was interrupted.");
            await act(() => button("Approve & Run").click());
            assertStringIncludes(container.textContent, "Try again shortly.");
            await act(() => button("Approve & Run").click());
            assertStringIncludes(container.textContent, "The review response was incomplete.");
            assertEquals(posts.length, 3);
            assertEquals(Boolean(posts[0].requestId), true);
            assertEquals(posts[1], posts[0]);
            assertEquals(posts[2], posts[0]);
            assertEquals(posts[0].response._meta.documentRevision, "displayed-plan-revision");
            assertEquals(posts[0].response._meta.approvalAction, "run");

            const approveForLater = async () => {
                await act(() => button("More approval options").click());
                await act(() =>
                    [...container.querySelectorAll("button")]
                        .find((element) => element.textContent.includes("Approve for Later"))
                        .click(),
                );
            };
            await approveForLater();
            assertEquals(posts.length, 4);
            assertEquals(posts[3].requestId === posts[0].requestId, false);
            assertEquals(posts[3].response._meta.approvalAction, "later");
            assertEquals(posts[3].response._meta.documentRevision, "displayed-plan-revision");
            assertEquals(posts[3].runwieldSessionId, "session-1");
            assertEquals(destinations, ["/return-to-session"]);
            await approveForLater();
            assertEquals(posts.length, 5);
            assertEquals(posts[4].requestId === posts[3].requestId, false);
        },
        "# Plan\n\nPreserve this Plan.\n",
        {
            mode: "workspace",
            interactionId: "review-1",
            interactionAnswerUrl: answerUrl,
            documentRevision: "displayed-plan-revision",
            runwieldSessionId: "session-1",
            reviewContext: { sessionHref: "/return-to-session" },
        },
    );
});

test("recovery-required approval withholds success and recovers using the displayed Session generation", async () => {
    await withReview(
        async ({ container, button, confirm }) => {
            const requests = [];
            globalThis.fetch = (url, options) => {
                requests.push({ url: String(url), body: JSON.parse(options.body), headers: options.headers });
                return Promise.resolve(
                    Response.json(
                        String(url) === "/recover"
                            ? { ok: true }
                            : { status: "recovery_required", message: "The Session owner was interrupted." },
                    ),
                );
            };
            await act(() => button("Approve & Run").click());
            assertStringIncludes(container.textContent, "Recovery needed");
            assertEquals(container.textContent.includes("Approved & Run"), false);
            await act(() => button("Recover in Workspace").click());
            assertEquals(requests.length, 1);
            confirm(true);
            await act(() => button("Recover in Workspace").click());
            assertEquals(requests[1], {
                url: "/recover",
                body: { expectedGeneration: 7, expectedCurrentSegmentId: "segment-7" },
                headers: { "content-type": "application/json", "x-runwield-csrf": "csrf-fixture" },
            });
            assertStringIncludes(container.textContent, "Recovery finished. Refresh the review");
            assertEquals(container.textContent.includes("Approved & Run"), false);
            await act(() => button("Approve & Run").click());
            assertEquals(requests.length, 3);
            const firstApproval: OwnerPlanApprovalPost = requests[0].body;
            const laterApproval: OwnerPlanApprovalPost = requests[2].body;
            assertEquals(firstApproval.response, laterApproval.response);
            assertEquals(firstApproval.requestId === laterApproval.requestId, false);
        },
        "# Plan\n\nPreserve this Plan.\n",
        {
            mode: "workspace",
            interactionId: "review-1",
            interactionAnswerUrl: "/answers/review-1/answer",
            documentRevision: "displayed-plan-revision",
            runwieldSessionId: "session-1",
            recoveryUrl: "/recover",
            recoveryExpectedGeneration: 7,
            recoveryExpectedCurrentSegmentId: "segment-7",
            csrfToken: "csrf-fixture",
        },
    );
});

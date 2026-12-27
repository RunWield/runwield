// @ts-nocheck: Browser fixtures install happy-dom globals around the real review surface.
// @ts-nocheck: Browser fixtures install happy-dom globals around the real review surface.
import { test } from "node:test";
import { act } from "react";
import { assertEquals, assertStringIncludes } from "../../../test-support/assertions.ts";
import { withReview } from "../../../test-support/browser-review/plan-review-dom.tsx";

test("review compares the preceding draft while approval submits the current Plan", async () => {
    const plan = "# Plan\n\nCurrent scope.\n";
    await withReview(
        async ({ container, button, submitted }) => {
            assertEquals(button("Versions"), undefined);
            await act(() => button("Changes").click());
            assertStringIncludes(container.textContent, "Comparing current revision with the previous Plan");
            assertStringIncludes(container.textContent, "Current scope");
            await act(() => button("Approve & Run").click());
            assertEquals(submitted[0].plan, plan);
        },
        plan,
        { previousPlan: "# Plan\n\nPreceding scope.\n" },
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

test("WS-PLAN-6: compact Plan Review uses one hamburger, a delivery sub-row, and shared review controls", async () => {
    const revision = {
        revisionId: "r1",
        title: "Preview",
        screens: [],
        states: [],
        digest: "preview",
        submittedAt: "2026-01-01",
    };
    await withReview(
        async ({ browser, container, button }) => {
            await act(() => browser.happyDOM.setWindowSize({ width: 390, height: 844 }));
            const hamburger = 'path[d="M4 6h16M4 12h16M4 18h16"]';
            assertEquals(
                [...container.querySelectorAll(hamburger)].map((path) =>
                    path.closest("button").getAttribute("aria-label"),
                ),
                ["Options"],
            );
            const glyph = (name) => {
                const path = button(name).querySelector('svg[aria-hidden="true"] path')?.getAttribute("d")?.trim();
                assertEquals(Boolean(path), true, `${name} must draw an icon`);
                return path;
            };
            assertEquals(new Set([glyph("Options"), glyph("Execution options"), glyph("Review tools")]).size, 3);
            glyph("Prototype");
            const row = container.querySelector(".rw-plan-review-toolbar-main");
            const delivery = row.nextElementSibling;
            assertEquals(delivery.matches(".rw-plannotator-toolbar > .rw-plan-review-delivery"), true);
            assertStringIncludes(delivery.textContent, "feature/login");
            assertEquals(row.querySelector(".rw-plan-review-delivery"), null);
            assertEquals(row.contains(button("Approve & Run")), true);
            assertEquals(row.contains(button("Execution options")), true);

            const article = container.querySelector("article");
            const menuItem = (label) =>
                [...browser.document.querySelectorAll(".rw-menu-popup button")].find(
                    (item) => item.textContent.trim() === label,
                );
            assertEquals(button("Show front matter"), undefined);
            assertEquals(article.textContent.includes("Review details"), false);
            await act(() => button("Review tools").click());
            await act(() => menuItem("Show front matter").click());
            assertStringIncludes(article.textContent, "Review details");
            await act(() => button("Review tools").click());
            await act(() => menuItem("Hide front matter").click());
            assertEquals(article.textContent.includes("Review details"), false);
            await act(() => button("Prototype").click());
            assertEquals(button("Review tools"), undefined);
            await act(() => button("Edit").click());
            assertEquals(button("Review tools"), undefined);
            assertEquals(button("Save").classList.contains("secondary-action"), true);
            await act(() => button("View").click());

            for (const panel of ["contents", "annotations"]) {
                const open = button(`Open ${panel} sidebar`);
                const id = open.getAttribute("aria-controls");
                assertEquals(open.classList.contains("rw-panel-toggle"), true);
                assertEquals(open.getAttribute("aria-expanded"), "false");
                await act(() => open.click());
                const close = button(`Collapse ${panel} sidebar`);
                assertEquals(close.classList.contains("rw-panel-toggle"), true);
                assertEquals(close.getAttribute("aria-expanded"), "true");
                assertEquals(close.getAttribute("aria-controls"), id);
                assertEquals(container.ownerDocument.getElementById(id)?.tagName, "ASIDE");
                await act(() => close.click());
                assertEquals(button(`Open ${panel} sidebar`).getAttribute("aria-controls"), id);
            }
            assertEquals(
                button("Open contents sidebar").getAttribute("aria-controls") ===
                    button("Open annotations sidebar").getAttribute("aria-controls"),
                false,
            );
        },
        "---\nsummary: Review details\n---\n\n# Plan\n\nReview me.\n",
        {
            previousPlan: "# Plan\n\nPrevious revision.\n",
            frontmatter: { delivery: { kind: "git", target: "feature/login", merge: "user" } },
            prototypes: [{ prototypeId: "preview", title: "Preview", latestRevision: revision, revisions: [revision] }],
        },
    );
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
            assertEquals(posts[3].response._meta.approvalAction, "save");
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

test("recovery-required approval keeps the review open and lets the next decision use a new request ID", async () => {
    await withReview(
        async ({ container, button }) => {
            const requests: OwnerPlanApprovalPost[] = [];
            globalThis.fetch = (_url, options) => {
                requests.push(JSON.parse(options.body));
                return Promise.resolve(
                    Response.json(
                        { status: "recovery_required", message: "The saved Plan source needs recovery." },
                        { status: 409 },
                    ),
                );
            };
            await act(() => button("Approve & Run").click());
            assertStringIncludes(container.textContent, "Recovery needed");
            assertEquals(container.textContent.includes("Approved & Run"), false);
            await act(() => button("Approve & Run").click());
            assertEquals(requests.length, 2);
            assertEquals(requests[1].response, requests[0].response);
            assertEquals(requests[1].requestId === requests[0].requestId, false);
        },
        "# Plan\n\nPreserve this Plan.\n",
        {
            mode: "workspace",
            interactionId: "review-1",
            interactionAnswerUrl: "/answers/review-1/answer",
            documentRevision: "displayed-plan-revision",
            runwieldSessionId: "session-1",
        },
    );
});

test("a Plan changed during approval opens the new review without clearing notes", async () => {
    const newPlan = "# Plan\n\nScope from an external edit.\n";
    await withReview(
        async ({ container, button, addNote }) => {
            const posts = [];
            const opener = container.querySelector('[aria-label="Open annotations sidebar"]');
            if (opener) await act(() => opener.click());
            await addNote("Keep this review note.");
            globalThis.fetch = (url, options) => {
                if (String(url) === "/operation") {
                    return Promise.resolve(
                        Response.json({
                            status: "running",
                            liveInteraction: {
                                interactionId: "review-2",
                                request: {
                                    type: "plan_review",
                                    planReview: {
                                        plan: newPlan,
                                        documentRevision: "external-edit-hash",
                                        changed: true,
                                    },
                                },
                            },
                        }),
                    );
                }
                posts.push({ url: String(url), ...JSON.parse(options.body) });
                return Promise.resolve(
                    posts.length === 1
                        ? Response.json({ status: "review_changed" }, { status: 409 })
                        : Response.json({ status: "accepted" }, { status: 202 }),
                );
            };
            await act(() => button("Approve & Run").click());
            assertStringIncludes(container.textContent, "Scope from an external edit.");
            assertStringIncludes(container.textContent, "The Plan changed during review.");
            assertEquals(button("Changes"), undefined);
            assertEquals(Boolean(button("Decline changes")), true);
            await act(() => button("Approve & Run").click());
            assertEquals(posts[0].url, "/answers/review-1/answer");
            assertEquals(posts[1].url, "/answers/review-2/answer");
            assertEquals(posts[1].response._meta.documentRevision, "external-edit-hash");
            assertEquals(posts[1].response._meta.plan, newPlan);
            assertStringIncludes(posts[1].response._meta.feedback, "Keep this review note.");
        },
        "# Plan\n\nScope at the start of review.\n",
        {
            mode: "workspace",
            interactionId: "review-1",
            interactionAnswerUrl: "/answers/review-1/answer",
            interactionAnswerBaseUrl: "/answers",
            operationStatusUrl: "/operation",
            documentRevision: "original-hash",
            runwieldSessionId: "session-1",
        },
    );
});

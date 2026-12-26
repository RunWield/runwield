import { capturePlanReview, reviewRequest, saveReviewDecision } from "@runwield/session-runtime/plan-review";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { planBodyHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import type { BrowserPort } from "@runwield/resources/browser";
import type { ReviewConversation } from "@runwield/session-runtime/interactions";
import { assertEquals } from "../../test-support/assertions.ts";
import { makeTempDirectory } from "../../test-support/temp-file.ts";
import { submitPlanForReview } from "./plan-review.ts";
import type { ReviewRequestBody } from "./routes/api/review-handlers.ts";
import { stopActiveReviewSurfaces } from "./review-launcher.ts";

interface PagePayload {
    planId: string;
    plan: string;
    previousPlan?: string;
    documentRevision: string;
    prototypeReadUrl?: string;
}

async function reviewPage(url: string): Promise<PagePayload> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Review page failed: ${response.status}`);
    const match = (await response.text()).match(/data-review-payload[^>]*>(.*?)<\/script>/s);
    if (!match) throw new Error("Missing review payload");
    return JSON.parse(match[1]);
}

function answer(url: string, body: ReviewRequestBody, endpoint = "decision") {
    const page = new URL(url);
    return fetch(new URL(`/api/review/${endpoint}${page.search}`, page), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
}

function reviewBrowser(run: (url: string) => Promise<void>): BrowserPort {
    return {
        async open(url) {
            await run(url);
            return true;
        },
    };
}

test("the browser returns the displayed hash and edited text for Runtime to apply", async () => {
    const cwd = await makeTempDirectory();
    const { plans } = openPlanStore(await projects.open(cwd));
    try {
        const plan = await plans.write({
            name: "review-example",
            body: "# Plan\n\nFirst draft.\n",
        });
        await plans.write({
            id: plan.id,
            expectedHash: planBodyHash((await plans.get(plan.id)).body),
            body: "# Plan\n\nSecond draft.\n",
        });
        const displayed = await plans.review(plan.id);
        const bytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
        const digest = await plans.attach(plan.id, bytes);
        const edited = "# Plan\n\nKeep both platforms.\n";
        const result = await submitPlanForReview({
            cwd,
            planId: plan.id,
            planName: plan.name,
            planContent: displayed.plan.body,
            expectedRevision: displayed.hash,
            previousPlan: displayed.previousBody,
            browser: reviewBrowser(async (url) => {
                const page = await reviewPage(url);
                assertEquals(page.planId, plan.id);
                assertEquals(page.plan, displayed.plan.body);
                assertEquals(page.previousPlan, plan.body);
                const image = new URL("/api/image", url);
                image.searchParams.set("token", new URL(url).searchParams.get("token") ?? "");
                image.searchParams.set("path", `attachments/${digest}`);
                const attachment = await fetch(image);
                assertEquals(attachment.headers.get("content-type"), "image/png");
                assertEquals(new Uint8Array(await attachment.arrayBuffer()), bytes);
                assertEquals(
                    (
                        await answer(url, {
                            documentRevision: "old",
                            approvalAction: "save",
                        })
                    ).status,
                    409,
                );
                assertEquals(
                    (
                        await answer(url, {
                            documentRevision: page.documentRevision,
                            plan: edited,
                            approvalAction: "save",
                        })
                    ).status,
                    200,
                );
            }),
        });
        assertEquals(result.approved, true);
        assertEquals(result.approvalAction, "save");
        assertEquals(result.documentRevision, displayed.hash);
        assertEquals(result.plan, edited);
        const saved = await plans.get(plan.id);
        assertEquals(saved.body, displayed.plan.body);
        assertEquals(saved.state.approvedHash, null);
    } finally {
        await rm(cwd, { recursive: true });
    }
});

test("a reused review serves one previous draft and clears it for an outside edit", async () => {
    const cwd = await makeTempDirectory();
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const conversation: ReviewConversation = {
        id: crypto.randomUUID(),
        events: [],
        agentLabel: "Planner",
        revision: 0,
    };
    const plan = await plans.write({ name: "example", body: "First draft.\n" });
    const round = (snapshot: Awaited<ReturnType<typeof plans.review>>) => ({
        cwd,
        planId: plan.id,
        planName: plan.name,
        planContent: snapshot.plan.body,
        expectedRevision: snapshot.hash,
        previousPlan: snapshot.previousBody,
        reviewConversation: conversation,
    });
    try {
        await plans.write({
            id: plan.id,
            expectedHash: planBodyHash((await plans.get(plan.id)).body),
            body: "Second draft.\n",
        });
        const second = round(await plans.review(plan.id));
        const firstAnswer = await submitPlanForReview({
            ...second,
            browser: reviewBrowser(async (url) => {
                const page = await reviewPage(url);
                assertEquals(page.previousPlan, plan.body);
                assertEquals(
                    (
                        await answer(
                            url,
                            {
                                documentRevision: page.documentRevision,
                                feedback: "Change the scope.",
                                conversationTurn: true,
                            },
                            "deny",
                        )
                    ).status,
                    200,
                );
            }),
        });
        assertEquals(firstAnswer.conversationTurn, true);
        await plans.write({
            id: plan.id,
            expectedHash: planBodyHash((await plans.get(plan.id)).body),
            body: "Third draft.\n",
        });
        const third = round(await plans.review(plan.id));
        let opened = false;
        const thirdAnswer = await submitPlanForReview({
            ...third,
            browser: reviewBrowser(() => {
                opened = true;
                return Promise.resolve();
            }),
            onSurfaceReady: async ({ url }) => {
                const page = await reviewPage(url);
                assertEquals(page.previousPlan, second.planContent);
                assertEquals(page.plan, third.planContent);
                assertEquals(
                    (
                        await answer(
                            url,
                            {
                                documentRevision: page.documentRevision,
                                feedback: "Review another update.",
                                conversationTurn: true,
                            },
                            "deny",
                        )
                    ).status,
                    200,
                );
            },
        });
        assertEquals(opened, false);
        assertEquals(thirdAnswer.conversationTurn, true);
        await plans.approve(plan.id, third.expectedRevision);
        assertEquals((await plans.review(plan.id)).previousBody, undefined);
        await writeFile(join(project.path, "plans", plan.name, "body.md"), "A user changed the scope.\n");
        const externalSnapshot = await plans.review(plan.id);
        assertEquals(externalSnapshot.changed, true);
        const external = round(externalSnapshot);
        const changedAnswer = await submitPlanForReview({
            ...external,
            changed: true,
            browser: reviewBrowser(() => {
                opened = true;
                return Promise.resolve();
            }),
            onSurfaceReady: async ({ url }) => {
                const page = await reviewPage(url);
                assertEquals(page.previousPlan, undefined);
                assertEquals(page.plan, external.planContent);
                assertEquals(
                    (
                        await answer(
                            url,
                            {
                                documentRevision: page.documentRevision,
                                approved: false,
                            },
                            "deny",
                        )
                    ).status,
                    200,
                );
            },
        });
        assertEquals(opened, false);
        assertEquals(changedAnswer.canceled, undefined);
        assertEquals(changedAnswer.approved, false);
        assertEquals(changedAnswer.documentRevision, external.expectedRevision);
    } finally {
        await stopActiveReviewSurfaces();
        await rm(cwd, { recursive: true });
    }
});

test("approving the displayed draft preserves external line wrapping with the same approval hash", async (t) => {
    const cwd = await makeTempDirectory();
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "wrapping", body: "# Plan\n\nKeep both platforms.\n" });
    const writer = await plans.lock(draft.id, "review");
    t.after(() => plans.unlock(writer));
    const snapshot = await capturePlanReview(plans, draft.id);
    const rewrapped = "# Plan\r\n\r\nKeep both\r\nplatforms.\r\n";
    const result = await submitPlanForReview({
        cwd,
        planId: draft.id,
        planName: draft.name,
        planContent: draft.body,
        expectedRevision: snapshot.documents[0].hash,
        displayedVersion: snapshot.version,
        refreshPlanReview: async () => reviewRequest(await capturePlanReview(plans, draft.id), "Planner", cwd),
        browser: reviewBrowser(async (url) => {
            const page = await reviewPage(url);
            await writeFile(join(project.path, "plans", draft.name, "body.md"), rewrapped);
            assertEquals(
                (
                    await answer(url, {
                        documentRevision: page.documentRevision,
                        plan: page.plan,
                        approvalAction: "save",
                    })
                ).status,
                200,
            );
        }),
    });
    assertEquals(result.approved, true);
    assertEquals(result.plan, undefined);
    await saveReviewDecision(
        plans,
        snapshot,
        { approved: result.approved, plan: result.plan, canceled: false },
        new Map([[draft.id, writer]]),
    );
    const saved = await plans.get(draft.id);
    assertEquals(saved.body, rewrapped);
    assertEquals(saved.state.approvedHash, snapshot.documents[0].hash);
});

test("standalone Plan review sets prototypeReadUrl, serves prototypes in conversation refresh, and updates documentRevision", async (t) => {
    const cwd = await makeTempDirectory({ prefix: "plan-review-proto-" });
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "proto-plan", body: "# Plan\n\nReview the prototype.\n" });
    await plans.submitPrototype(draft.id, {
        prototypeId: "checkout",
        title: "Checkout",
        html: "<!doctype html><html><body><p>v1</p></body></html>",
        screens: [{ id: "cart", label: "Cart" }],
        states: [{ id: "default", label: "Default" }],
    });
    const firstSnapshot = await capturePlanReview(plans, draft.id);
    await plans.submitPrototype(draft.id, {
        prototypeId: "checkout",
        title: "Checkout",
        html: "<!doctype html><html><body><p>v2</p></body></html>",
        screens: [{ id: "cart", label: "Cart" }],
        states: [{ id: "default", label: "Default" }],
    });
    const secondSnapshot = await capturePlanReview(plans, draft.id);
    assertEquals(firstSnapshot.version.documentRevision === secondSnapshot.version.documentRevision, false);

    const result = await submitPlanForReview({
        cwd,
        planId: draft.id,
        planName: draft.name,
        planContent: draft.body,
        expectedRevision: secondSnapshot.documents[0].hash,
        displayedVersion: secondSnapshot.version,
        prototypes: secondSnapshot.documents[0].prototypes,
        reviewConversation: {
            id: "proto-review-conv",
            agentLabel: "Planner",
            revision: 1,
            completed: false,
            events: [],
            onExit: () => {},
        },
        refreshPlanReview: async () => reviewRequest(await capturePlanReview(plans, draft.id), "Planner", cwd),
        browser: reviewBrowser(async (url) => {
            const page = await reviewPage(url);
            assertEquals(page.prototypeReadUrl, "/api/plan-prototype");
            const token = new URL(url).searchParams.get("token") ?? "";
            const protoResponse = await fetch(
                `${new URL(url).origin}${page.prototypeReadUrl}?planId=${encodeURIComponent(draft.id)}&prototypeId=checkout&revisionId=${encodeURIComponent(secondSnapshot.documents[0].prototypes![0].latestRevision.revisionId)}`,
                { headers: { "x-runwield-workspace-token": token } },
            );
            assertEquals(protoResponse.status, 200);
            const convResponse = await fetch(`${new URL(url).origin}/api/review/conversation`, {
                headers: { "x-runwield-workspace-token": token },
            });
            assertEquals(convResponse.status, 200);
            const conv = (await convResponse.json()) as { prototypes?: { prototypeId: string }[] };
            assertEquals(conv.prototypes?.[0]?.prototypeId, "checkout");
            assertEquals(
                (
                    await answer(url, {
                        documentRevision: page.documentRevision,
                        plan: page.plan,
                        approvalAction: "save",
                    })
                ).status,
                200,
            );
        }),
    });
    assertEquals(result.approved, true);
});

test("standalone Sequence review preserves child prototypes and serves GET /api/plan-prototype for child Plans", async (t) => {
    const cwd = await makeTempDirectory({ prefix: "seq-review-proto-" });
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const parent = await plans.write({ name: "seq-parent", type: "sequence", body: "# Sequence\n\nOverview.\n" });
    const child = await plans.write({
        name: "seq-child",
        parentId: parent.id,
        body: "# Child\n\nChild prototype.\n",
    });
    await plans.submitPrototype(child.id, {
        prototypeId: "child-flow",
        title: "Child Flow",
        html: "<!doctype html><html><body><p>child v1</p></body></html>",
        screens: [{ id: "main", label: "Main" }],
        states: [{ id: "default", label: "Default" }],
    });
    const snapshot = await capturePlanReview(plans, parent.id);
    const request = reviewRequest(snapshot, "Planner", cwd);

    const result = await submitPlanForReview({
        cwd,
        planId: parent.id,
        planName: parent.name,
        planContent: parent.body,
        expectedRevision: snapshot.documents[0].hash,
        displayedVersion: snapshot.version,
        sequenceDocuments: request.sequenceDocuments,
        browser: reviewBrowser(async (url) => {
            const page = (await reviewPage(url)) as unknown as {
                documentRevision: string;
                prototypeReadUrl?: string;
                sequenceDocuments?: Array<{
                    planId: string;
                    plan: string;
                    prototypes?: Array<{ prototypeId: string; latestRevision: { revisionId: string } }>;
                }>;
            };
            const childDoc = page.sequenceDocuments?.find((doc) => doc.planId === child.id);
            assertEquals(childDoc?.prototypes?.[0]?.prototypeId, "child-flow");
            const token = new URL(url).searchParams.get("token") ?? "";
            const revisionId = childDoc!.prototypes![0].latestRevision.revisionId;
            const protoResponse = await fetch(
                `${new URL(url).origin}${page.prototypeReadUrl}?planId=${encodeURIComponent(child.id)}&prototypeId=child-flow&revisionId=${encodeURIComponent(revisionId)}`,
                { headers: { "x-runwield-workspace-token": token } },
            );
            assertEquals(protoResponse.status, 200);
            const protoPayload = (await protoResponse.json()) as { html?: string };
            assertEquals(protoPayload.html?.includes("child v1"), true);
            assertEquals(
                (
                    await answer(url, {
                        documentRevision: page.documentRevision,
                        documents: page.sequenceDocuments!.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                        approvalAction: "save",
                    })
                ).status,
                200,
            );
        }),
    });
    assertEquals(result.approved, true);
});

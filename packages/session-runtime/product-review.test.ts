import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentRegistry } from "@runwield/agents";
import { projects } from "@runwield/projects";
import { openPlanStore, planBodyHash, planRevision } from "@runwield/plan-store";
import { planningAgentForPlan } from "@runwield/workflow/routing";
import { HostedSession } from "./hosted-session.ts";
import { reviewLoadedPlanDirectly } from "./direct-plan-review.ts";
import { capturePlanReview, isProductReviewSession, reviewRequest, saveReviewDecision } from "./plan-review.ts";
import { submitPlanForReview } from "./plan-review-submission.ts";
import { productReviewOutcome } from "./plan-review-submission/sequence-review-handoff.ts";

test("planningAgentForPlan routes product-origin Plans by phase and destination", () => {
    expect(
        planningAgentForPlan({
            type: "change",
            productOrigin: true,
            product: { version: 1, origin: "product", phase: "product", acceptedRevisions: [] },
        }),
    ).toBe("product-planner");
    expect(
        planningAgentForPlan({
            type: "change",
            productOrigin: true,
            product: {
                version: 1,
                origin: "product",
                phase: "technical",
                destination: "architect",
                acceptedRevisions: [],
                currentAcceptedRevisionId: "prod-rev-1",
            },
        }),
    ).toBe("architect");
    expect(planningAgentForPlan({ type: "epic" })).toBe("architect");
    expect(planningAgentForPlan({ type: "change" })).toBe("planner");
});

test("product-feasibility-reviewer stays read-only even if write mode is requested", () => {
    const resolved = agentRegistry.delegation.resolve("write", "product-feasibility-reviewer");
    expect(resolved).not.toBeNull();
    expect(resolved!.role.authorityCeiling).toBe("read");
    expect(resolved!.effectiveAuthority).toBe("read");
});

test("product review request, saveReviewDecision, and productReviewOutcome preserve draft and build handoff", async () => {
    const root = await mkdtemp(join(tmpdir(), "rw-product-review-"));
    try {
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const draft = await plans.beginProductDraft({
            name: "saved-checkout",
            type: "change",
            body: "# Saved Checkout\n\n## Product Agreement\n\nKeep cart items locally.",
        });
        expect(isProductReviewSession(draft, "product-planner")).toBe(true);

        const snapshot = await capturePlanReview(plans, draft.id, project);
        const req = reviewRequest(snapshot, "product-planner", root);
        expect(req.reviewKind).toBe("product_plan");
        expect(req.productReview?.isProductReview).toBe(true);
        expect(req.productReview?.phase).toBe("product");

        const writer = await plans.lock(draft.id, "owner");
        let saved;
        try {
            saved = await saveReviewDecision(
                plans,
                snapshot,
                {
                    approved: true,
                    canceled: false,
                    approvalAction: "product_continue",
                    productDestination: "architect",
                    feedback: "Include mobile offline retry.",
                },
                new Map([[draft.id, writer]]),
            );
        } finally {
            await plans.unlock(writer);
        }
        expect(saved.state.status).toBe("draft");
        expect(saved.product?.phase).toBe("technical");
        expect(saved.product?.destination).toBe("architect");
        expect(isProductReviewSession(saved, "architect")).toBe(false);

        const acceptedEvidence = await plans.readProductAcceptance(saved.id, saved.product!.currentAcceptedRevisionId!);
        expect(acceptedEvidence?.queuedFeedback).toBeUndefined();
        expect(JSON.stringify(acceptedEvidence)).not.toContain("Include mobile offline retry.");

        const technicalReq = reviewRequest(await capturePlanReview(plans, saved.id, project), "architect", root);
        expect(technicalReq.reviewKind).toBe("plan_written");
        expect(technicalReq.productReview?.isProductReview).toBe(false);
        expect(technicalReq.productReview?.phase).toBe("technical");
        expect(technicalReq.productReview?.acceptedRevisionId).toBe(saved.product?.currentAcceptedRevisionId);

        const prototypeAnnotations = [
            {
                prototypeRef: { planId: saved.id, prototypeId: "cart", revisionId: "rev-1" },
                screen: "Checkout (checkout)",
                state: "Offline (offline)",
                anchor: "button.retry",
                originalText: "Retry",
                comment: "Keep retry button visible on narrow screens.",
            },
        ];

        const contOutcome = await productReviewOutcome(plans, saved, {
            approved: true,
            canceled: false,
            approvalAction: "product_continue",
            productDestination: "architect",
            feedback: "Include mobile offline retry.",
            prototypeAnnotations,
        });
        expect(contOutcome.outcome).toBe("product_accepted_continue");
        expect(contOutcome.productDestination).toBe("architect");
        const request = contOutcome.productHandoff?.initialRequest;
        expect(request).toContain("Keep cart items locally.");
        expect(request).toContain(`Accepted Product Revision: ${technicalReq.productReview?.acceptedRevisionId}`);
        expect(request).toContain("## Queued Feedback\n- Include mobile offline retry.");
        expect(request).toContain("button.retry");
        expect(request).toContain("Keep retry button visible on narrow screens.");
        expect(request).not.toContain("Add technical planning outside");
        expect(request).not.toContain("for explicit technical submission");

        const saveOutcome = await productReviewOutcome(plans, saved, {
            approved: true,
            canceled: false,
            approvalAction: "product_save",
            productDestination: "planner",
            feedback: "Resume with API rate limits.",
            prototypeAnnotations,
        });
        expect(saveOutcome.outcome).toBe("product_accepted_saved");
        expect(saveOutcome.productHandoff).toBeUndefined();
        expect(planRevision(saved)).toBeTruthy();

        let resumedPrompt = "";
        await reviewLoadedPlanDirectly({
            intent: "resume",
            projectRoot: root,
            plan: saved,
            agentName: "architect",
            uiAPI: { appendSystemMessage() {}, promptSelect: () => Promise.resolve(null) },
            session: {
                switchAgent: async () => {},
                executePlan: () => Promise.resolve({}),
                runSlicerAgent: () => Promise.resolve({ ok: false }),
                reviewPlan: () => Promise.resolve({ canceled: true }),
                readProductAcceptanceHandoff: () => saveOutcome,
                runPlanningAgent: (options) => {
                    resumedPrompt = options.initialRequest ?? "";
                    return Promise.resolve({ outcome: "no_call" });
                },
            },
        });
        expect(resumedPrompt).toContain("Keep cart items locally.");
        expect(resumedPrompt).toContain(saved.product!.currentAcceptedRevisionId!);
        expect(resumedPrompt).toContain("Resume with API rate limits.");
        expect(resumedPrompt).toContain("button.retry");
        expect(resumedPrompt).toContain("Keep retry button visible on narrow screens.");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("submitPlanForReview rejects product technical submission without the chosen Agent's live turn", async () => {
    const root = await mkdtemp(join(tmpdir(), "rw-product-submit-turn-"));
    try {
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const draft = await plans.beginProductDraft({
            name: "trusted-turn-plan",
            type: "change",
            body: "# Trusted Turn\n\n## Product Agreement\n\nSupport offline sync.",
        });
        const snapshot = await capturePlanReview(plans, draft.id, project);
        const writer = await plans.lock(draft.id, "owner");
        let accepted;
        try {
            accepted = await saveReviewDecision(
                plans,
                snapshot,
                {
                    approved: true,
                    canceled: false,
                    approvalAction: "product_save",
                    productDestination: "planner",
                },
                new Map([[draft.id, writer]]),
            );
        } finally {
            await plans.unlock(writer);
        }

        const session = new HostedSession({
            id: "product-submit-turn-session",
            cwd: root,
            interactionAdapter: {
                requestInteraction() {
                    return { outcome: "canceled" };
                },
            },
        });
        try {
            const expectedHash = planBodyHash(accepted.body);
            await expect(
                submitPlanForReview({
                    toolCallId: "missing-agent",
                    hostedSession: session,
                    edits: {
                        id: accepted.id,
                        body: `${accepted.body}\n\n## Implementation\n\nAdd queue.`,
                        expectedHash,
                    },
                }),
            ).rejects.toThrow("explicit Planner or Architect agent");

            session.resetAgentInfoStack("Planner", "model", "provider", "planner");
            await expect(
                submitPlanForReview({
                    toolCallId: "non-live-turn",
                    hostedSession: session,
                    agentName: "planner",
                    edits: {
                        id: accepted.id,
                        body: `${accepted.body}\n\n## Implementation\n\nAdd queue.`,
                        expectedHash,
                    },
                }),
            ).rejects.toThrow("live turn");

            session.resetAgentInfoStack("Architect", "model", "provider", "architect");
            session.beginTurn("turn-wrong-agent");
            try {
                await expect(
                    submitPlanForReview({
                        toolCallId: "mismatched-agent",
                        hostedSession: session,
                        agentName: "planner",
                        edits: {
                            id: accepted.id,
                            body: `${accepted.body}\n\n## Implementation\n\nAdd queue.`,
                            expectedHash,
                        },
                    }),
                ).rejects.toThrow("live turn");
            } finally {
                session.endTurn("turn-wrong-agent");
            }

            session.resetAgentInfoStack("Planner", "model", "provider", "planner");
            session.beginTurn("turn-live-planner");
            try {
                const result = await submitPlanForReview({
                    toolCallId: "live-submit",
                    hostedSession: session,
                    agentName: "planner",
                    edits: {
                        id: accepted.id,
                        body: `${accepted.body}\n\n## Implementation\n\nAdd queue.`,
                        expectedHash,
                    },
                });
                expect(result.details?.outcome).toBe("canceled");
                const submitted = await plans.get(accepted.id);
                expect(submitted.product?.phase).toBe("submitted");
                expect(submitted.product?.submitted?.submittedTurnId).toBe("turn-live-planner");
            } finally {
                session.endTurn("turn-live-planner");
            }
        } finally {
            await session.dispose();
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentRegistry } from "@runwield/agents";
import { projects } from "@runwield/projects";
import { openPlanStore, planRevision } from "@runwield/plan-store";
import { planningAgentForPlan } from "@runwield/workflow/routing";
import { capturePlanReview, isProductReviewSession, reviewRequest, saveReviewDecision } from "./plan-review.ts";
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

        const contOutcome = await productReviewOutcome(plans, saved, {
            approved: true,
            canceled: false,
            approvalAction: "product_continue",
            productDestination: "architect",
            feedback: "Include mobile offline retry.",
        });
        expect(contOutcome.outcome).toBe("product_accepted_continue");
        expect(contOutcome.productDestination).toBe("architect");
        expect(contOutcome.productHandoff?.initialRequest).toContain("Keep cart items locally.");
        expect(contOutcome.productHandoff?.initialRequest).toContain("Include mobile offline retry.");

        const saveOutcome = await productReviewOutcome(plans, saved, {
            approved: true,
            canceled: false,
            approvalAction: "product_save",
            productDestination: "planner",
        });
        expect(saveOutcome.outcome).toBe("product_accepted_saved");
        expect(saveOutcome.productHandoff).toBeUndefined();
        expect(planRevision(saved)).toBeTruthy();
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

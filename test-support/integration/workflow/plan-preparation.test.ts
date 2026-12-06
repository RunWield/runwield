import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlanState, seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { test } from "node:test";
import { strictEqual, ok } from "node:assert/strict";
import { rm } from "node:fs/promises";
import { defineCommittedGitFixture } from "../../../src/shared/git-test-fixture.ts";

const fixture = defineCommittedGitFixture({ "README.md": "# Plan preparation\n" });

test("Canonical Plan actions retain allocated identity through document saves", async () => {
    const root = await fixture.checkout();
    try {
        await seedPlan(root, "demo", "# Demo\n", { status: "reviewed", humanReviewMode: "always" });
        await seedPlanState(root, "demo", { humanReviewMode: "always" });
        const pending = await checkoutPlanDocuments.open(root).load("demo");
        strictEqual(pending?.readAvailability?.kind, undefined);
        ok(pending?.attrs.planId);

        await checkoutWorkflowPreparation.prepareWorkflow(root, "demo");
        const prepared = await checkoutPlanDocuments.open(root).load("demo");
        ok(prepared?.attrs.planId);
        strictEqual(prepared.attrs.planId, pending.attrs.planId);
        strictEqual(prepared.readAvailability?.kind, undefined);
        strictEqual(prepared.attrs.humanReviewMode, "always");

        await seedPlan(root, "demo", "# Revised definition\n", {}, { expectedRevision: prepared.revision });
        const saved = await checkoutPlanDocuments.open(root).load("demo");
        strictEqual(saved?.attrs.planId, prepared.attrs.planId);
        strictEqual(saved?.attrs.humanReviewMode, "always");
        strictEqual(saved?.readAvailability?.kind, undefined);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

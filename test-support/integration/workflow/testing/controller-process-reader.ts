import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { withRetainedPlanFixture } from "../../../../src/shared/testing/retained-plan-fixture.ts";
import process from "node:process";

import { resolvePlanWithPrimaryRecovery } from "@runwield/plans/checkout-plan-resolution";

const [root, planName] = process.argv.slice(2);
if (!root || !planName) throw new Error("A project and Plan are required.");
await withRetainedPlanFixture(root, async () => {
    const { plan } = await resolvePlanWithPrimaryRecovery(root, planName);
    const direct = await checkoutPlanDocuments.open(root).load(planName);
    console.log(
        JSON.stringify({
            path: plan.path,
            status: plan.attrs.status,
            worktreeId: plan.attrs.worktreeId,
            worktreeStatus: plan.attrs.worktreeStatus,
            validationCiAttempts: plan.attrs.validationCiAttempts,
            checkpoint: plan.attrs.validationCheckpoint,
            primaryStatus: direct?.attrs.status,
        }),
    );
});

import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { withRetainedPlanFixture } from "../../plans/testing/retained-plan-fixture.ts";
import process from "node:process";

const [root, planName] = process.argv.slice(2);
if (!root || !planName) throw new Error("A project and Plan are required.");
await withRetainedPlanFixture(root, async () => {
    const { plan } = await checkoutPlanLocations.resolve(root, planName);
    if (!plan) throw new Error(`Retained Plan ${planName} is missing.`);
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

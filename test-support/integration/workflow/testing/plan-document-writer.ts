import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { withRetainedPlanFixture } from "../../../../src/shared/testing/retained-plan-fixture.ts";
import process from "node:process";
import { savePlanBodyById } from "@runwield/plans/checkout-plan-editing";

await withRetainedPlanFixture(process.argv.slice(2)[0], async () => {
    const plan = await checkoutPlanDocuments.open(process.argv.slice(2)[0]).bodyById(process.argv.slice(2)[1]);
    console.log("ready");
    await savePlanBodyById(
        process.argv.slice(2)[0],
        process.argv.slice(2)[1],
        "# Demo\n\n## Context\n\nWorkspace edit.\n",
        plan.bodyHash,
        {
            expectedRevision: plan.revision,
        },
    );
});

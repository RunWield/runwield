import type { LoadedPlan } from "./project-plan-catalog.ts";
import { getPlanRevisionForText } from "./format.ts";

interface ImplementationRevisionEvidence {
    expectedPlanRevision?: string;
    expectedPlanBodyRevision?: string;
    currentPlan: Pick<LoadedPlan, "revision" | "body" | "attrs">;
    restoredRevision?: string;
}

export async function acceptsImplementationRevision({
    expectedPlanRevision,
    expectedPlanBodyRevision,
    currentPlan,
    restoredRevision,
}: ImplementationRevisionEvidence): Promise<boolean> {
    if (!expectedPlanRevision || currentPlan.revision === expectedPlanRevision) return true;
    const eligibleRevision = restoredRevision
        ? currentPlan.revision === restoredRevision
        : currentPlan.attrs.status === "implemented";
    return (
        eligibleRevision &&
        Boolean(expectedPlanBodyRevision) &&
        (await getPlanRevisionForText(currentPlan.body)) === expectedPlanBodyRevision
    );
}

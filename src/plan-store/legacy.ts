import type { ProjectIdentity } from "@runwield/projects";
import { planPublicationRecovery } from "@runwield/plans/publication-recovery";
import { withoutRetainedCheckoutSource } from "@runwield/plans/retained-checkout";
import type { LoadedPlanPackage } from "@runwield/plans/package-storage";
import { healSettledTransitionRecords } from "../shared/workflow/transition-recovery.ts";
import { resolveWorkflowPlanLocation } from "./location.ts";

/** Resume the original execution through the host, then re-enter canonical Plan access after settlement. */
export async function continueImportedPackage<T>(
    identity: ProjectIdentity,
    selected: LoadedPlanPackage,
    run: () => Promise<T>,
    canonical: (expectedRevision?: number) => Promise<T>,
): Promise<T> {
    const recovery = await planPublicationRecovery.openImported(identity, selected);
    if (!recovery) return await canonical();
    const { planName } = recovery;
    return await recovery.withOriginalCheckout(async () => {
        await recovery.checkOriginalWorktree();
        const recovered = await healSettledTransitionRecords(identity.checkoutRoot, { planName });
        if (recovered.remaining.length) throw new Error(recovered.remaining[0].reason);
        const settle = async () => {
            const location = await resolveWorkflowPlanLocation(identity.checkoutRoot, planName, {
                readOnly: true,
                loadFromTarget: true,
            });
            return await recovery.settle(location.plan);
        };
        const committed = await settle();
        if (committed !== false) return await withoutRetainedCheckoutSource(() => canonical(committed));
        await recovery.assertOriginalDocumentAvailable();
        const result = await run();
        await settle();
        return result;
    });
}

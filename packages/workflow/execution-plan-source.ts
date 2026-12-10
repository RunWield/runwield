import {
    checkoutExecutionDocuments,
    type LoadedCanonicalExecutionPlanSource,
} from "@runwield/plans/checkout-execution-documents";
import { getPlanFrontMatterRevisionForText, getPlanRevisionForText } from "@runwield/plans/format";

interface ExecutionPlanSnapshot {
    revision: string;
    frontMatterRevision?: string;
    attrs: { planId?: string };
}

interface RetainedExecutionApproval {
    revision: string;
    planId?: string;
}

interface ExecutionPlanSourceEvidence {
    snapshot: ExecutionPlanSnapshot | null;
    retainedApproval?: RetainedExecutionApproval;
    missingMessage?: string;
}

/** Read the Plan bytes for materialization under the execution transition's lock. */
export async function readExecutionPlanSource(
    projectRoot: string,
    planName: string,
    { snapshot, retainedApproval, missingMessage }: ExecutionPlanSourceEvidence,
): Promise<LoadedCanonicalExecutionPlanSource> {
    const source = await checkoutExecutionDocuments.inspect(projectRoot, planName);
    if (source.kind !== "loaded") {
        throw new Error(
            missingMessage ||
                `Cannot load canonical Project Plan ${source.relativePath}: ${source.reason || source.kind}`,
        );
    }
    if (
        retainedApproval &&
        (snapshot?.revision !== retainedApproval.revision ||
            snapshot.attrs.planId !== retainedApproval.planId ||
            source.attrs.planId !== retainedApproval.planId ||
            (await getPlanRevisionForText(source.markdown)) !== retainedApproval.revision)
    ) {
        throw new Error("Plan revision changed after approval. Open the saved Plan before starting execution.");
    }
    // Reuse the Plans front matter revision so a user edit to the body can travel with the approved Plan.
    const actualRevision = await getPlanFrontMatterRevisionForText(source.markdown);
    if (snapshot?.frontMatterRevision && snapshot.frontMatterRevision !== actualRevision) {
        throw new Error(
            `Plan ${planName} had its front matter change while preparing execution; reload the Plan and start execution again.`,
        );
    }
    return source;
}

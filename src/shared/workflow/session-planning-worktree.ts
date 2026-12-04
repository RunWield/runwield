import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { projects } from "@runwield/projects";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { preparePlanWorkflow } from "../../plan-store/index.ts";
import { getPlanRevisionForText, mergeFrontMatterText, planDocumentMarkdown } from "@runwield/plans/format";

import {
    executionWorktreePathExists,
    readLegacyActiveCheckoutWorktree,
} from "@runwield/project-runtime/retained-worktrees";
import { recoverMissingExecutionWorktree } from "./execution-worktree-rescue.ts";
import { isPublicationCleanupPending } from "@runwield/workflow/publication";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { checkoutExecutionDocuments } from "@runwield/plans/checkout-execution-documents";
import { ensureEpicBranch } from "./epic-branch.ts";
import { preparePlanningWorktreeForPlan } from "./planning-worktree.ts";

/** Prepare the authoritative Plan document immediately before a workflow session starts. */
export async function prepareSessionPlanningWorktree(projectRoot: string, planName: string, expectedRevision?: string) {
    if (checkoutPlanAccess.hasCanonicalAccess()) return await preparePlanWorkflow(projectRoot, planName);
    await preparePlanWorkflow(projectRoot, planName);
    const registryRoot = projects.checkout.primaryRoot(projectRoot);
    const attempt = await readLegacyActiveCheckoutWorktree(registryRoot, planName);
    if (
        attempt &&
        !isPublicationCleanupPending(attempt.publication) &&
        !(await executionWorktreePathExists(attempt.path))
    ) {
        await recoverMissingExecutionWorktree(registryRoot, attempt);
    }
    const location = await checkoutPlanLocations.inspect(projectRoot, planName);
    const staleApproval = () =>
        new Error("Plan revision changed after approval. Open the saved Plan before starting execution.");
    if (expectedRevision && location.plan?.revision !== expectedRevision) throw staleApproval();
    if (
        !location.plan ||
        (!location.planningNotStarted && !checkoutPlanLocations.needsSessionPlanningWorktree(location.plan.attrs)) ||
        !(await isGitRepository(location.registryRoot))
    )
        return location;

    if (location.plan.attrs.parentPlan) {
        await ensureEpicBranch(location.registryRoot, location.plan.attrs.parentPlan, { seedChildren: false });
    }
    const planning = await preparePlanningWorktreeForPlan(location.registryRoot, planName, location.plan.attrs);
    // Sequence review can save the approved child in its parent's worktree before the child has its own.
    if (location.parentDocument && !planning.reused) {
        const markdown = planDocumentMarkdown(
            mergeFrontMatterText(location.plan.markdown, { planId: planning.plan.attrs.planId }),
        );
        const result = await checkoutExecutionDocuments.materialize({
            executionCwd: planning.entry.path,
            planName,
            canonicalSource: {
                kind: "loaded",
                ...location.plan,
                attrs: { ...location.plan.attrs, planId: planning.plan.attrs.planId },
                markdown,
                relativePath: `docs/plans/${planName}.md`,
            },
            replaceFromCanonical: true,
        });
        if (!["present", "restored", "reconciled"].includes(result.kind)) {
            throw new Error(result.reason || `Cannot prepare the saved child Plan ${planName}.`);
        }
        const plan = await checkoutPlanDocuments.open(planning.entry.path).load(planName);
        if (expectedRevision) expectedRevision = await getPlanRevisionForText(markdown);
        if (expectedRevision && plan?.revision !== expectedRevision) throw staleApproval();
        if (plan) planning.plan = plan;
    }
    if (expectedRevision && planning.plan.revision !== expectedRevision) throw staleApproval();
    return { ...location, documentRoot: planning.entry.path, plan: planning.plan, planningNotStarted: false };
}

import { checkoutWorkflowPreparation } from "./checkout-workflow-preparation.ts";
import { checkoutPlanLocations, type CheckoutPlanLocation } from "./checkout-plan-locations.ts";
import { recoverMissingExecutionCheckoutForPlanning } from "./retained-plan-location.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { checkoutPlanAccess } from "./checkout-access.ts";

import { getPlanRevisionForText, mergeFrontMatterText, parsePlanFrontMatter, planDocumentMarkdown } from "./format.ts";

import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { checkoutExecutionDocuments } from "./checkout-execution-documents.ts";
import { checkoutEpicBranches } from "./checkout-epic-branches.ts";
import { packageWorkflowLocks } from "./project-workflow-scope.ts";
import { updateRetainedPlanFrontMatter } from "./checkout-plan-writes.ts";
import { preparePlanningWorktreeForPlan } from "./planning-worktree.ts";
import { reconcileSiblingScopes } from "./planning-sibling-scopes.ts";

export type { SiblingScopeRequest } from "./planning-sibling-scopes.ts";

export interface SessionPlanningRequest {
    /** Checkout from which the user starts the Session. */
    projectRoot: string;
    planName: string;
    /** Revision approved or shown to the user before starting retained execution. */
    expectedRevision?: string;
}

export interface SelectedPlanningRequest {
    projectRoot: string;
    planName: string;
    /** Plan location returned by the host's passive selection. */
    location: CheckoutPlanLocation;
}

/** Prepare the authoritative Plan document immediately before a workflow session starts. */
async function prepareSession({
    projectRoot,
    planName,
    expectedRevision,
}: SessionPlanningRequest): Promise<CheckoutPlanLocation> {
    const saved = await checkoutPlanLocations.inspect(projectRoot, planName);
    if (saved.access) {
        if (expectedRevision && saved.plan?.revision !== expectedRevision)
            throw new Error("Plan revision changed after approval. Open the saved Plan before starting execution.");
        return saved;
    }
    await checkoutWorkflowPreparation.prepareWorkflow(projectRoot, planName);
    await recoverMissingExecutionCheckoutForPlanning(projectRoot, planName);
    let location = await checkoutPlanLocations.inspect(projectRoot, planName);
    const staleApproval = () =>
        new Error("Plan revision changed after approval. Open the saved Plan before starting execution.");
    if (expectedRevision && location.plan?.revision !== expectedRevision) throw staleApproval();
    if (
        !location.plan ||
        (!location.planningNotStarted && !checkoutPlanLocations.needsSessionPlanningWorktree(location.plan.attrs)) ||
        !(await isGitRepository(location.registryRoot))
    )
        return location;

    const selected = location.plan;
    if (
        selected.attrs.inheritEpicTargetBranch === false &&
        parsePlanFrontMatter(selected.markdown).attrs.inheritEpicTargetBranch !== false
    ) {
        const saved = await updateRetainedPlanFrontMatter(
            location.documentRoot,
            planName,
            { inheritEpicTargetBranch: false },
            {},
            { expectedRevision: selected.revision, expectedPlanId: selected.attrs.planId },
        );
        location = await checkoutPlanLocations.inspect(projectRoot, planName);
        if (!location.plan || location.plan.revision !== saved.revision) throw staleApproval();
        if (expectedRevision) expectedRevision = saved.revision;
    }
    const plan = location.plan;
    if (!plan) throw staleApproval();
    if (plan.attrs.parentPlan && plan.attrs.inheritEpicTargetBranch !== false) {
        await checkoutEpicBranches.prepare(location.documentRoot, plan.attrs.parentPlan, {
            forChildPlanning: true,
        });
    }
    const planning = await preparePlanningWorktreeForPlan(location.documentRoot, planName, plan.attrs);
    // Sequence review can save the approved child in its parent's worktree before the child has its own.
    if (location.parentDocument && !planning.reused) {
        const markdown = planDocumentMarkdown(
            mergeFrontMatterText(plan.markdown, { planId: planning.plan.attrs.planId }),
        );
        const result = await checkoutExecutionDocuments.materialize({
            executionCwd: planning.entry.path,
            planName,
            canonicalSource: {
                attrs: { ...plan.attrs, planId: planning.plan.attrs.planId },
                markdown,
            },
            replaceFromCanonical: true,
        });
        if (!["present", "restored", "reconciled"].includes(result.kind)) {
            throw new Error(result.reason || `Cannot prepare the saved child Plan ${planName}.`);
        }
        const preparedPlan = await checkoutPlanDocuments.open(planning.entry.path).load(planName);
        if (expectedRevision) expectedRevision = await getPlanRevisionForText(markdown);
        if (expectedRevision && preparedPlan?.revision !== expectedRevision) throw staleApproval();
        if (preparedPlan) planning.plan = preparedPlan;
    }
    if (expectedRevision && planning.plan.revision !== expectedRevision) throw staleApproval();
    return { ...location, documentRoot: planning.entry.path, plan: planning.plan, planningNotStarted: false };
}

/** Prepare an explicitly selected Plan when its authority requires further setup. */
async function prepareSelected({ projectRoot, planName, location }: SelectedPlanningRequest): Promise<void> {
    const { access, plan: observed } = location;
    const planId = observed?.attrs.planId;
    if (!planId) throw new Error("The selected Plan is unavailable for preparation.");
    if (access) {
        if (location.planningNotStarted === undefined) return;
        await checkoutPlanAccess.withAccess(
            projectRoot,
            access,
            () =>
                packageWorkflowLocks([planName], async () => {
                    const admitted = await checkoutPlanLocations.inspect(projectRoot, planName);
                    const current = admitted.plan;
                    if (
                        !admitted.access ||
                        current?.attrs.planId !== planId ||
                        current.revision !== observed.revision
                    ) {
                        throw new Error(
                            "The selected Plan changed after inspection. Reload it before preparing a checkout.",
                        );
                    }
                    await preparePlanningWorktreeForPlan(projectRoot, planName, current.attrs);
                }),
            planName,
        );
        return;
    }

    const prepared = await prepareSession({ projectRoot, planName });
    if (prepared.plan?.attrs.planId !== planId || prepared.planningNotStarted) {
        throw new Error("Core planning preparation did not preserve the selected Plan identity. Retry planning.");
    }
}

/** Prepare selected checkout Plans and their related planning documents. */
export const checkoutPlanning = { prepareSession, prepareSelected, reconcileSiblingScopes } as const;

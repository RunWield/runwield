import type { PlanFrontMatter } from "./index.ts";
import type { PlanTextLoaded } from "./project-plan-catalog.ts";
import type { PackageWorkflowInput } from "./store.ts";
import { planHistoryFiles } from "./history-files.ts";
import { packageDocumentText, type PackageInputReference } from "./file-snapshots.ts";
import { retainPlanReviewOperationResult, type SharedPlanReviewActionResult } from "./operation-receipts.ts";
import { projectPlanFiles, type PackagePlanTarget } from "./project-plan-files.ts";
import {
    currentPackageProject,
    currentPackageSelection,
    packageWorkflowLocks,
    selectedPackage,
} from "./project-workflow-scope.ts";
import {
    commitPlanPackageBatch,
    packageWorkflowRevision,
    readPlanPackagePublication,
    updatePlanPackageMetadata,
    type PackageWorkflowEvidence,
} from "./package-storage.ts";
import { journalPackageMetadataWrite } from "./transition-journal.ts";

export { packageWorkflowLocks, selectedPackage };

export async function loadPackageWorkflowPlan(planName: PackagePlanTarget): Promise<PlanTextLoaded> {
    return await projectPlanFiles.forOwner(currentPackageProject()!).readWorkflow(planName, currentPackageSelection());
}

interface PackageWorkflowMetadataWrite {
    text: string;
    input: PackageWorkflowInput;
    result?: SharedPlanReviewActionResult;
}

type PlanWorkflowMilestone = "approved" | { delivered: PackageInputReference };

interface CommittedPackageWorkflowVersion {
    planId: string;
    revision: string;
    controllerRevision: number;
}

export async function updatePackageWorkflowMetadata(
    planName: PackagePlanTarget,
    updates: Partial<PlanFrontMatter>,
    expectedRevision?: string,
    workflowUpdate?: PackageWorkflowEvidence,
    milestone?: PlanWorkflowMilestone,
    reviewedContext?: PackageWorkflowMetadataWrite,
) {
    return await packageWorkflowLocks([planName], async () => {
        await writePackageWorkflowMetadata(
            planName,
            updates,
            expectedRevision,
            workflowUpdate,
            milestone,
            reviewedContext,
        );
        return (await loadPackageWorkflowPlan(planName))!.attrs;
    });
}

/** Commit only metadata and return its exact revision without reloading the Plan. */
export async function commitPackageWorkflowMetadata(
    planName: PackagePlanTarget,
    updates: Partial<PlanFrontMatter>,
    expectedRevision: string,
    workflowUpdate?: PackageWorkflowEvidence,
    milestone?: PlanWorkflowMilestone,
): Promise<string> {
    return (await commitPackageWorkflowVersion(planName, updates, expectedRevision, workflowUpdate, milestone))
        .revision;
}

/** Return the exact generation saved by the package writer. */
export async function commitPackageWorkflowVersion(
    planName: PackagePlanTarget,
    updates: Partial<PlanFrontMatter>,
    expectedRevision: string,
    workflowUpdate?: PackageWorkflowEvidence,
    milestone?: PlanWorkflowMilestone,
): Promise<CommittedPackageWorkflowVersion> {
    return await packageWorkflowLocks([planName], async () => {
        const committed = await writePackageWorkflowMetadata(
            planName,
            updates,
            expectedRevision,
            workflowUpdate,
            milestone,
        );
        if (!committed) throw new Error("Package workflow metadata did not commit.");
        return committed;
    });
}

async function writePackageWorkflowMetadata(
    planName: PackagePlanTarget,
    updates: Partial<PlanFrontMatter>,
    expectedRevision?: string,
    workflowUpdate?: PackageWorkflowEvidence,
    milestone?: PlanWorkflowMilestone,
    reviewedContext?: PackageWorkflowMetadataWrite,
) {
    const current = (await selectedPackage(planName))!;
    const view = (await loadPackageWorkflowPlan(planName))!;
    if (expectedRevision !== undefined && view.revision !== expectedRevision)
        throw new Error("Package input changed before the metadata write.");
    const identity = currentPackageProject()!;
    const files = projectPlanFiles.forOwner(identity);
    const metadataUpdate = await files.prepareWorkflowMetadataUpdate(
        current,
        view.attrs,
        updates,
        workflowUpdate,
        Boolean(milestone),
    );
    const { definition, controller, workflow } = metadataUpdate;
    const eventPackage = {
        documents: current.documents,
        metadata: { ...current.metadata, ...metadataUpdate, revision: current.metadata.revision + 1 },
    };
    let history = current.metadata.history;
    const historyFiles = planHistoryFiles.forOwner(identity);
    const ownReview = workflow.review?.inputs.find((input) => input.planId === current.metadata.planId);
    const delivery = workflow.delivery;
    if (milestone === "approved") {
        if (!ownReview) throw new Error("Approval requires retained Plan documents.");
        history = await historyFiles.capture(
            eventPackage,
            { milestone: "approved", at: controller.updatedAt || new Date().toISOString(), reason: "" },
            ownReview,
        );
    } else if (milestone) {
        history = await historyFiles.capture(
            eventPackage,
            {
                milestone: "delivered",
                at: controller.verifiedAt || new Date().toISOString(),
                reason: "Confirmed publication",
            },
            milestone.delivered,
        );
    } else if (delivery && delivery.source.inputId !== current.metadata.workflow?.delivery?.source.inputId) {
        const manifest = await readPlanPackagePublication(identity, delivery.source);
        const member = manifest.members.find((member) => member.metadata.planId === current.metadata.planId);
        if (!member) throw new Error("Delivery omits its Plan input.");
        history = await historyFiles.capture(
            eventPackage,
            { milestone: "delivered", at: delivery.verifiedAt, reason: delivery.mode },
            member.input,
        );
    } else if (
        definition.status !== current.metadata.definition.status &&
        ["user_verified", "closed_without_verification"].includes(definition.status)
    ) {
        history = await historyFiles.capture(eventPackage, {
            milestone: "closed",
            at:
                definition.userVerifiedAt ||
                definition.closedWithoutVerificationAt ||
                definition.epicDoneEnoughAt ||
                new Date().toISOString(),
            reason:
                definition.status === "user_verified"
                    ? definition.userVerificationNote || definition.status
                    : definition.closedWithoutVerificationReason ||
                      definition.epicDoneEnoughSummary ||
                      definition.status,
        });
    }
    const update = { ...metadataUpdate, history };
    const change = reviewedContext
        ? await files.prepareReviewInvalidation(current, { kind: "review-commit" })
        : undefined;
    const reopened = change ? { ...current.metadata, ...change, revision: current.metadata.revision + 1 } : undefined;
    const nextMetadata = { ...eventPackage.metadata, history };
    await journalPackageMetadataWrite(current.metadata, nextMetadata, reopened);
    if (reviewedContext) {
        const previous = packageDocumentText(current.documents);
        const inputs = await files.retainedReviewWrites(current, reviewedContext.input);
        if (reviewedContext.result) retainPlanReviewOperationResult(reviewedContext.result);
        await commitPlanPackageBatch(
            identity,
            [
                {
                    before: { metadata: current.metadata, documents: previous },
                    metadata: nextMetadata,
                    documents: { ...previous, "context.md": reviewedContext.text },
                },
            ],
            { inputs, reopened },
        );
        return;
    }
    const metadata = await updatePlanPackageMetadata(
        identity,
        current.metadata.planId,
        current.metadata.revision,
        update,
        expectedRevision,
    );
    return {
        planId: metadata.planId,
        revision: packageWorkflowRevision({ ...current, metadata }),
        controllerRevision: metadata.revision,
    };
}

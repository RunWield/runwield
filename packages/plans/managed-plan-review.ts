import { randomUUID } from "node:crypto";
import { normalizePlanId } from "@runwield/plan-storage-format";
import type { IndividualReviewDecisionOptions } from "./individual-review.ts";
import type { SequenceChildInput, SequenceReviewDecision } from "./lifecycle.ts";
import type { SequenceReviewDocument } from "./live-review.ts";
import { listManagedPlans } from "./managed-plan-catalog.ts";
import {
    managedLocator,
    managedPlanClient,
    mutateManagedPlan,
    readManagedActivePlanById,
    readManagedPlan,
    readManagedRetainedExecution,
} from "./managed-plan-client.ts";
import {
    currentManagedPlanSelection,
    withManagedPlanSelection,
    type ManagedPlanSelection,
} from "./managed-plan-scope.ts";
import { withManagedProjectConnection } from "./managed-project-connection.ts";
import type { ReviewAnswerReference } from "./lifecycle.ts";
import {
    operationHash,
    projectPlanReviewApproval,
    type AcceptedReviewAnswer,
    type SharedPlanReviewActionResult,
} from "./operation-receipts.ts";
import { ProjectStoreRequestRefusedError, sameProjectStoreBinding } from "./project-store-wire.ts";
import { PlanAccessMismatchError, ProjectStorePreconditionError } from "./store-errors.ts";

/** Resolve the admitted owner, Plan ID and current revision for a managed reference. */
export async function selectManagedPlan(cwd: string, reference: string, byId = false): Promise<ManagedPlanSelection> {
    return await withManagedProjectConnection(async () => {
        const owner = await managedPlanClient(cwd, true);
        const retained = await readManagedRetainedExecution(cwd, reference);
        if (
            retained &&
            (!byId || retained.planId === reference) &&
            !retained.cleanupComplete &&
            !retained.abandonmentComplete
        )
            return {
                kind: "managed-plan",
                binding: owner.binding,
                planId: retained.planId,
                planName: retained.planName,
                retainedAttemptId: retained.attempt.id,
                revision: operationHash(JSON.stringify(retained.controller)),
            };
        const plan = byId ? await readManagedActivePlanById(cwd, reference) : await readManagedPlan(cwd, reference);
        if (!plan?.attrs.planId || !plan.revision)
            throw new Error("No canonical Plan or unfinished retained execution matches the requested reference.");
        if (byId && plan.attrs.planId !== reference)
            throw new PlanAccessMismatchError("Managed Plan identity changed during selection.");
        const catalog = await listManagedPlans(cwd);
        const entry = catalog.find((item) => item.attrs.planId === plan.attrs.planId);
        if (!entry) throw new Error("Managed Plan identity changed during selection.");
        return {
            kind: "managed-plan",
            binding: owner.binding,
            planId: plan.attrs.planId,
            planName: entry.name,
            revision: plan.revision,
        };
    });
}
/** Revalidate the selected owner and revision before using that Plan. */
export async function withManagedPlan<T>(
    cwd: string,
    selection: ManagedPlanSelection,
    run: () => Promise<T>,
): Promise<T> {
    return await withManagedProjectConnection(async () => {
        const current = await selectManagedPlan(cwd, selection.planId, true);
        const admissionChanged = "Managed Plan admission changed; reload the current Plan.";
        if (
            !sameProjectStoreBinding(current.binding, selection.binding) ||
            current.planId !== selection.planId ||
            current.planName !== selection.planName ||
            current.retainedAttemptId !== selection.retainedAttemptId
        )
            throw new PlanAccessMismatchError(admissionChanged);
        if (current.revision !== selection.revision) throw new Error(admissionChanged);
        const retained = current.retainedAttemptId
            ? await readManagedRetainedExecution(cwd, current.planId, current.retainedAttemptId)
            : undefined;
        return await withManagedPlanSelection(cwd, current, retained, run);
    });
}
/** Submit the displayed individual decision to its owner and return the settled answer. */
export async function applyManagedReview(
    options: IndividualReviewDecisionOptions,
    disposition?: "prepare_execution",
): Promise<SharedPlanReviewActionResult> {
    return await withManagedProjectConnection(async () => {
        if (!options.packageInput) throw new Error("Review requires its retained input.");
        if (!options.trustedClassification) throw new Error("Review classification is required.");
        const planId =
            options.reviewEvidence?.planId ??
            options.originalAttrs.planId ??
            (await selectManagedPlan(options.cwd, options.planName)).planId;
        if (options.expectedSessionId && options.reviewEvidence?.runwieldSessionId !== options.expectedSessionId)
            return { approved: false, feedback: "Review Session changed.", cancellationReason: "stale_plan_review" };
        const committed = await mutateManagedPlan(
            options.cwd,
            {
                kind: "review-decision",
                operationId: options.operationId ?? randomUUID(),
                planId,
                expectedRevision: options.planRevision,
                input: options.packageInput,
                decision: options.decision,
                sourceStatus: options.originalAttrs.status,
                sourceMarkdown: options.planWithFrontMatter,
                controllerRevision: options.expectedControllerRevision ?? null,
                ...(options.reviewDocumentRevision &&
                    options.packageInput.reviewDocumentsRevision && {
                        reviewDocumentRevision: options.reviewDocumentRevision,
                    }),
                classification: options.trustedClassification,
                workKind: options.trustedWorkKind ?? null,
                ...(options.reviewEvidence && { sourceWorktree: options.reviewEvidence.worktree }),
            },
            "explicit",
            disposition,
        ).catch((error) => {
            if (error instanceof ProjectStorePreconditionError) return null;
            throw error;
        });
        if (!committed)
            return {
                approved: false,
                feedback: "Plan review evidence changed. Reopen the review.",
                cancellationReason: "stale_plan_review",
            };
        const id = normalizePlanId(planId) ?? undefined;
        if (committed.reviewResult) {
            const { approved, conversationTurn, feedback, approvalAction, planAttrs } = committed.reviewResult;
            return {
                approved,
                conversationTurn,
                feedback,
                approvalAction,
                planId: id,
                revision: committed.revision,
                ...(approved && planAttrs && { planAttrs: projectPlanReviewApproval(planAttrs) }),
            };
        }
        // Legacy peers returned a revision-only receipt. Use the original reviewed evidence for its handoff.
        const approved = !options.decision.conversationTurn && options.decision.approved === true;
        const { executionAgent, collaborationRecommendation } = options.decision;
        const policy =
            (executionAgent === "engineer" || executionAgent === "frontend-engineer") &&
            (collaborationRecommendation === "autonomous" || collaborationRecommendation === "pair")
                ? { executionAgent, collaborationRecommendation }
                : {};
        const approval =
            approved &&
            projectPlanReviewApproval({
                ...options.originalAttrs,
                status: "approved",
                classification: options.trustedClassification,
                workKind: options.trustedWorkKind ?? options.originalAttrs.workKind,
                ...(options.trustedClassification === "PROJECT"
                    ? { executionAgent: undefined, collaborationRecommendation: undefined, frontend: undefined }
                    : policy),
            });
        return {
            approved,
            conversationTurn: options.decision.conversationTurn,
            feedback: options.decision.feedback,
            approvalAction: options.decision.approvalAction,
            planId: id,
            revision: committed.revision,
            ...(approval && { planAttrs: approval }),
        };
    });
}

/** Use the current connection's read-only access, including when the host has just reconnected. */
async function lookupManagedReviewAnswer(
    cwd: string,
    { planId, operationId, documentRevision, decisionDigest }: ReviewAnswerReference,
    kind: "lookup-review-decision" | "resume-review-decision",
) {
    return await withManagedProjectConnection(async () => {
        const owner = await managedPlanClient(cwd);
        if (!owner) return undefined;
        try {
            const { result } = await owner.execute({
                kind,
                planId,
                reviewOperationId: operationId,
                documentRevision,
                decisionDigest,
            });
            return "reviewCommitted" in result ? result : undefined;
        } catch (error) {
            // Older owners reject commands they do not recognize.
            if (error instanceof ProjectStoreRequestRefusedError && error.status === 400) {
                if (kind === "resume-review-decision")
                    throw new Error(
                        "Update the connected RunWield Plan owner and reconnect to resume submitted approvals.",
                        { cause: error },
                    );
                return undefined;
            }
            throw error;
        }
    });
}

/** Confirm acceptance without requesting the workflow outcome. */
export async function hasManagedReviewAnswer(cwd: string, reference: ReviewAnswerReference): Promise<boolean> {
    return (await lookupManagedReviewAnswer(cwd, reference, "lookup-review-decision"))?.reviewCommitted === true;
}

/** Read the owner's original decision and handoff after a Session loses its acknowledgement. */
export async function readManagedReviewAnswer(
    cwd: string,
    reference: ReviewAnswerReference,
): Promise<AcceptedReviewAnswer | undefined> {
    return (await lookupManagedReviewAnswer(cwd, reference, "resume-review-decision"))?.answer;
}

/** Read the Sequence and its members from the managed owner. */
export async function snapshotManagedSequence(cwd: string, name: string, planId?: string) {
    return await withManagedProjectConnection(async () => {
        const selected = await selectManagedPlan(cwd, planId ?? name, planId !== undefined);
        const owner = await managedPlanClient(cwd, true);
        const result = (await owner.execute({ kind: "sequence-snapshot", planId: selected.planId })).result;
        if (!("sequenceDocuments" in result)) throw new Error("Owner returned another Sequence snapshot.");
        return result.sequenceDocuments.map((document) => ({
            ...document,
            planPath: managedLocator(cwd, document.planPath),
        }));
    });
}
/** Ask the owner to prepare the child inputs for Sequence review. */
export async function prepareManagedSequence(cwd: string, name: string, inputs?: SequenceChildInput[]) {
    return await withManagedProjectConnection(async () => {
        const current = currentManagedPlanSelection();
        const selected =
            current?.planName === name
                ? await selectManagedPlan(cwd, current.planId, true)
                : await selectManagedPlan(cwd, name);
        await mutateManagedPlan(cwd, {
            kind: "prepare-sequence",
            planId: selected.planId,
            operationId: randomUUID(),
            expectedRevision: selected.revision,
            inputs: inputs ?? null,
        });
        return await snapshotManagedSequence(cwd, selected.planName, selected.planId);
    });
}
interface ManagedSequenceReviewOptions {
    cwd: string;
    documents: SequenceReviewDocument[];
    decision: SequenceReviewDecision;
    operationId?: string;
}

async function commitManagedSequenceDecision(options: ManagedSequenceReviewOptions) {
    const parent = options.documents[0];
    if (!parent) throw new Error("Sequence review has no parent.");
    const receipt = await mutateManagedPlan(options.cwd, {
        kind: "sequence-decision",
        planId: parent.planId,
        operationId: options.operationId ?? randomUUID(),
        expectedRevision: parent.revision,
        documents: options.documents,
        decision: options.decision,
    });
    return { planId: parent.planId, operationId: receipt.operationId };
}

/** Public review returns the owner-projected decision and keeps the private receipt identity. */
export async function applyManagedSequenceReview(options: ManagedSequenceReviewOptions) {
    return await withManagedProjectConnection(async () => {
        const reference = await commitManagedSequenceDecision(options);
        const owner = await managedPlanClient(options.cwd, true);
        const { result } = await owner.execute({ kind: "read-sequence-result", ...reference, projection: "review" });
        if (!("sequenceReview" in result)) throw new Error("Owner returned another Sequence review result.");
        return { ...result.sequenceReview, managedSequenceOperationId: reference.operationId };
    });
}

/** Fetch the exact saved dispatch data only when a workflow needs to continue. */
export async function readManagedSequenceHandoff(cwd: string, planId: string, operationId: string) {
    const owner = await managedPlanClient(cwd, true);
    const { result } = await owner.execute({ kind: "read-sequence-result", planId, operationId });
    if (!("sequenceResult" in result)) throw new Error("Owner returned another Sequence result.");
    return result.sequenceResult;
}

/** Settle a managed decision and return the unprojected result for its initiating workflow. */
export async function applyManagedSequenceForHandoff(options: ManagedSequenceReviewOptions) {
    return await withManagedProjectConnection(async () => {
        const { planId, operationId } = await commitManagedSequenceDecision(options);
        return await readManagedSequenceHandoff(options.cwd, planId, operationId);
    });
}

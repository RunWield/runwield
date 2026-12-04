import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import type { LoadedPlan } from "@runwield/plans/project-plan-catalog";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { managedReviewSourceStillMatches } from "@runwield/plans/managed-plan-client";
import { managedPlanStoreActive, withManagedProjectConnection } from "@runwield/plans/managed-project-connection";
import type {
    SequenceChildInput,
    SequenceReviewDecision,
    PlanSequenceDocumentDecision,
} from "@runwield/plans/lifecycle";
import { currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import {
    retainedReviewTextRevision,
    sequenceMemberStillMatches,
    type SequenceReviewDocument,
    type IndividualReviewSource,
} from "@runwield/plans/live-review";
import {
    assertLegacyPackageSequenceMember,
    assertSequenceMemberAvailable,
    assertSequenceMemberDecision,
    assertSequenceMembers,
    checkSequenceDecisionTabs,
    commitPackageSequenceReview,
    sameSequenceMemberOrder,
    snapshotPackageSequenceReview,
    snapshotRetainedSequenceReview,
    validatePackageSequenceReviewDecision,
    commitRetainedSequenceReview,
    type SequenceReviewCommit,
} from "@runwield/plans/sequence-review";
import {
    applyManagedSequenceForHandoff,
    prepareManagedSequence,
    snapshotManagedSequence,
} from "@runwield/plans/managed-plan-review";
import type { SequenceReviewResult } from "@runwield/plans/operation-receipts";
import { ensurePlanIdentity } from "./index.ts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { join, relative } from "node:path";
import { resolvePlanExecutionPolicy, isSequencePlan } from "@runwield/plans/format";

import {
    loadPlanActionEvidence,
    readApprovedExecutionEvidence,
    SAVED_APPROVAL_CHANGED,
} from "../shared/workflow/plan-actions.ts";
import { recordSequenceReviewTransitionOutcome } from "./transitions.ts";
import { workflowEvents } from "@runwield/workflow/events";
import { emitSystemStatus, type HostedSession } from "@runwield/session-runtime/host";

export type SequenceDocumentDecision = PlanSequenceDocumentDecision;

type StoredPlan = LoadedPlan & { name: string };

async function requirePlan(cwd: string, name: string): Promise<StoredPlan> {
    const plan = await checkoutPlanDocuments.open(cwd).load(name);
    if (!plan) throw new Error(`Plan not found: ${name}. Write every child before submitting the Sequence.`);
    assertSequenceMemberAvailable({ name, attrs: plan.attrs });
    return {
        ...plan,
        name: currentPackageSelection()
            ? name
            : relative(join(cwd, "docs/plans"), plan.path).replace(/\\/g, "/").replace(/\.md$/, ""),
    };
}

async function sequenceMembers(cwd: string, planName: string): Promise<StoredPlan[]> {
    return await withProjectRuntimeReadScope(async () => {
        const parent = await requirePlan(cwd, planName);
        if (!isSequencePlan(parent.attrs)) throw new Error("Grouped review requires PROJECT type: sequence.");
        const children = await checkoutPlanDocuments.open(cwd).children(planName);
        const members: StoredPlan[] = [];
        for (const child of children) members.push(await requirePlan(cwd, child.name));
        assertSequenceMembers(planName, parent, members);
        return [parent, ...members];
    });
}

/** Materialize missing identities and declared policy, then freeze the whole review set. */
export async function prepareSequenceReview(
    cwd: string,
    planName: string,
    inputs?: SequenceChildInput[],
): Promise<SequenceReviewDocument[]> {
    if (managedPlanStoreActive()) return await prepareManagedSequence(cwd, planName, inputs);
    if (checkoutPlanAccess.requiresWorkflow(cwd))
        return await checkoutPlanAccess.withWorkflow(cwd, planName, () => prepareSequenceReview(cwd, planName, inputs));
    const members = await sequenceMembers(cwd, planName);
    if (inputs) {
        if (inputs.length !== members.length - 1) throw new Error("Submit every child of the Sequence exactly once.");
        for (let index = 0; index < inputs.length; index++) {
            const child = await requirePlan(cwd, inputs[index].planName);
            if (child.path !== members[index + 1].path) {
                throw new Error("Submitted children do not match the Sequence's complete execution order.");
            }
            const policy = resolvePlanExecutionPolicy({ ...child.attrs, ...inputs[index] });
            if (!policy.ok) throw new Error(`Invalid policy for ${child.name}: ${policy.error}`);
        }
    }
    const canonical = currentPackageSelection();
    for (const [index, member] of members.entries()) {
        const identified = canonical ? member : await ensurePlanIdentity(cwd, member.name);
        const input = index > 0 ? inputs?.[index - 1] : undefined;
        if (input?.executionAgent || input?.collaborationRecommendation) {
            if (canonical && !member.attrs.planId) throw new Error(`Sequence member ${member.name} has no Plan ID.`);
            await checkoutPlanUpdates.saveDefinition(
                cwd,
                member.name,
                {
                    ...(input.executionAgent ? { executionAgent: input.executionAgent } : {}),
                    ...(input.collaborationRecommendation
                        ? { collaborationRecommendation: input.collaborationRecommendation }
                        : {}),
                },
                {
                    expectedRevision: identified.revision,
                    ...(canonical && { expectedPlanId: member.attrs.planId }),
                },
            );
        }
    }
    return await snapshotSequenceReview(cwd, planName);
}

export async function snapshotSequenceReview(cwd: string, planName: string): Promise<SequenceReviewDocument[]> {
    if (managedPlanStoreActive()) return await snapshotManagedSequence(cwd, planName);
    if (checkoutPlanAccess.requiresWorkflow(cwd))
        return await checkoutPlanAccess.withWorkflow(cwd, planName, () => snapshotSequenceReview(cwd, planName));
    if (currentPackageSelection()) return await snapshotPackageSequenceReview(cwd, planName);
    return await snapshotRetainedSequenceReview(cwd, planName, retainedSequenceEvidence(cwd));
}

function retainedSequenceEvidence(cwd: string) {
    return {
        childNames: async (parent: string) =>
            (await checkoutPlanDocuments.open(cwd).children(parent)).map(({ name }) => name),
        reviewEvidence: async (planId: string) => {
            const result = await loadPlanActionEvidence(cwd, planId);
            if (result.kind !== "success") throw new Error(result.message);
            return result.evidence;
        },
    };
}

function sequenceMemberReviewSource(cwd: string, document: SequenceReviewDocument): IndividualReviewSource {
    return {
        cwd,
        packageInput: document.packageInput,
        planName: document.planName,
        planPath: document.planPath,
        planWithFrontMatter: document.plan,
        planRevision: document.revision,
        originalAttrs: document.frontmatter,
        reviewEvidence: {
            planId: document.planId,
            status: document.frontmatter.status,
            worktree: { kind: "none" },
        },
    };
}

/** Prove every legacy tab's displayed bytes and workflow before accepting its historical browser revision. */
export async function legacySequenceReviewStillMatches(
    cwd: string,
    previous: SequenceReviewDocument[],
    current: SequenceReviewDocument[],
): Promise<boolean> {
    if (!previous.length || current.length !== previous.length) return false;
    if (!managedPlanStoreActive() && checkoutPlanAccess.requiresWorkflow(cwd))
        return await checkoutPlanAccess.withWorkflow(cwd, previous[0].planName, () =>
            legacySequenceReviewStillMatches(cwd, previous, current),
        );
    try {
        for (const [index, before] of previous.entries()) {
            const latest = current[index];
            if (!sequenceMemberStillMatches(latest, before)) return false;
            if (before.reviewRevision && latest.reviewRevision) {
                if (before.reviewRevision !== latest.reviewRevision) return false;
                continue;
            }
            if (!before.packageInput || !latest.packageInput) {
                if (
                    before.packageInput ||
                    latest.packageInput ||
                    retainedReviewTextRevision(before.plan) !== retainedReviewTextRevision(latest.plan)
                )
                    return false;
                continue;
            }
            if (managedPlanStoreActive()) {
                if (!(await managedReviewSourceStillMatches(sequenceMemberReviewSource(cwd, before)))) return false;
            } else {
                if (!currentPackageSelection()) return false;
                await assertLegacyPackageSequenceMember(before, "exact");
            }
        }
        return true;
    } catch {
        return false;
    }
}

/** Validate trusted snapshots before a transport acknowledges a group decision; commit checks again under locks. */
export async function validateSequenceReviewDecision(
    cwd: string,
    documents: SequenceReviewDocument[],
    decision: SequenceReviewDecision,
): Promise<void> {
    if (checkoutPlanAccess.requiresWorkflow(cwd))
        return await checkoutPlanAccess.withWorkflow(cwd, documents[0].planName, () =>
            validateSequenceReviewDecision(cwd, documents, decision),
        );
    if (currentPackageSelection()) return await validatePackageSequenceReviewDecision(cwd, documents, decision);
    const current = await snapshotSequenceReview(cwd, documents[0].planName);
    if (!sameSequenceMemberOrder(current, documents)) {
        throw new Error("Sequence membership or order changed. Refresh the complete review.");
    }
    const edits = checkSequenceDecisionTabs(documents, decision);
    for (const [index, doc] of current.entries()) {
        assertSequenceMemberDecision(doc, documents[index], edits, index > 0, false);
    }
}

export interface ApplySequenceReviewOptions extends SequenceReviewCommit {
    hostedSession?: HostedSession;
    operationId?: string;
}

/** Commit the human decision before any Session handoff. */
export async function applySequenceReviewDecision(options: ApplySequenceReviewOptions): Promise<SequenceReviewResult> {
    const { cwd, documents, decision, hostedSession, toolCallId, operationId } = options;
    const request = { cwd, documents, decision, toolCallId };
    if (managedPlanStoreActive()) {
        return await withManagedProjectConnection(async () => {
            const result = await applyManagedSequenceForHandoff({ cwd, documents, decision, operationId });
            if (hostedSession && toolCallId && result.workflowOutcome?.outcome === "approved_execute") {
                const { approval, planName } = result.workflowOutcome;
                if (!approval || !planName || !(await readApprovedExecutionEvidence(cwd, planName, approval))) {
                    emitSystemStatus(hostedSession, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
                    return result;
                }
            }
            return publishSequenceHandoff(result, hostedSession, toolCallId);
        });
    }
    if (documents[0] && checkoutPlanAccess.requiresWorkflow(cwd)) {
        return await checkoutPlanAccess.withWorkflow(cwd, documents[0].planName, () =>
            applySequenceReviewDecision(options),
        );
    }
    const { review, commit } = currentPackageSelection()
        ? await commitPackageSequenceReview(request)
        : await commitRetainedSequenceReview(request, retainedSequenceEvidence(cwd));
    if (commit) await recordSequenceReviewTransitionOutcome(cwd, documents[0].planName, commit);
    return publishSequenceHandoff(review, hostedSession, toolCallId);
}

function publishSequenceHandoff(
    result: SequenceReviewResult,
    hostedSession?: HostedSession,
    toolCallId?: string,
): SequenceReviewResult {
    const outcome = result.workflowOutcome;
    if (!hostedSession || !toolCallId || !outcome) return result;
    if (outcome.outcome === "approved_execute" && outcome.planName) {
        hostedSession.setWorkflowPlanName(outcome.planName);
    }
    try {
        workflowEvents(hostedSession).publish({ toolCallId, kind: "plan_written", payload: outcome });
    } catch (error) {
        return {
            ...result,
            cancellationReason: "sequence_handoff_failed",
            feedback: `The Sequence decision was saved, but its workflow handoff could not be published. Reopen the saved Sequence to retry. ${
                error instanceof Error ? error.message : String(error)
            }`,
        };
    }
    return result;
}

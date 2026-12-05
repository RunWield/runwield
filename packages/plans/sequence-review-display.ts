import { checkoutPlanUpdates } from "./checkout-plan-updates.ts";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import type { PlanIdentityPrecondition } from "./checkout-plan-writes.ts";
import type { SequenceChildInput, SequenceReviewDecision } from "./lifecycle.ts";
import { currentPackageSelection } from "./project-workflow-scope.ts";
import { retainedReviewTextRevision, sequenceMemberStillMatches, type SequenceReviewDocument } from "./live-review.ts";
import {
    assertLegacyPackageSequenceMember,
    assertSequenceMemberAvailable,
    assertSequenceMemberDecision,
    assertSequenceMembers,
    checkSequenceDecisionTabs,
    sameSequenceMemberOrder,
    snapshotPackageSequenceReview,
    snapshotRetainedSequenceReview,
    validatePackageSequenceReviewDecision,
    withRetainedSequenceMembers,
} from "./sequence-review.ts";
import { ensurePlanIdentity } from "./checkout-plan-identity.ts";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { join, relative } from "node:path";
import { resolvePlanExecutionPolicy, isSequencePlan } from "./format.ts";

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
    parentBinding?: PlanIdentityPrecondition,
): Promise<SequenceReviewDocument[]> {
    if (checkoutPlanAccess.requiresWorkflow(cwd))
        return await checkoutPlanAccess.withWorkflow(
            cwd,
            planName,
            () => prepareSequenceReview(cwd, planName, inputs, parentBinding),
            parentBinding?.expectedPlanId,
        );
    if (currentPackageSelection()) return await prepareMembers(cwd, planName, inputs, parentBinding);
    return await withRetainedSequenceMembers(cwd, planName, (lockedNames) =>
        prepareMembers(cwd, planName, inputs, parentBinding, lockedNames),
    );
}

async function prepareMembers(
    cwd: string,
    planName: string,
    inputs: SequenceChildInput[] | undefined,
    parentBinding: PlanIdentityPrecondition | undefined,
    lockedNames?: string[],
): Promise<SequenceReviewDocument[]> {
    const members = await sequenceMembers(cwd, planName);
    if (
        lockedNames &&
        (members.length !== lockedNames.length || members.some(({ name }, index) => name !== lockedNames[index]))
    )
        throw new Error("Sequence membership or order changed. Refresh the complete review.");
    const [parent] = members;
    if (
        (parentBinding?.expectedPlanId !== undefined && parent.attrs.planId !== parentBinding.expectedPlanId) ||
        (parentBinding?.expectedRevision !== undefined && parent.revision !== parentBinding.expectedRevision) ||
        (parentBinding?.expectedAnonymousRevision !== undefined &&
            (parent.attrs.planId || parent.revision !== parentBinding.expectedAnonymousRevision))
    )
        throw new Error("The bound Sequence Plan changed.");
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
    const memberIds: Array<string | undefined> = [];
    for (const [index, member] of members.entries()) {
        const planId = member.attrs.planId;
        const identified = canonical
            ? member
            : await ensurePlanIdentity(cwd, member.name, {
                  expectedPlanId: planId,
                  expectedRevision: member.revision,
                  expectedAnonymousRevision: planId ? undefined : member.revision,
              });
        const identifiedId = identified.attrs.planId;
        memberIds.push(identifiedId);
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
                    expectedPlanId: identifiedId,
                },
            );
        }
    }
    const documents = await snapshotSequenceReview(cwd, planName);
    if (
        documents.length !== members.length ||
        documents.some(({ planName, planId }, index) => planName !== members[index].name || planId !== memberIds[index])
    )
        throw new Error("Sequence membership or identity changed. Refresh the complete review.");
    return documents;
}

export async function snapshotSequenceReview(cwd: string, planName: string): Promise<SequenceReviewDocument[]> {
    if (checkoutPlanAccess.requiresWorkflow(cwd))
        return await checkoutPlanAccess.withWorkflow(cwd, planName, () => snapshotSequenceReview(cwd, planName));
    if (currentPackageSelection()) return await snapshotPackageSequenceReview(cwd, planName);
    return await snapshotRetainedSequenceReview(cwd, planName);
}

/** Prove every legacy tab's displayed bytes and workflow before accepting its historical browser revision. */
export async function legacySequenceReviewStillMatches(
    cwd: string,
    previous: SequenceReviewDocument[],
    current: SequenceReviewDocument[],
): Promise<boolean> {
    if (!previous.length || current.length !== previous.length) return false;
    if (checkoutPlanAccess.requiresWorkflow(cwd))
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

            if (!currentPackageSelection()) return false;
            await assertLegacyPackageSequenceMember(before, "exact");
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

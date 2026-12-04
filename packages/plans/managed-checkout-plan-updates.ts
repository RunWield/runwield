import { randomUUID } from "node:crypto";
import type { PlanFrontMatter } from "./document.ts";
import { appendPlanDeviation, type PlanDefinitionChanges, type PlanDeviationProposal } from "./format.ts";
import type { PlanHumanReviewMetadata } from "./lifecycle.ts";
import {
    mutateManagedPlan,
    readManagedActivePlanById,
    mutateManagedExecutionCheckpoint,
    readManagedPlan,
} from "./managed-plan-client.ts";
import { selectManagedPlan } from "./managed-plan-review.ts";
import { withManagedProjectConnection } from "./managed-project-connection.ts";
import { PlanAccessMismatchError } from "./store-errors.ts";

function assertManagedUpdateIdentity(
    name: string,
    planId: string,
    expectedName: string,
    expectedPlanId?: string,
): void {
    if (expectedPlanId !== undefined && (planId !== expectedPlanId || name !== expectedName))
        throw new PlanAccessMismatchError("The named Plan identity changed.");
}

async function readNamedManagedUpdateId(cwd: string, name: string, expectedPlanId?: string): Promise<string> {
    if (expectedPlanId !== undefined) {
        const plan = await readManagedActivePlanById(cwd, expectedPlanId);
        if (!plan) throw new Error("Managed Plan is unavailable.");
        assertManagedUpdateIdentity(plan.planName, plan.planId, name, expectedPlanId);
        return expectedPlanId;
    }
    const plan = await readManagedPlan(cwd, name);
    if (!plan?.attrs.planId) throw new Error("Managed Plan is unavailable.");
    return plan.attrs.planId;
}

async function readManagedUpdateAttrs(cwd: string, planId: string): Promise<PlanFrontMatter> {
    const plan = await readManagedActivePlanById(cwd, planId);
    if (!plan) throw new Error("Managed Plan is unavailable.");
    return plan.attrs;
}

export async function saveManagedValidationCheckpoint(
    cwd: string,
    name: string,
    checkpoint: PlanFrontMatter["validationCheckpoint"],
    expectedRevision: string,
    expectedPlanId?: string,
) {
    return await withManagedProjectConnection(async () => {
        const planId = await readNamedManagedUpdateId(cwd, name, expectedPlanId);
        await mutateManagedExecutionCheckpoint(cwd, {
            kind: "execution-checkpoint",
            operationId: randomUUID(),
            planId,
            expectedRevision,
            checkpoint: { event: "validation_checkpoint_saved", details: { validationCheckpoint: checkpoint } },
        });
        return await readManagedUpdateAttrs(cwd, planId);
    });
}
export async function saveManagedDefinition(
    cwd: string,
    name: string,
    changes: PlanDefinitionChanges,
    expectedRevision: string,
    expectedPlanId?: string,
) {
    return await withManagedProjectConnection(async () => {
        const planId = await readNamedManagedUpdateId(cwd, name, expectedPlanId);
        await mutateManagedPlan(cwd, {
            kind: "save-definition",
            operationId: randomUUID(),
            planId,
            changes,
            expectedRevision,
        });
        return await readManagedUpdateAttrs(cwd, planId);
    });
}

export async function recordManagedHumanReview(
    cwd: string,
    name: string,
    metadata: PlanHumanReviewMetadata,
): Promise<void> {
    return await withManagedProjectConnection(async () => {
        const selected = await selectManagedPlan(cwd, name);
        await mutateManagedPlan(cwd, {
            kind: "record-human-review",
            operationId: randomUUID(),
            planId: selected.planId,
            expectedRevision: selected.revision,
            metadata,
        });
    });
}
export async function saveManagedEpicReview(
    cwd: string,
    name: string,
    review: PlanFrontMatter["epicIntegrationReview"],
    expectedRevision: string,
    expectedPlanId?: string,
) {
    return await withManagedProjectConnection(async () => {
        const selected = await selectManagedPlan(cwd, name);
        assertManagedUpdateIdentity(selected.planName, selected.planId, name, expectedPlanId);
        await mutateManagedPlan(cwd, {
            kind: "save-epic-review",
            operationId: randomUUID(),
            planId: selected.planId,
            expectedRevision,
            review,
        });
        const plan = await readManagedActivePlanById(cwd, selected.planId);
        if (!plan) throw new Error("Reviewed Epic is unavailable.");
        return plan.attrs;
    });
}

export async function recordManagedDeviation(
    cwd: string,
    name: string,
    proposal: PlanDeviationProposal,
    expectedRevision: string,
    expectedPlanId: string | undefined,
) {
    return await withManagedProjectConnection(async () => {
        if (expectedPlanId === undefined)
            throw new PlanAccessMismatchError("A managed Plan deviation requires its confirmed Plan ID.");
        const before = await readManagedActivePlanById(cwd, expectedPlanId);
        if (!before) throw new PlanAccessMismatchError("The confirmed Plan is unavailable.");
        assertManagedUpdateIdentity(before.planName, before.planId, name, expectedPlanId);
        const result = appendPlanDeviation(before.attrs.planDeviations, proposal);
        await mutateManagedPlan(cwd, {
            kind: "record-deviation",
            operationId: randomUUID(),
            planId: expectedPlanId,
            expectedRevision,
            proposal,
        });
        return result;
    });
}

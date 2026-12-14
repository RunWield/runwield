import { projects } from "@runwield/projects";
import { checkoutPlanDocuments } from "../checkout-plan-documents.ts";
import { checkoutPlanLocations } from "../checkout-plan-locations.ts";
import { isChildFeaturePlan, isPlannedChangeClassification, isProjectPlan } from "../format.ts";
import { validatedRetainedCheckoutSource } from "../retained-checkout.ts";
import { readWorkRecordCreation } from "../work-record-store.ts";
import type { WorkRecordSource } from "../work-records.ts";
import {
    attachEpicChildren,
    buildActiveWorkRecordSource,
    isTerminalWorkRecordParent,
    loadArchiveWorkRecordSource,
    recordingAttemptKey,
} from "./sources.ts";

interface TargetedWorkRecordSource {
    source?: WorkRecordSource;
    skipReason?: string;
    targetPlanName?: string;
}

export async function loadActiveSource(cwd: string, name: string): Promise<WorkRecordSource | null> {
    const { plan } = await checkoutPlanLocations.inspect(cwd, name);
    return plan ? buildActiveWorkRecordSource(name, plan) : null;
}

async function withEpicChildren(cwd: string, source: WorkRecordSource): Promise<WorkRecordSource> {
    if (!isProjectPlan(source.attrs)) return source;
    const children: WorkRecordSource[] = [];
    const plans = checkoutPlanDocuments.open(cwd);
    for (const child of await plans.children(source.name)) {
        const loaded = await loadActiveSource(cwd, child.name);
        if (loaded) children.push(loaded);
    }
    for (const child of await plans.archives()) {
        if (!isPlannedChangeClassification(child.attrs.classification) || child.attrs.parentPlan !== source.name) {
            continue;
        }
        const loaded = await loadArchiveWorkRecordSource(plans, child);
        if (loaded) children.push(loaded);
    }
    return attachEpicChildren([source, ...children])[0] || source;
}

/**
 * Resolve a targeted active Plan to the source eligible for automatic generation.
 * Child Plans resolve to their parent Epic and skip quietly until the parent is terminal.
 */
export async function resolveTargetedWorkRecordSource(
    cwd: string,
    planName: string,
    pendingPublication = false,
): Promise<TargetedWorkRecordSource> {
    const source = await loadActiveSource(cwd, planName);
    if (!source) return { skipReason: "plan_not_found", targetPlanName: planName };

    if (isChildFeaturePlan(source)) {
        const parentName = source.attrs.parentPlan || "";
        const parent = parentName ? await loadActiveSource(cwd, parentName) : null;
        if (!parent) return { skipReason: "parent_not_found", targetPlanName: parentName || planName };
        const delivery = source.attrs.deliveryEvidence;
        const retainedNonGit =
            (source.attrs.executionMode === "non_git_in_place" || delivery?.mode === "non_git_in_place") &&
            Boolean(retainedInPlaceCheckout(cwd));
        const binding = retainedNonGit && delivery?.mode === "non_git_in_place" ? delivery.workRecordSource : undefined;
        if (binding && binding.planId !== parent.planId)
            return { skipReason: "parent_identity_changed", targetPlanName: parent.name };
        const linkedRecordId = parent.attrs.workRecord?.recordId;
        const legacyRecordId =
            source.attrs.validationCheckpoint?.hostRecorder?.recordId ?? source.attrs.workRecord?.recordId;
        if (
            retainedNonGit &&
            source.attrs.status === "verified" &&
            !binding &&
            (!legacyRecordId || legacyRecordId !== linkedRecordId)
        )
            return { skipReason: "recording_source_unproved", targetPlanName: parent.name };
        const retainedAttempt = retainedNonGit
            ? (source.attrs.inPlaceAttemptId ??
              source.attrs.retainedReviewExecution?.attemptId ??
              source.attrs.verifiedAt)
            : undefined;
        const recordingAttemptId = retainedAttempt ? `in-place:${source.planId}:${retainedAttempt}` : undefined;
        const deliveryCheckpoint = source.attrs.validationCheckpoint ?? null;
        const reservedRecordId =
            binding?.recordId ??
            (binding && linkedRecordId && recordingAttemptId
                ? await readWorkRecordCreation(
                      cwd,
                      recordingAttemptKey({ ...parent, recordingAttemptId, deliveryCheckpoint }),
                  )
                : undefined);
        if (binding && linkedRecordId && reservedRecordId !== linkedRecordId)
            return { skipReason: "record_identity_changed", targetPlanName: parent.name };
        const parentWithChildren = await withEpicChildren(cwd, parent);
        if (
            !isTerminalWorkRecordParent(parentWithChildren.attrs) &&
            !(
                pendingPublication &&
                parentWithChildren.attrs.status === "reviewed" &&
                parentWithChildren.attrs.epicCompletionMode === "done_enough"
            )
        ) {
            return { skipReason: "parent_not_terminal", targetPlanName: parent.name };
        }
        return {
            source: {
                ...parentWithChildren,
                deliveryCheckpoint,
                ...(recordingAttemptId && { recordingAttemptId }),
                ...(reservedRecordId && { reservedRecordId }),
            },
            targetPlanName: parentWithChildren.name,
        };
    }

    return { source: await withEpicChildren(cwd, source), targetPlanName: source.name };
}

export function retainedInPlaceCheckout(cwd: string) {
    const retained = validatedRetainedCheckoutSource(cwd);
    if (!retained) return undefined;
    const checkout = projects.checkout.inspect(cwd, { context: retained });
    if (checkout.kind !== "existing" || checkout.identity.checkoutId !== retained.checkoutId)
        throw new Error("In-place delivery belongs to another retained checkout.");
    return retained;
}

import { isChildFeaturePlan, isPlannedChangeClassification, isProjectPlan } from "../format.ts";
import type { WorkRecordSource } from "../work-records.ts";
import type { WorkRecordCompletionMode, WorkRecordResource } from "./documents.ts";
import { recordingCheckpoint } from "./sources.ts";

/** Why a Plan could not be recorded. */
export type WorkRecordSkipReason =
    | "not_found"
    | "parent_not_terminal"
    | "child_feature"
    | "unsupported_plan_type"
    | "not_completed"
    | "existing_backlink";

type GeneratedWorkRecordScope = "planned_change" | "epic";
type EligibleWorkRecordSource = WorkRecordSource & {
    skipReason?: undefined;
    scope: GeneratedWorkRecordScope;
    completionMode: WorkRecordCompletionMode;
};
type EvaluatedWorkRecordSource = EligibleWorkRecordSource | (WorkRecordSource & { skipReason: WorkRecordSkipReason });

export const DEFAULT_CLOSURE_REASON = "Reason not specified.";

function completionMode(source: WorkRecordSource): WorkRecordCompletionMode | undefined {
    if (isProjectPlan(source.attrs) && source.attrs.epicCompletionMode === "done_enough") return "done_enough";
    if (source.attrs.status === "closed_without_verification") return "closed_without_verification";
    if (source.attrs.status === "user_verified") return "user_verified";
    if (
        source.attrs.status === "validated" ||
        source.attrs.status === "verified" ||
        (source.pendingPublication && source.attrs.status === "reviewed")
    )
        return "verified";
}

/** Decide whether this Plan can own a Work Record and derive its completion evidence. */
export function evaluateWorkRecordSource(source: WorkRecordSource): EvaluatedWorkRecordSource {
    if (!source.preparation && source.attrs.workRecord && source.attrs.workRecord.status !== "failed")
        return { ...source, skipReason: "existing_backlink" };
    if (isChildFeaturePlan(source)) return { ...source, skipReason: "child_feature" };

    const scope = isProjectPlan(source.attrs) ? "epic" : "planned_change";
    if (scope === "planned_change" && !isPlannedChangeClassification(source.attrs.classification))
        return { ...source, skipReason: "unsupported_plan_type" };

    const mode = completionMode(source);
    if (!mode) return { ...source, skipReason: "not_completed" };

    return {
        ...source,
        skipReason: undefined,
        scope,
        completionMode: mode,
        executionReport: source.attrs.executionReport?.trim() || "",
        closureReason:
            mode === "closed_without_verification"
                ? source.attrs.closedWithoutVerificationReason?.trim() || DEFAULT_CLOSURE_REASON
                : undefined,
    };
}

export function recordsBySourcePlanId(records: readonly WorkRecordResource[]): Map<string, WorkRecordResource[]> {
    const byPlan = new Map<string, WorkRecordResource[]>();
    for (const record of records) {
        for (const planId of record.attrs.provenance?.sourcePlans || []) {
            const matches = byPlan.get(planId);
            if (matches) matches.push(record);
            else byPlan.set(planId, [record]);
        }
    }
    return byPlan;
}

export function retainedRecordingId(source: WorkRecordSource): string | undefined {
    return (
        source.preparation?.recordId ?? source.reservedRecordId ?? recordingCheckpoint(source)?.hostRecorder?.recordId
    );
}

/** Find the first canonical record eligible for the source and any retained recording identity. */
export function findLinkableExistingRecord(
    source: WorkRecordSource,
    existingByPlanId: ReadonlyMap<string, readonly WorkRecordResource[]>,
    retainedId = retainedRecordingId(source),
) {
    const candidates = source.planId ? existingByPlanId.get(source.planId) || [] : [];
    const recordingId = retainedId?.toLowerCase();
    return candidates.find(
        (record) =>
            (!recordingId || record.attrs.recordId.toLowerCase() === recordingId) &&
            (record.attrs.status === "approved" ||
                ((source.pendingPublication || source.preparation !== undefined) &&
                    record.attrs.status === "pending_verification")) &&
            record.attrs.origin === "internal" &&
            record.attrs.scope === source.scope &&
            record.attrs.completionMode === source.completionMode &&
            !record.attrs.archivedAt &&
            !record.attrs.supersededBy,
    );
}

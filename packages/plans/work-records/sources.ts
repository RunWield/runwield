import { createHash } from "node:crypto";
import type { ValidationCheckpoint } from "../validation-checkpoint.ts";
import {
    compareChildPlansByOrder,
    isPlannedChangeClassification,
    isProjectPlan,
    readPlanDeviations,
    type PlanFrontMatter,
} from "../format.ts";
import type { CheckoutPlanDocuments } from "../checkout-plan-documents.ts";
import type { ArchivedPlanEntry, PlanTextLoaded } from "../project-plan-catalog.ts";
import type { WorkRecordSource } from "../work-records.ts";

type ActiveWorkRecordPlan = Pick<PlanTextLoaded, "path" | "markdown" | "attrs" | "body"> &
    Partial<Pick<PlanTextLoaded, "revision">>;

export function buildActiveWorkRecordSource(name: string, loaded: ActiveWorkRecordPlan): WorkRecordSource {
    return {
        sourceKind: "active",
        name,
        relativePath: `docs/plans/${name}.md`,
        path: loaded.path,
        planId: loaded.attrs.planId || "",
        documentRevision: loaded.revision,
        attrs: loaded.attrs,
        planDeviations: readPlanDeviations(loaded.attrs.planDeviations),
        body: loaded.body,
        markdown: loaded.markdown,
    };
}

/** Reopen the listed archive without interpreting its literal name as another Plan's ID. */
export async function loadArchiveWorkRecordSource(
    plans: CheckoutPlanDocuments,
    { name, planId, relativePath }: ArchivedPlanEntry,
): Promise<WorkRecordSource | null> {
    const loaded = await plans.archived(planId ?? name, planId !== undefined);
    if (!loaded || loaded.name !== name || loaded.attrs.planId !== planId) return null;
    return {
        sourceKind: "archived",
        name,
        relativePath,
        path: loaded.path,
        planId: planId || "",
        documentRevision: loaded.revision,
        attrs: loaded.attrs,
        planDeviations: readPlanDeviations(loaded.attrs.planDeviations),
        body: loaded.body,
        markdown: loaded.markdown,
    };
}

export function attachEpicChildren(sources: WorkRecordSource[]): WorkRecordSource[] {
    return sources.map((source) => {
        if (!isProjectPlan(source.attrs)) return source;
        const children = sources
            .filter(
                (candidate) =>
                    isPlannedChangeClassification(candidate.attrs.classification) &&
                    candidate.attrs.parentPlan === source.name,
            )
            .sort(compareChildPlansByOrder);
        return { ...source, children };
    });
}

type WorkRecordParentState = Pick<PlanFrontMatter, "status" | "epicCompletionMode">;

/** The parent must be terminal before a child completion can record its Epic. */
export function isTerminalWorkRecordParent(attrs: WorkRecordParentState): boolean {
    return (
        (["verified", "closed_without_verification"].includes(attrs.status) &&
            attrs.epicCompletionMode === "done_enough") ||
        attrs.status === "user_verified"
    );
}

export function recordingCheckpoint(source: WorkRecordSource): ValidationCheckpoint | undefined {
    return (
        (source.deliveryCheckpoint === undefined ? source.attrs.validationCheckpoint : source.deliveryCheckpoint) ??
        undefined
    );
}

export function recordingAttemptKey(source: WorkRecordSource): string {
    const checkpoint = recordingCheckpoint(source);
    const delivery = source.recordingAttemptId ?? source.attrs.publicationReceipt?.publishedCommit;
    const completion = source.attrs.verifiedAt ?? source.attrs.userVerifiedAt;
    const operation = delivery ?? (checkpoint ? [checkpoint.attemptId, checkpoint.generation] : completion);
    return createHash("sha256")
        .update(JSON.stringify([source.planId, operation]))
        .digest("hex");
}

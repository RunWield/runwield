import {
    compareChildPlansByOrder,
    isPlannedChangeClassification,
    isProjectPlan,
    readPlanDeviations,
    type PlanFrontMatter,
} from "../format.ts";
import type { PlanTextLoaded } from "../project-plan-catalog.ts";
import type { WorkRecordSource } from "../work-records.ts";

type ActiveWorkRecordPlan = Pick<PlanTextLoaded, "path" | "markdown" | "attrs" | "body">;

export function buildActiveWorkRecordSource(name: string, loaded: ActiveWorkRecordPlan): WorkRecordSource {
    return {
        sourceKind: "active",
        name,
        relativePath: `docs/plans/${name}.md`,
        path: loaded.path,
        planId: loaded.attrs.planId || "",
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

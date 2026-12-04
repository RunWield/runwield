import type { PlanId } from "@runwield/plans";
import type { WorkflowActivitySource } from "@runwield/plans/workflow-observations";
import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import type { PublicationAttempt } from "./publication-attempt.ts";
import { inspectCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";

/** Current execution and publication facts for one Plan in a Project. */
export interface WorkflowActivity {
    attemptId: string;
    status: WorktreeRegistryEntry["status"];
    updatedAt: string;
    publication?: Pick<PublicationAttempt, "phase" | "updatedAt" | "verifiedAt" | "failure">;
}

interface WorkflowActivityEntry extends Pick<WorktreeRegistryEntry, "id" | "status" | "updatedAt"> {
    publication?: Pick<PublicationAttempt, "planId" | "attemptId" | "phase" | "updatedAt" | "verifiedAt" | "failure">;
}

export function projectWorkflowActivity(entry: WorkflowActivityEntry, planId: string | undefined): WorkflowActivity {
    const record = entry.publication;
    const publication =
        record && record.planId === planId && record.attemptId === entry.id
            ? {
                  phase: record.phase,
                  updatedAt: record.updatedAt,
                  verifiedAt: record.verifiedAt,
                  failure: record.failure,
              }
            : undefined;
    return { attemptId: entry.id, status: entry.status, updatedAt: entry.updatedAt, publication };
}

/** Read one registry snapshot, checking integrity for unreserved Plans too. */
export async function readWorkflowActivity(
    projectRoot: string,
    sources: readonly WorkflowActivitySource[],
): Promise<ReadonlyMap<PlanId, WorkflowActivity>> {
    const planIds = sources.map(({ planId }) => planId);
    const worktrees = inspectCheckoutWorktrees(projectRoot);
    const entries = worktrees
        ? await worktrees.activity(planIds)
        : await (await import("@runwield/project-runtime/retained-registry")).findByPlanIds(projectRoot, planIds);
    const activity = new Map<PlanId, WorkflowActivity>();
    for (const source of sources) {
        if (source.kind === "unreserved") continue;
        const entry = entries.get(source.planId);
        if (entry && (source.kind === "retained" || entry.id === source.attemptId))
            activity.set(source.planId, projectWorkflowActivity(entry, source.planId));
    }
    return activity;
}

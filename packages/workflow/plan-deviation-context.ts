import type { EpicFindingDecision } from "@runwield/plan-lifecycle";
import type { Plan } from "@runwield/plan-store";

export type PlanDeviationSource = Pick<Plan, "name"> & Pick<Plan["state"], "deviations">;

export function renderPlanDeviations(sources: readonly PlanDeviationSource[]): string {
    return sources
        .flatMap(({ name, deviations }) =>
            deviations.map((entry) => {
                const { supersededRequirement, replacementRequirement, reason } = entry;
                if (!supersededRequirement || !replacementRequirement) return `- ${name}: ${reason}`;
                return [
                    `- ${name}`,
                    `  Superseded requirement: ${supersededRequirement}`,
                    `  Replacement requirement: ${replacementRequirement}`,
                    `  Reason: ${reason}`,
                ].join("\n");
            }),
        )
        .join("\n");
}

export function renderFindingDecisions(decisions: readonly EpicFindingDecision[]): string {
    return decisions
        .map(
            ({ findingId, title, decision, reason }) =>
                `- ${findingId} — ${title}: ${decision === "deferred" ? "Deferred" : "Won't fix"}. ${reason}`,
        )
        .join("\n");
}

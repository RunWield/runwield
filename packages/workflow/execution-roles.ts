import { agentRegistry } from "@runwield/agents";
export interface PlanExecutionPolicy {
    executionAgent: "engineer" | "frontend-engineer";
    collaborationRecommendation: "pair" | "autonomous";
    source?: "canonical" | "legacy";
}
import type { ActiveExecutionWorkflow } from "./state.ts";

const { ENGINEER, FRONTEND_ENGINEER, PLAN_ENGINEER } = agentRegistry.ids.primary;

type PolicyOwner = PlanExecutionPolicy["executionAgent"];
export type PlanRuntimeAgent = typeof PLAN_ENGINEER | typeof FRONTEND_ENGINEER;
type CollaborationStyle = PlanExecutionPolicy["collaborationRecommendation"];

type CollaborationResolutionReason =
    "canonical_pair_capable" | "canonical_pair_unavailable" | "canonical_autonomous" | "legacy_autonomous";

interface RuntimeCollaborationSelection {
    style: CollaborationStyle;
    recommendation: CollaborationStyle;
    pairCapable: boolean;
    resolutionReason: CollaborationResolutionReason;
}

function planPolicyOwner(meta: Partial<PlanExecutionPolicy>): PolicyOwner {
    const owner = meta.executionAgent ?? ENGINEER;
    if (!isPlanPolicyOwner(owner)) throw new Error("Invalid execution agent.");
    return owner;
}
function recoverPolicyOwner(meta: Partial<PlanExecutionPolicy>): PolicyOwner {
    return isPlanPolicyOwner(meta.executionAgent) ? meta.executionAgent : ENGINEER;
}

function isPlanPolicyOwner(value: string | null | undefined): value is PolicyOwner {
    return value === ENGINEER || value === FRONTEND_ENGINEER;
}

function isPlanRuntimeAgent(value: string | null | undefined): value is PlanRuntimeAgent {
    return value === PLAN_ENGINEER || value === FRONTEND_ENGINEER;
}

function planRuntimeAgent(owner: string | null | undefined): PlanRuntimeAgent {
    return owner === FRONTEND_ENGINEER ? FRONTEND_ENGINEER : PLAN_ENGINEER;
}

function activeRuntimeAgent(
    workflow: Pick<ActiveExecutionWorkflow, "executionAgent" | "triageMeta"> | null | undefined,
): PlanRuntimeAgent | typeof ENGINEER | null {
    const owner = typeof workflow?.executionAgent === "string" ? workflow.executionAgent.trim() : "";
    if (!owner) return null;
    if (workflow?.triageMeta?.classification === "QUICK_FIX") return ENGINEER;
    return planRuntimeAgent(owner);
}

function collaboration(policy: PlanExecutionPolicy, pairCapable: boolean): RuntimeCollaborationSelection {
    const recommendation = policy.collaborationRecommendation || "autonomous";
    let resolutionReason: CollaborationResolutionReason;
    if (policy.source === "legacy") {
        resolutionReason = "legacy_autonomous";
    } else if (recommendation !== "pair") {
        resolutionReason = "canonical_autonomous";
    } else {
        resolutionReason = pairCapable ? "canonical_pair_capable" : "canonical_pair_unavailable";
    }
    return {
        style: resolutionReason === "canonical_pair_capable" ? "pair" : "autonomous",
        recommendation,
        pairCapable,
        resolutionReason,
    };
}

/** Maps durable Plan ownership and host capability to the roles and collaboration used in a run. */
export const executionRoles = Object.freeze({
    planPolicyOwner,
    recoverPolicyOwner,
    isPlanPolicyOwner,
    isPlanRuntimeAgent,
    planRuntimeAgent,
    activeRuntimeAgent,
    quickFixAgent: ENGINEER,
    collaboration,
});

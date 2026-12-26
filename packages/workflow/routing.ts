import { executionRoles } from "./execution-roles.ts";
import { agentRegistry } from "@runwield/agents";
import type { Plan, PlanType } from "@runwield/plan-store";
import { toolRegistry, type RoutingIntent, type TriageOutcome, type TriageOutcomeInput } from "@runwield/tools";

const { normalizeOutcome: normalizeTriageOutcome } = toolRegistry.get("triage_report");
const { primary: agents } = agentRegistry.ids;

const interactiveRoutes = {
    INQUIRY: { kind: "conversation", agentName: agents.GUIDE },
    IDEATION: { kind: "conversation", agentName: agents.IDEATOR },
    OPERATION: { kind: "operation", agentName: agents.OPERATOR },
    QUICK_FIX: { kind: "quick_fix", agentName: executionRoles.quickFixAgent },
    PLANNED_CHANGE: { kind: "planning", agentName: agents.PLANNER },
    PROJECT: { kind: "planning", agentName: agents.ARCHITECT },
} as const satisfies Record<RoutingIntent, TriageRoute>;

/** Pairs an interactive routing action with the agent that handles it. */
interface TriageRoute {
    kind: "conversation" | "operation" | "quick_fix" | "planning";
    agentName: string;
}

export type InteractiveTriageDecision = (typeof interactiveRoutes)[RoutingIntent] & { report: TriageOutcome };

export type AttachedTriageDecision = { report: TriageOutcome } & (
    | {
          kind: "role_handoff";
          agentName: typeof agents.GUIDE | typeof agents.IDEATOR;
          routingIntent: "INQUIRY" | "IDEATION";
      }
    | { kind: "planning"; agentName: typeof agents.PLANNER }
    | { kind: "unsupported_in_preview" }
);

/** Choose the Agent that plans saved work: Architect for Epics, Planner for Planned Changes and Sequences. */
export function planningAgentFor(type: PlanType) {
    return type === "epic" ? agents.ARCHITECT : agents.PLANNER;
}

/** Choose the Agent that owns a saved Plan's next planning step, accounting for product origin. */
export function planningAgentForPlan(plan: Pick<Plan, "type" | "productOrigin" | "product">) {
    if (plan.productOrigin || plan.product) {
        if (!plan.product || plan.product.origin !== "product" || plan.product.phase === "product") {
            return agents.PRODUCT_PLANNER;
        }
        if (plan.product.destination === "architect") return agents.ARCHITECT;
        if (plan.product.destination === "planner") return agents.PLANNER;
    }
    return planningAgentFor(plan.type);
}

/** Choose the interactive agent and action from a valid triage report, or return null for invalid input. */
export function routeInteractiveTriage(input: TriageOutcomeInput): InteractiveTriageDecision | null {
    const report = normalizeTriageOutcome(input);
    return report ? { ...interactiveRoutes[report.routingIntent], report } : null;
}

/** Choose the Attached session handoff, flag unsupported intents, or return null for invalid input. */
export function routeAttachedTriage(input: TriageOutcomeInput): AttachedTriageDecision | null {
    const report = normalizeTriageOutcome(input);
    if (!report) return null;

    const { routingIntent } = report;
    if (routingIntent === "INQUIRY" || routingIntent === "IDEATION") {
        return { kind: "role_handoff", agentName: interactiveRoutes[routingIntent].agentName, routingIntent, report };
    }
    if (routingIntent === "PLANNED_CHANGE") {
        return { ...interactiveRoutes[routingIntent], report };
    }
    return { kind: "unsupported_in_preview", report };
}

import type { Project } from "@runwield/projects";
import type { PlanningPlanWriter } from "../runtime/workflow-options.ts";
import type { WorkflowEventHost } from "@runwield/workflow/events";
import type { PlanWriter } from "@runwield/plan-store";
import type { HostedInteractionSession } from "../interaction-broker.ts";
import type { PlanAssociation } from "../plan-association.ts";
import type { PlanReviewConversationOwner } from "../plan-review-conversation.ts";
import type { WorkflowContextInput } from "../workflow-context-session.ts";

interface PlanSubmissionSessionIdentity {
    runwieldSessionId: string;
    projectId: string;
}

interface PlanSubmissionWorkflowContext {
    planName?: string;
    planId?: string;
}

/** The live Session capabilities used by native Plan submission and review handoff. */
export interface NativePlanSubmissionSession extends HostedInteractionSession, WorkflowEventHost {
    readonly operationStopSignal: AbortSignal;
    readonly planReviewConversations: Pick<
        PlanReviewConversationOwner,
        "getReviewBase" | "isCapturing" | "rememberReviewBase" | "stopCapture"
    >;
    getManagedMetadata(): PlanSubmissionSessionIdentity | null;
    getActiveAgentInfo?(): { agentName?: string } | null;
    getWorkflowContext(): PlanSubmissionWorkflowContext | null;
    keepDraftOpen(project: Project, lease: PlanningPlanWriter): Promise<void>;
    leaveDraft?(planId?: string): Promise<void>;
    getPlanningWriter?(projectId: string, planId: string): PlanWriter | undefined;
    recordPlanAssociation(association: Pick<PlanAssociation, "planId" | "planName" | "purpose">): void;
    setWorkflowExecutionContext(context: WorkflowContextInput): void;
    setWorkflowPlanName(planName: string): void;
}

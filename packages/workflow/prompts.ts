import { agentRegistry } from "@runwield/agents";
import { executionRoles } from "./execution-roles.ts";
import { AGENTS } from "@runwield/agents/role-ids";

import type { TriageOutcomeInput } from "@runwield/tools";
import type { PrototypeHandoffAnnotation } from "./segment-handoff.ts";
import type { ActiveExecutionWorkflow, TriageMeta } from "./state.ts";

/** Routing facts supplied by Router or read from a saved Plan, including historical reports. */
export interface TriageReportContext extends TriageOutcomeInput {
    affectedPaths?: TriageMeta["affectedPaths"];
}

/** Controls how the triage report fills in missing routing facts. */
export interface TriageReportOptions {
    /** Infer planned routing and classification when the report lacks either value. */
    plannedExecution?: boolean;
}

/** Saved child Plan facts shown to Slicer before it proposes changes. */
interface SlicerChildSummary extends Partial<
    Pick<TriageMeta, "order" | "status" | "summary" | "workKind" | "dependencies" | "affectedPaths" | "tickets">
> {
    name: string;
}

/** Epic and existing child context passed to the interactive Slicer. */
export interface SlicerRequest {
    planName?: string;
    /** Saved Epic Markdown used when the parsed Epic body is empty or unavailable. */
    epicMarkdown?: string;
    epicBody?: string;
    epicAttrs?: Partial<
        Pick<
            TriageMeta,
            | "classification"
            | "status"
            | "summary"
            | "parentPlan"
            | "targetBranch"
            | "tickets"
            | "dependencies"
            | "affectedPaths"
        >
    >;
    triageMeta?: Pick<TriageMeta, "classification" | "workKind" | "complexity" | "summary" | "affectedPaths">;
    children?: SlicerChildSummary[];
    reviewFeedback?: string;
}

/** Artifact name and sections for a role that resumes work after compaction. */
interface ReAnchorArtifact {
    label: string;
    sections: string;
}

/** Artifact and repair context available after compaction. */
export interface ReAnchorContext {
    agentName?: string;
    /** Saved Plan name. */
    planName?: string;
    /** Approved Plan body or source Markdown. Execution Agents receive only the projected body. */
    planBody?: string;
    /** Rendered open Review Issue Ledger items for a repair turn. */
    openReviewItems?: string;
}

/** Approved Plan and optional handoff context for a Plan execution turn. */
export interface EngineerRequest {
    planName: string;
    /** Saved Markdown or a previously projected approved body. */
    planBody: string;
    reviewFeedback?: string;
    prototypeAnnotations?: readonly PrototypeHandoffAnnotation[];
    collaborationStyle?: ActiveExecutionWorkflow["collaborationStyle"];
    routerMessage?: string;
    worktreeRecreated?: true;
}

/** Display routing facts for a specialist handoff or a saved Plan. */
function triageReport(triage: TriageReportContext, options: TriageReportOptions = {}): string {
    const inferredPlannedClassification = triage.classification === "PROJECT" ? "PROJECT" : "PLANNED_CHANGE";
    const routingIntent =
        triage.routingIntent || (options.plannedExecution ? inferredPlannedClassification : undefined);
    const classification =
        triage.classification || (options.plannedExecution ? inferredPlannedClassification : undefined);
    const lines = ["## Triage Report"];

    if (routingIntent) lines.push(`- Routing Intent: ${routingIntent}`);
    if (classification) lines.push(`- Plan Classification: ${classification}`);
    if (triage.workKind) lines.push(`- Work Kind: ${triage.workKind}`);
    if (triage.sessionName) lines.push(`- Session Name: ${triage.sessionName}`);
    if (triage.complexity) lines.push(`- Complexity: ${triage.complexity}`);
    if (triage.summary) lines.push(`- Summary: ${triage.summary}`);
    if (Array.isArray(triage.affectedPaths)) {
        lines.push(`- Affected paths: ${triage.affectedPaths.join(", ")}`);
    }

    return lines.join("\n");
}

/** Input and routing facts for the selected specialist. */
export interface PostTriageRequest {
    userRequest: string;
    triage: TriageReportContext;
    origin?: "background_task_result";
}

/**
 * Carry the input and routing facts after Router dispatch.
 * Agent identity belongs to the selected Agent's system prompt.
 */
function postTriageRequest({ userRequest, triage, origin }: PostTriageRequest): string {
    const heading = origin === "background_task_result" ? "## Background Task Input" : "## User Request";
    return [heading, userRequest, "", triageReport(triage)].join("\n");
}

/** Carry the current Epic and existing child Plans into an interactive Slicer turn. */
function slicerRequest(request: SlicerRequest): string {
    const planName = request.planName || "unknown";
    const attrs = request.epicAttrs || {};
    const triageMeta = request.triageMeta;
    const children = request.children || [];
    const epicText = request.epicBody || request.epicMarkdown || "(Epic body unavailable.)";

    const lines = [
        `## Epic Slicer Session: ${planName}`,
        `## Slice Plan: ${planName}`,
        "",
        "## Epic Lifecycle State",
        `- Plan: ${planName}`,
        `- Classification: ${attrs.classification || "unknown"}`,
        `- Status: ${attrs.status || "unknown"}`,
    ];

    if (attrs.summary) lines.push(`- Summary: ${attrs.summary}`);
    if (attrs.parentPlan) lines.push(`- Parent plan: ${attrs.parentPlan}`);
    if (attrs.targetBranch) lines.push(`- Target branch: ${attrs.targetBranch}`);
    if (Array.isArray(attrs.tickets) && attrs.tickets.length) {
        lines.push("- Epic Ticket references (context only; do not copy to every child):");
        for (const ticket of attrs.tickets) {
            if (ticket && typeof ticket.url === "string") lines.push(`  - ${ticket.url}`);
        }
    }
    if (Array.isArray(attrs.dependencies) && attrs.dependencies.length) {
        lines.push(`- Epic dependencies: ${attrs.dependencies.join(", ")}`);
    }
    if (Array.isArray(attrs.affectedPaths) && attrs.affectedPaths.length) {
        lines.push(`- Epic affected paths: ${attrs.affectedPaths.join(", ")}`);
    }
    lines.push("");

    if (triageMeta) {
        lines.push("## Triage Report");
        lines.push("## Triage Metadata");
        if (triageMeta.classification) lines.push(`- Classification: ${triageMeta.classification}`);
        if (triageMeta.workKind) lines.push(`- Work Kind: ${triageMeta.workKind}`);
        if (triageMeta.complexity) lines.push(`- Complexity: ${triageMeta.complexity}`);
        if (triageMeta.summary) lines.push(`- Summary: ${triageMeta.summary}`);
        if (triageMeta.affectedPaths?.length) {
            lines.push(`- Affected paths: ${triageMeta.affectedPaths.join(", ")}`);
        }
        lines.push("");
    }

    if (request.reviewFeedback) {
        lines.push(
            "## Annotations Submitted With Approval",
            "These notes are implementation context carried forward from Plan Review; the Plan remains approved.",
            "",
            request.reviewFeedback,
            "",
        );
    }

    lines.push("## Existing Child Plans");
    if (children.length === 0) {
        lines.push("No child plans exist yet.");
    } else {
        for (const child of children) {
            lines.push(`- ${child.name}`);
            if (child.order !== undefined) lines.push(`  - Order: ${child.order}`);
            if (child.status) lines.push(`  - Status: ${child.status}`);
            if (child.summary) lines.push(`  - Summary: ${child.summary}`);
            if (child.workKind) lines.push(`  - Work Kind: ${child.workKind}`);
            if (child.dependencies?.length) lines.push(`  - Dependencies: ${child.dependencies.join(", ")}`);
            if (child.affectedPaths?.length) lines.push(`  - Affected paths: ${child.affectedPaths.join(", ")}`);
            if (child.tickets?.length) {
                lines.push(`  - Direct Ticket references: ${child.tickets.map((ticket) => ticket.url).join(", ")}`);
            }
        }
    }
    lines.push(
        "",
        "Existing child drafts may contain user edits and direct Ticket References. Do not overwrite or update an existing child draft casually; explain the overwrite risk and ask for confirmation first. When updating a child descriptor, omit tickets to preserve existing direct child Ticket References, use tickets: [] only when explicitly clearing them, and never copy all Epic Ticket References into every child.",
        "",
        "## Epic Markdown",
        epicText,
    );

    return lines.join("\n");
}

/** Plan or Epic sections to surface for each Agent that re-anchors after compaction. */
const RE_ANCHOR_ARTIFACTS: Readonly<Record<string, ReAnchorArtifact>> = Object.freeze({
    [AGENTS.PLANNER]: {
        label: "draft Plan",
        sections: "Objective, Approach, Implementation Steps, and Verification Plan",
    },
    [AGENTS.ARCHITECT]: {
        label: "Epic",
        sections: "Objective, Vertical Slice Findings, Expected Change Surface, and Verification Plan",
    },
    [AGENTS.PLAN_ENGINEER]: {
        label: "Plan",
        sections: "Implementation Steps, Verification Plan, and Edge Cases & Considerations",
    },
    [AGENTS.FRONTEND_ENGINEER]: {
        label: "Plan",
        sections: "Implementation Steps, Verification Plan, and Edge Cases & Considerations",
    },
    [AGENTS.REVIEWER_FEEDBACK_ENGINEER]: {
        label: "Plan",
        sections: "Implementation Steps and Verification Plan",
    },
});

/**
 * Point the resumed Agent to its Plan or Epic. Return null when the Agent has no re-anchor
 * artifact, the Plan name is missing, or an execution Agent lacks an approved body.
 */
function reAnchorMessage(context: ReAnchorContext = {}): string | null {
    const agentName = typeof context.agentName === "string" ? context.agentName.trim() : "";
    if (!Object.hasOwn(RE_ANCHOR_ARTIFACTS, agentName)) return null;
    const artifact = RE_ANCHOR_ARTIFACTS[agentName];

    const planName = typeof context.planName === "string" ? context.planName.trim() : "";
    if (!planName) return null;

    const executionAgent =
        agentName === AGENTS.PLAN_ENGINEER ||
        agentName === AGENTS.FRONTEND_ENGINEER ||
        agentName === AGENTS.REVIEWER_FEEDBACK_ENGINEER;
    const planBody = typeof context.planBody === "string" ? engineerPlanBody(context.planBody) : "";
    if (executionAgent && !planBody) return null;

    const lines = [
        "## Context Re-Anchor",
        "",
        ...(executionAgent
            ? [
                  `Context was compacted. Continue from the approved ${artifact.label} body below.`,
                  `Focus on ${artifact.sections}. Do not reread the raw Plan file; its Front Matter is orchestration metadata.`,
                  "",
                  "## Approved Plan Body",
                  "",
                  planBody,
              ]
            : [
                  `Context was compacted. Your ${artifact.label} is \`${planName}\`.`,
                  `Reread it before continuing: ${artifact.sections}.`,
              ]),
    ];

    if (agentName === AGENTS.REVIEWER_FEEDBACK_ENGINEER) {
        const openReviewItems = typeof context.openReviewItems === "string" ? context.openReviewItems.trim() : "";
        if (openReviewItems && openReviewItems !== "(none)") {
            lines.push("", "## Open Review Issue Ledger", "", openReviewItems);
        }
    }

    return lines.join("\n");
}

/** Explain why the execution owner paused and how the user can continue. */
export function buildEngineerPausedMessage(
    reason: Error | string | undefined,
    projectRoot?: string,
    executionAgent: string = AGENTS.ENGINEER,
) {
    const base = `${agentRegistry.displayName(
        executionAgent,
        projectRoot,
    )} stopped before reporting the task complete, so the work is unfinished and the Plan stays In Progress. Say "continue" to resume with the execution owner.`;
    return reason ? `${base}\nReason: ${reason instanceof Error ? reason.message : reason}` : base;
}

/** Explain the effect of a stopped or canceled Pair Execution checkpoint. */
export function buildPairPausedMessage(
    pauseReason: "stop" | "canceled",
    projectRoot?: string,
    executionAgent: string = AGENTS.ENGINEER,
) {
    const owner = agentRegistry.displayName(executionRoles.planRuntimeAgent(executionAgent), projectRoot);
    return pauseReason === "stop"
        ? `${owner} stopped Pair Execution at your checkpoint direction. The Plan remains In Progress; say "continue" to resume Pair Execution.`
        : `${owner} paused Pair Execution because the checkpoint interaction was canceled. No approval or Task Completion was recorded; say "continue" to resume.`;
}

function formatPrototypeAnnotationsForEngineer(items: readonly PrototypeHandoffAnnotation[] | undefined): string {
    if (!items?.length) return "";
    const lines = ["### Prototype Annotations", ""];
    for (const item of items) {
        const ref = `${item.prototypeRef.planId}/${item.prototypeRef.prototypeId}@${item.prototypeRef.revisionId}`;
        const parts = [
            `\`${ref}\``,
            item.screen ? `screen: ${item.screen}` : "",
            item.state ? `state: ${item.state}` : "",
            item.anchor ? `anchor: \`${item.anchor}\`` : "",
            item.originalText ? `text: "${item.originalText}"` : "",
            item.comment ? `comment: ${item.comment}` : "",
        ].filter(Boolean);
        lines.push(`- ${parts.join(" | ")}`);
    }
    return lines.join("\n");
}

/** Compose the approved Plan request with the Router handoff, collaboration style, and approval annotations. */
function engineerRequest({
    planName,
    planBody,
    reviewFeedback,
    prototypeAnnotations,
    collaborationStyle,
    routerMessage,
    worktreeRecreated,
}: EngineerRequest): string {
    const lines = [`## Approved Plan: ${planName}`, ""];

    if (worktreeRecreated) {
        lines.push(
            "RunWield recreated the execution worktree. Uncommitted changes from the earlier conversation are gone. Check the current files and commits before continuing.",
            "",
        );
    }

    if (routerMessage) {
        lines.push("## Router Handoff Message", routerMessage, "");
    }

    if (collaborationStyle === "pair") {
        lines.push(
            "## Runtime Collaboration Style",
            "Pair Execution is active. Report checkpoints, then resolve them only from later user turns as described in your Runtime Collaboration Style.",
            "",
        );
    } else if (collaborationStyle === "autonomous") {
        lines.push("## Runtime Collaboration Style", "Autonomous execution is active.", "");
    }

    lines.push("## Approved Plan Body", "", engineerPlanBody(planBody));

    const prototypeSummary =
        prototypeAnnotations?.length && !reviewFeedback?.includes("## Prototype Feedback")
            ? formatPrototypeAnnotationsForEngineer(prototypeAnnotations)
            : "";
    const combinedFeedback = [reviewFeedback, prototypeSummary].filter(Boolean).join("\n\n");
    if (combinedFeedback) {
        lines.push(
            "",
            "## Annotations Submitted With Approval",
            "These notes are implementation context carried forward from Plan Review; the Plan remains approved.",
            "",
            combinedFeedback,
        );
    }
    return lines.join("\n");
}

/** The store keeps metadata separately. Every line here belongs to the approved body. */
function engineerPlanBody(planContent: string): string {
    return planContent.trim();
}

/** Display and request text for Workflow handoffs and resumed turns. */
export const workflowPrompts = Object.freeze({
    triageReport,
    postTriageRequest,
    slicerRequest,
    engineerRequest,
    engineerPlanBody,
    reAnchorMessage,
});

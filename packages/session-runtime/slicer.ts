/**
 * @module session-runtime/slicer
 * Slicer pseudo-agent orchestration for PROJECT plans.
 */

import { toolRegistry } from "@runwield/tools";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { agentRegistry } from "@runwield/agents";
import { checkoutEpicDecomposition, type EpicDecompositionIdentity } from "@runwield/plans/checkout-epic-decomposition";
import { emitSystemStatus, type HostedSession } from "./host.ts";
import { runActiveAgentTurn, switchActiveAgent } from "../../src/shared/session/agent-switching.ts";
import { hasRecordedRequestDispatch } from "./request-attempts.ts";
import type { RuntimeSlicerOptions } from "./runtime/workflow-options.ts";
import { SAVED_APPROVAL_CHANGED } from "@runwield/plans/checkout-plan-review";
import { workflowPrompts } from "@runwield/workflow/prompts";
import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import type { TriageMeta } from "@runwield/workflow/state";
import { parseProjectId } from "@runwield/projects";
import { readPlanAssociations } from "./plan-association.ts";
import { isRuntimeRootSessionManager } from "./runtime/support.ts";
import { readPersistedWorkflowContext } from "./workflow-context-session.ts";

const { primary: primaryAgentIds } = agentRegistry.ids;

const slicerFinalize = toolRegistry.get("slicer_finalize_decomposition");
const SLICER_EPIC_CUSTOM_TYPE = "runwield.slicer_epic";

interface SlicerFinalizeToolOptions {
    planName: string;
    cwd: string;
    identity?: EpicDecompositionIdentity;
    resume?: SlicerBinding | null;
    sessionProjectId?: string;
}

type SlicerBinding = Pick<EpicDecompositionIdentity, "planId" | "planName"> & { projectId?: string };

/** Read the active transcript's Slicer authority, including established legacy associations. */
export function readSlicerEpicBinding(manager: SessionManager, planName: string): SlicerBinding | undefined {
    const entries = manager.getBranch();
    for (const entry of entries.toReversed()) {
        if (entry.type !== "custom" || entry.customType !== SLICER_EPIC_CUSTOM_TYPE) continue;
        const data = entry.data;
        if (
            data &&
            typeof data === "object" &&
            "planName" in data &&
            data.planName === planName &&
            "planId" in data &&
            typeof data.planId === "string" &&
            "projectId" in data &&
            typeof data.projectId === "string"
        ) {
            return { planName, planId: data.planId, projectId: data.projectId };
        }
    }
    const context = readPersistedWorkflowContext(manager);
    const associated = readPlanAssociations(entries).findLast(
        (entry) => entry.planName === planName && entry.purpose === "planning",
    );
    const planId = associated?.planId ?? (context?.planName === planName ? context.planId : undefined);
    return planId ? { planId, planName } : undefined;
}

export function createResumedSlicerFinalizeTool(
    manager: SessionManager,
    cwd: string,
    planName: string,
    sessionProjectId?: string,
) {
    return createSlicerFinalizeTool({
        cwd,
        planName,
        resume: readSlicerEpicBinding(manager, planName) ?? null,
        sessionProjectId,
    });
}

interface RunSlicerAgentOptions extends RuntimeSlicerOptions {
    planName: string;
    hostedSession: HostedSession;
    sessionManager?: SessionManager;
}

export interface RunSlicerAgentResult {
    ok: boolean;
    error?: string;
}

export interface OpenSlicerDecompositionOptions {
    planName: string;
    triageMeta?: TriageMeta;
    hostedSession: HostedSession;
    sessionManager?: SessionManager;
}

export type OpenSlicerDecompositionResult =
    { ok: true; slicerInvoked: boolean } | { ok: false; error: string; stage: "slicer" };

const SLICER_CONTEXT_BOUNDARY_SUMMARY = [
    "Slicer phase context boundary.",
    "Earlier Router, Architect, and other-agent conversation was intentionally omitted.",
    "Use the next user message as the authoritative Epic handoff, then rely only on repository evidence and subsequent Slicer/user messages.",
].join(" ");

function isActiveSlicerContextBoundary(entry: SessionEntry) {
    if (!entry || typeof entry !== "object" || !("type" in entry) || entry.type !== "compaction") return false;
    if (!("details" in entry) || !entry.details || typeof entry.details !== "object") return false;
    return (
        "kind" in entry.details &&
        entry.details.kind === "agent_context_boundary" &&
        "agentName" in entry.details &&
        entry.details.agentName === primaryAgentIds.SLICER
    );
}

/**
 * Start a persisted Slicer-only model-context phase inside the existing session.
 * The prior transcript remains stored and renderable, while Pi's compaction-aware
 * context begins at this boundary for root rebuilds and resumed turns.
 *
 * @param {Object} opts
 * @param {string} opts.planName
 * @param {import('@runwield/session-runtime/host').HostedSession} opts.hostedSession
 * @param {import('@earendil-works/pi-coding-agent').SessionManager | undefined} opts.sessionManager
 * @returns {{ manager: import('@earendil-works/pi-coding-agent').SessionManager, previousLeafId: string | null } | null}
 */
export function beginSlicerContextPhase({ planName, hostedSession, sessionManager }: RunSlicerAgentOptions) {
    const manager = sessionManager ?? hostedSession.getRootSessionManager();
    if (!isRuntimeRootSessionManager(manager)) return null;
    const alreadyInSlicerPhase = manager.buildContextEntries?.().some(isActiveSlicerContextBoundary);
    if (hostedSession.getRootAgentName() === primaryAgentIds.SLICER && alreadyInSlicerPhase) return null;
    const existingMessages = manager.buildSessionContext?.().messages;
    if (!Array.isArray(existingMessages) || existingMessages.length === 0) return null;

    const previousLeafId = manager.getLeafId?.() || null;
    const rootSession = hostedSession.getRootAgentSession?.();
    const usage = rootSession?.getContextUsage?.();
    const tokensBefore = typeof usage?.tokens === "number" ? usage.tokens : 0;
    manager.appendCompaction(
        SLICER_CONTEXT_BOUNDARY_SUMMARY,
        "",
        tokensBefore,
        { kind: "agent_context_boundary", agentName: primaryAgentIds.SLICER, planName },
        false,
    );
    return { manager, previousLeafId };
}

/**
 * @param {{ manager: import('@earendil-works/pi-coding-agent').SessionManager, previousLeafId: string | null } | null} boundary
 */
function restoreFailedSlicerContextPhase(boundary: ReturnType<typeof beginSlicerContextPhase>) {
    if (!boundary) return;
    if (boundary.previousLeafId) boundary.manager.branch?.(boundary.previousLeafId);
    else boundary.manager.resetLeaf?.();
}

/**
 * @param {string} text
 * @returns {string}
 */
function formatToolError(text: string) {
    return `Slicer tool failed: ${text}`;
}

/**
 * @param {Object} opts
 * @param {string} opts.planName
 * @param {string} [opts.cwd]
 * @returns {import('@earendil-works/pi-coding-agent').ToolDefinition}
 */
export function createSlicerFinalizeTool({
    planName,
    cwd,
    identity,
    resume,
    sessionProjectId,
}: SlicerFinalizeToolOptions) {
    if (!cwd) throw new Error("createSlicerFinalizeTool: cwd is required");
    const binding =
        identity || resume !== undefined
            ? undefined
            : checkoutEpicDecomposition.identify(cwd, planName).then(
                  (value) => ({ value }),
                  (error: Error) => ({ error }),
              );
    return defineTool({
        ...slicerFinalize.definition,
        async execute(_toolCallId, params) {
            try {
                slicerFinalize.assertConfirmation(params.confirmation);
                const captured = await binding;
                if (captured && "error" in captured) throw captured.error;
                let bound = identity ?? captured?.value;
                if (!bound && resume) {
                    const projectId = parseProjectId(resume.projectId ?? sessionProjectId);
                    if (projectId && (!sessionProjectId || sessionProjectId === projectId)) {
                        bound = { ...resume, projectId };
                    } else if (!resume.projectId && !sessionProjectId) {
                        const current = await checkoutEpicDecomposition.identify(cwd, planName);
                        if (current.planId === resume.planId) bound = current;
                    }
                }
                if (!bound) throw new Error("The saved Slicer Epic identity is unavailable. Reopen the original Epic.");
                const result = await checkoutEpicDecomposition.finalize(cwd, planName, params.children || [], bound);
                const branchSummary = formatEpicBranchSummary(result.branch);
                const writeSummary = result.writeResults.length
                    ? result.writeResults.map(({ action, name }) => `${action}: ${name}`).join("\n")
                    : "No child planned change drafts were written.";
                if (result.alreadyReady) {
                    return {
                        content: [
                            {
                                type: "text",
                                text: `${writeSummary}\nEpic already ready_for_work with ${result.childNames.length} child planned change plan(s).${branchSummary}`,
                            },
                        ],
                        details: {
                            status: "ready_for_work",
                            children: result.childNames,
                            writeResults: result.writeResults,
                            error: "",
                        },
                    };
                }
                return {
                    content: [
                        {
                            type: "text",
                            text: `${writeSummary}\nFinalized Epic decomposition: ${planName} is ready_for_work.${branchSummary}`,
                        },
                    ],
                    details: {
                        status: result.status,
                        children: result.childNames,
                        writeResults: result.writeResults,
                        error: "",
                    },
                };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return {
                    content: [{ type: "text", text: formatToolError(message) }],
                    details: { status: "error", children: [], writeResults: [], error: message },
                };
            }
        },
    });
}

function formatEpicBranchSummary(
    branch: Awaited<ReturnType<typeof checkoutEpicDecomposition.finalize>>["branch"],
): string {
    if (!branch) return "";
    if (branch.kind === "failed") return `\nThe Epic branch is not ready yet: ${branch.message}`;
    const seeded = branch.seededChildren.length ? ` ${branch.seededChildren.length} child draft(s) are on it.` : "";
    return `\nEpic branch: ${branch.branch}${
        branch.created ? " (created from the latest primary branch)" : ""
    }.${seeded}`;
}

/**
 * @param {{ name: string, attrs: import('@runwield/plans').PlanFrontMatter }} child
 * @returns {{ name: string, order: number | undefined, status: string | undefined, summary: string | undefined, workKind: string | undefined, dependencies: string[], affectedPaths: string[], tickets?: import('@runwield/plans/format').TicketReference[] }}
 */
function summarizeChild(child: Awaited<ReturnType<typeof checkoutEpicDecomposition.observe>>["children"][number]) {
    return {
        name: child.name,
        order: child.attrs.order,
        status: child.attrs.status,
        summary: child.attrs.summary,
        workKind: child.attrs.workKind,
        dependencies: Array.isArray(child.attrs.dependencies) ? child.attrs.dependencies : [],
        affectedPaths: Array.isArray(child.attrs.affectedPaths) ? child.attrs.affectedPaths : [],
        tickets: Array.isArray(child.attrs.tickets) ? child.attrs.tickets : undefined,
    };
}

/**
 * Run the interactive slicer agent against an Epic plan.
 *
 * @param {Object} opts
 * @param {string} opts.planName
 * @param {import("@runwield/workflow/state").TriageMeta} [opts.triageMeta]
 * @param {string} [opts.reviewFeedback]
 * @param {Array<{base64: string, mimeType: string}>} [opts.reviewImages]
 * @param {import('@runwield/session-runtime/host').HostedSession} opts.hostedSession
 * @param {import('@earendil-works/pi-coding-agent').SessionManager} [opts.sessionManager]
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function runSlicerAgent({
    planName,
    triageMeta,
    decompositionApproval,
    reviewFeedback,
    reviewImages,
    hostedSession,
    sessionManager,
}: RunSlicerAgentOptions): Promise<RunSlicerAgentResult> {
    if (!hostedSession) throw new Error("runSlicerAgent: hostedSession is required");
    const projectRoot = hostedSession.cwd;
    const slicerDisplay = agentRegistry.isolated.displayNameFallback(agentRegistry.ids.isolated.SLICER);
    const previousAgentName = hostedSession.getRootAgentName();
    let boundary: ReturnType<typeof beginSlicerContextPhase> = null;
    const review = decompositionApproval?.review;
    const reviewOperationId = review?.submission.operationId;
    const owner = hostedSession.getManagedOperationCapability?.();
    const markHandledIfDispatched = () => {
        const manager = hostedSession.getRootSessionManager() ?? sessionManager;
        if (
            !review ||
            !isRuntimeRootSessionManager(manager) ||
            !hasRecordedRequestDispatch(manager, review.submission.operationId)
        )
            return false;
        owner?.recordLastPlanReview?.({
            planId: review.submission.planId,
            planName,
            planningAgentName: review.planningAgentName,
            submission: review.submission,
            handledOperationId: review.submission.operationId,
        });
        return true;
    };

    const latest = review ? owner?.getLastPlanReview?.() : undefined;
    if (review) {
        const { submission } = review;
        if (
            latest?.submission?.operationId !== submission.operationId ||
            latest.submission.planId !== submission.planId ||
            latest.submission.documentRevision !== submission.documentRevision ||
            latest.submission.decisionDigest !== submission.decisionDigest
        )
            return { ok: false, error: SAVED_APPROVAL_CHANGED };
        if (latest.handledOperationId === submission.operationId) return { ok: true };
    }
    if (markHandledIfDispatched()) return { ok: true };
    try {
        const { identity, epic, children } = await checkoutEpicDecomposition.observe(projectRoot, planName);
        const existingManager = sessionManager ?? hostedSession.getRootSessionManager();
        if (
            !decompositionApproval &&
            previousAgentName === primaryAgentIds.SLICER &&
            isRuntimeRootSessionManager(existingManager)
        ) {
            const saved = readSlicerEpicBinding(existingManager, planName);
            if (
                saved &&
                (saved.planId !== identity.planId || (saved.projectId && saved.projectId !== identity.projectId))
            ) {
                throw new Error(SAVED_APPROVAL_CHANGED);
            }
        }
        if (
            decompositionApproval &&
            (epic.attrs.planId !== decompositionApproval.planId ||
                epic.revision !== decompositionApproval.revision ||
                epic.attrs.status !== "ready_for_decomposition")
        )
            throw new Error(SAVED_APPROVAL_CHANGED);
        boundary = beginSlicerContextPhase({ planName, hostedSession, sessionManager });

        const slicerRequest = workflowPrompts.slicerRequest({
            planName,
            epicMarkdown: epic.markdown,
            epicBody: epic.body,
            epicAttrs: epic.attrs,
            triageMeta,
            children: children.map(summarizeChild),
            reviewFeedback,
        });
        const slicerSessionManager = boundary?.manager || sessionManager;
        hostedSession.setWorkflowPlanName(planName);
        const activeManager = slicerSessionManager ?? hostedSession.getRootSessionManager();
        activeManager?.appendCustomEntry?.(SLICER_EPIC_CUSTOM_TYPE, identity);
        if (hostedSession.getManagedOperationCapability?.()) {
            hostedSession.recordPlanAssociation({ planId: identity.planId, planName, purpose: "planning" });
        }
        const slicerCustomTools = [createSlicerFinalizeTool({ planName, cwd: projectRoot, identity })];
        if (latest?.approvalImages) {
            if (!owner?.readPlanReviewImages) throw new Error("Saved Plan review images require their owning Session.");
            reviewImages = await owner.readPlanReviewImages(latest.approvalImages);
        }
        await runActiveAgentTurn({
            hostedSession,
            agentName: primaryAgentIds.SLICER,
            userRequest: slicerRequest,
            images: reviewImages,
            sessionManager: slicerSessionManager,
            subAgentDefinition: { id: agentRegistry.ids.isolated.SLICER },
            customTools: slicerCustomTools,
            taskId: reviewOperationId,
        });
    } catch (e) {
        console.error("[RunWield] slicer_agent_failed", e);
        if (!markHandledIfDispatched()) {
            restoreFailedSlicerContextPhase(boundary);
            if (previousAgentName && hostedSession.getRootAgentName() !== previousAgentName) {
                await switchActiveAgent(hostedSession, { agentName: previousAgentName });
            }
        }
        const error = e instanceof Error ? e.message : String(e);
        emitSystemStatus(hostedSession, `${slicerDisplay} failed: ${error}`, {
            level: "error",
            header: "RunWield",
        });
        return { ok: false, error };
    }
    markHandledIfDispatched();
    return { ok: true };
}

/** Start or continue interactive decomposition for the saved Epic. */
export async function openSlicerDecomposition({
    planName,
    triageMeta,
    hostedSession,
    sessionManager,
}: OpenSlicerDecompositionOptions): Promise<OpenSlicerDecompositionResult> {
    if (!hostedSession) throw new Error("openSlicerDecomposition: hostedSession is required");
    try {
        const result = await runSlicerAgent({ planName, triageMeta, hostedSession, sessionManager });
        if (result.ok) return { ok: true, slicerInvoked: true };
        return { ok: false, error: result.error || "slicer failed", stage: "slicer" };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error), stage: "slicer" };
    }
}

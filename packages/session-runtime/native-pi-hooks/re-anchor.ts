import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
/**
 * @module native-pi-hooks/re-anchor
 * Re-anchors the active agent on its durable artifact after context compaction.
 *
 * Compaction is where drift becomes invisible: the instruction to reread the
 * Plan lives in the very context compaction just discarded. This extension puts
 * the pointer back on the next provider request.
 *
 * Threshold and overflow compaction can fire mid-turn. The `context` event
 * lets the extension attach the re-anchor to the provider's continuation request.
 */

import type { ContextEvent, ExtensionAPI, SessionCompactEvent } from "@earendil-works/pi-coding-agent";
import { workflowPrompts, type ReAnchorContext } from "@runwield/workflow/prompts";
import { AGENTS } from "@runwield/agents/role-ids";

import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { readRetainedExecutionAssociation } from "../execution-workflow-session.ts";
import { normalizeWorkflowPlanName } from "../workflow-context-session.ts";
import { normalizeLedger, renderOpenItems, recordedExecutionAttemptId } from "@runwield/workflow/state";
import type { HostedSession } from "../hosted-session.ts";

interface ReAnchorOptions {
    /** The agent this session was built for. Decides which artifact, if any, is re-anchored. */
    agentName: string;
    hostedSession?: HostedSession | null;
}

type ReAnchorResolution = Required<ReAnchorContext>;

/** Read the reminder from the active system prompt, including Agent overrides. */
function readCompactionReminder(systemPrompt: string): string {
    const lines = systemPrompt.split(/\r?\n/);
    const start = lines.findLastIndex((line) => /^## Compaction reminder\s*$/i.test(line));
    if (start < 0) return "";
    const remaining = lines.slice(start + 1);
    const end = remaining.findIndex((line) => /^#{1,2}\s/.test(line));
    return (end < 0 ? remaining : remaining.slice(0, end)).join("\n").trim();
}

// The Agents that execute or repair against an approved Plan. The selectable
// Engineer is absent on purpose: a QUICK_FIX has no Plan to re-anchor to.
const EXECUTION_AGENTS = new Set<string>([
    AGENTS.PLAN_ENGINEER,
    AGENTS.FRONTEND_ENGINEER,
    AGENTS.REVIEWER_FEEDBACK_ENGINEER,
]);

/**
 * Resolve the artifact pointer from live session state.
 *
 * Execution and repair turns carry the Plan on the active execution workflow;
 * planning turns resumed through `load-plan` or settled by `plan_written` carry
 * it on the workflow context. Execution wins because a repair turn has both and
 * only one of them is the Plan currently being worked.
 */
async function resolveReAnchorContext(options: ReAnchorOptions): Promise<ReAnchorResolution> {
    const hostedSession = options.hostedSession;
    const activeWorkflow = hostedSession?.getActiveExecutionWorkflow() ?? null;
    const planName =
        normalizeWorkflowPlanName(activeWorkflow?.planName) ||
        normalizeWorkflowPlanName(hostedSession?.getWorkflowContext()?.planName);

    let planBody = "";
    if (planName && EXECUTION_AGENTS.has(options.agentName)) {
        const executionCwd = activeWorkflow?.executionCwd || activeWorkflow?.projectRoot || hostedSession?.cwd || "";
        if (executionCwd) {
            const readBody = async () => {
                const frozen = await checkoutWorkflowPreparation.readFrozenExecutionDocuments(
                    planName,
                    activeWorkflow?.packageInput,
                );
                if (frozen) return frozen.planBody;
                // Old Sessions can predate import. A recorded attempt does not make the live package its input.
                if (activeWorkflow && checkoutPlanAccess.requiresWorkflow(executionCwd)) return "";
                const plan = await checkoutPlanDocuments.open(executionCwd).load(planName);
                return plan ? workflowPrompts.engineerPlanBody(plan.markdown) : "";
            };
            const access = activeWorkflow?.packageSelection;
            if (!access) {
                if (!activeWorkflow) {
                    planBody = await readBody();
                } else {
                    const approval =
                        hostedSession &&
                        readRetainedExecutionAssociation(
                            hostedSession.getRootSessionManager(),
                            activeWorkflow,
                            hostedSession.getManagedMetadata()?.runwieldSessionId,
                        );
                    const recorded = recordedExecutionAttemptId(activeWorkflow);
                    const id = recorded ?? approval?.reviewAttemptId;
                    const planId = activeWorkflow.triageMeta.planId;
                    if ((id || approval) && planId) {
                        const { readCheckoutWorkflowProgress } = await import("@runwield/workflow/checkout-progress");
                        const progress = await readCheckoutWorkflowProgress(
                            { cwd: executionCwd, planName, planId },
                            {
                                attemptId: id,
                                retainedReviewOperationId: recorded ? undefined : approval?.reviewOperationId,
                            },
                        );
                        if (progress?.attemptId) planBody = await readBody();
                    } else if (
                        planId &&
                        activeWorkflow.projectRoot &&
                        !activeWorkflow.packageInput &&
                        (activeWorkflow.nonGitInPlace || activeWorkflow.executionMode === "non_git_in_place")
                    ) {
                        const markdown = await checkoutPlanAccess.readRetainedInPlaceDocument(
                            executionCwd,
                            activeWorkflow.projectRoot,
                            planName,
                            planId,
                            activeWorkflow.triageMeta.revision,
                        );
                        if (markdown) planBody = workflowPrompts.engineerPlanBody(markdown);
                    }
                }
            } else {
                const attemptId = activeWorkflow.packageAttemptId ?? activeWorkflow.worktreeId;
                const ownerCwd = activeWorkflow?.projectRoot || hostedSession?.cwd || executionCwd;
                if (attemptId && activeWorkflow?.packageInput) {
                    planBody = await checkoutPlanAccess.withSavedExecutionInput(
                        ownerCwd,
                        access,
                        attemptId,
                        readBody,
                        planName,
                    );
                } else if (!attemptId && !activeWorkflow.packageInput) {
                    const markdown = await checkoutPlanAccess.readAdmittedDocument(ownerCwd, access, planName);
                    planBody = workflowPrompts.engineerPlanBody(markdown);
                }
            }
        }
    }

    return {
        agentName: options.agentName,
        planName,
        openReviewItems: activeWorkflow?.reviewLedger
            ? renderOpenItems(normalizeLedger(activeWorkflow.reviewLedger))
            : "",
        planBody,
    };
}

/**
 * Register post-compaction re-anchoring for one agent session.
 *
 * @param pi Extension API for the session being built.
 * @param options The agent identity and workflow state this session re-anchors against.
 */
export default function reAnchorExtension(pi: ExtensionAPI, options: ReAnchorOptions): void {
    let pendingReAnchor = false;

    pi.on("session_compact", (event: SessionCompactEvent) => {
        // Overflow recovery compacts, retries the aborted turn, and can compact
        // again for the same boundary. Only the settled compaction — the one
        // nothing is retried after — should arm the re-anchor, so a single
        // boundary never injects twice.
        if (event?.willRetry) return;
        pendingReAnchor = true;
    });

    pi.on("context", async (event: ContextEvent, ctx) => {
        const reminder = readCompactionReminder(ctx.getSystemPrompt());
        // Project onto the compacted context, never onto the saved summary. Each
        // Agent session supplies its own reminder, including after resume/switch.
        const messages =
            reminder && event.messages.some((message) => message.role === "compactionSummary")
                ? event.messages.map((message) =>
                      message.role === "compactionSummary"
                          ? { ...message, summary: `${message.summary}\n\n## Compaction reminder\n\n${reminder}` }
                          : message,
                  )
                : event.messages;
        const projected = messages === event.messages ? undefined : { messages };
        if (!pendingReAnchor) return projected;
        // Clear before doing any work: one compaction boundary re-anchors once,
        // whether or not this particular request ends up carrying a message.
        pendingReAnchor = false;

        try {
            const text = workflowPrompts.reAnchorMessage(await resolveReAnchorContext(options));
            if (!text) return projected;

            // Append only. The event can replace the whole array, and rebuilding
            // it would put this extension in charge of history it has no business
            // editing.
            return { messages: [...messages, { role: "user" as const, content: text, timestamp: Date.now() }] };
        } catch {
            // Re-anchoring is fail-open. A resolution failure loses the pointer;
            // throwing here would lose the provider request.
            return projected;
        }
    });
}

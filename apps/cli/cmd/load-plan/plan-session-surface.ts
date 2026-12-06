import { executionRoles } from "@runwield/workflow/decisions";
/**
 * @module cmd/load-plan/plan-session-surface
 * The command-local view of a runtime session, and the agent handoffs around it.
 *
 * load-plan never touches a core session object: it is handed a SessionRuntime
 * and builds the narrow surface below, so the command can only do what this
 * file lets it do.
 */

import { agentRegistry } from "@runwield/agents";
import { CLI_BIN } from "../../../../src/constants.ts";
import { setTerminalTitleForName } from "../../../tui/terminal-title.ts";
import { resetTuiState as resetTuiStateFn } from "../command-helpers.ts";
import { requestSessionPlanReview } from "@runwield/session-runtime/plan-review";
import type { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";
import type { UiAPI } from "../../../tui/api.ts";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import type { PlanSessionSurface } from "./plan-session-types.ts";

/**
 * How the command runs agents.
 *
 * Required, not optional. An optional bag would let a caller replace an agent run
 * and leave this module choosing silently between a stand-in and the runtime;
 * because these must be supplied, the choice is made where it can be seen, and
 * this module substitutes nothing.
 */
export interface PlanAgentRunners {
    executePlan: PlanSessionSurface["executePlan"];
    runPlanningAgent: PlanSessionSurface["runPlanningAgent"];
    runValidation: PlanSessionSurface["runValidation"];
    runSlicerAgent: PlanSessionSurface["runSlicerAgent"];
}

/** Whether an error is the runtime's "managed session unavailable" signal. */
export function isManagedUnsupportedError(error: unknown): boolean {
    return error instanceof Error ? error.message === "managed_unsupported" : String(error) === "managed_unsupported";
}

/** Explain that lifecycle actions are unavailable without a managed session. */
export function buildManagedUnsupportedLoadPlanMessage(planName: string | null): string {
    const command = planName ? `${CLI_BIN} load-plan ${planName}` : `${CLI_BIN} load-plan <plan-name>`;
    return [
        "Cannot continue this Plan because RunWield could not attach the working Session.",
        "The Plan is open for reading, but actions such as planning, execution, validation, and status updates are not available in this Session.",
        `Try again from a fresh RunWield TUI or Workspace session with: ${command}`,
    ].join("\n");
}

/**
 * Build the command-local view of the public SessionRuntime surface. No core
 * session object or persistence manager crosses this boundary.
 */
export function createPlanSessionSurface(
    runtime: SessionRuntime,
    sessionId: string,
    runners: PlanAgentRunners,
): PlanSessionSurface {
    const snapshot = runtime.getSessionSnapshot(sessionId);
    if (!snapshot) throw new Error("load-plan requires an active runtime session");
    let activatedPlanName: string | null = null;
    return {
        id: sessionId,
        cwd: snapshot.cwd,
        managedRunwieldSessionId: snapshot.managed?.runwieldSessionId,
        getActiveAgentName: () => runtime.getRuntimeActiveAgentName(sessionId),
        getEffectiveAgentName: () => runtime.getEffectiveAgentName(sessionId),
        switchAgent: async (agentName, options = {}) => {
            await runtime.switchAgent(sessionId, { agentName, ...options });
        },
        executePlan: runners.executePlan,
        runPlanningAgent: runners.runPlanningAgent,
        runValidation: runners.runValidation,
        runSlicerAgent: runners.runSlicerAgent,
        runEpicIntegrationGate: (epicPlanName) => runtime.runEpicIntegrationGate(sessionId, { epicPlanName }),
        runPlanAction: (request) => runtime.runPlanAction(sessionId, request),
        getActiveExecutionWorkflow: () => runtime.getRuntimeActiveExecutionWorkflow(sessionId),
        setActiveExecutionWorkflow: async (workflow) => {
            await runtime.setActiveExecutionWorkflow(sessionId, workflow);
        },
        replaceWithExecutionSession: async (workflow: ActiveExecutionWorkflow) => {
            await runtime.replaceSessionForExecutionFollowUp(sessionId, workflow);
        },
        clearActiveExecutionWorkflow: async () => {
            await runtime.clearActiveExecutionWorkflow(sessionId);
        },
        reviewPlan: (meta) => requestSessionPlanReview(runtime, sessionId, snapshot.cwd, meta),
        activateForPlan: async (planName) => {
            // One-shot: menus can loop many times before the user chooses to
            // continue, and only the first continuation action should pay the
            // durable Session rename (and its terminal-title companion).
            if (activatedPlanName !== null) return;
            activatedPlanName = planName;
            setTerminalTitleForName(planName);
            await runtime.renameSession(sessionId, planName);
        },
    };
}

/**
 * Restore the agent that owned the session before load-plan command work.
 */
export async function restorePreviousAgentFlow(
    uiAPI: UiAPI,
    agentName: string,
    session: PlanSessionSurface,
): Promise<void> {
    resetTuiStateFn(undefined, uiAPI, undefined);
    const workflow = session.getActiveExecutionWorkflow?.() || null;
    // The workflow records the canonical Plan owner; the user talks to the
    // resolved runtime Agent, so restore that one.
    const executionAgent = executionRoles.activeRuntimeAgent(workflow);
    if (executionAgent) {
        await session.switchAgent(executionAgent, workflow?.executionCwd ? { cwd: workflow.executionCwd } : {});
        return;
    }
    // A restore that switches to the Agent the Session already has changes
    // nothing but still costs a managed mutation: the switch hydrates and
    // publishes a new Session generation. Menus that never continued work must
    // exit without that durable side effect, so View/Cancel leaves the committed
    // evidence exactly as it was. The effective Agent covers dormant managed
    // Sessions too, where no runtime Agent is active but the persisted one is
    // already the restore target.
    if (session.getEffectiveAgentName() === agentName) return;
    await session.switchAgent(agentName);
}

/**
 * Router and the Epic-scoped Slicer yield to the loaded Plan's owner.
 * Otherwise restore the specialist the user was already using.
 */
export function selectPlanFlowRestoreAgent(initialAgentName: string, planAgentName: string): string {
    return initialAgentName === agentRegistry.ids.primary.ROUTER ||
        initialAgentName === agentRegistry.ids.primary.SLICER
        ? planAgentName
        : initialAgentName;
}

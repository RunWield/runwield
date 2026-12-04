import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { ok } from "node:assert/strict";
import { createInteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { getCommandDefinition } from "../../cmd/registry.ts";
import { handlePlanRecovery, SYSTEM_RECOVERY_FLOW_PORTS } from "../../cmd/load-plan/plan-recovery-flow.ts";
import type { PlanSessionSurface } from "../../cmd/load-plan/plan-session-types.ts";
import { createSilentUiApi } from "../../ui/tui/api.ts";
import { configureRemoteSettingsConnection } from "@runwield/pi-ai/settings/remote";
import { RemoteSessionControl } from "@runwield/session-runtime/remote";
import { configureRemoteMcpConnection } from "@runwield/session-runtime/mcp/host";
import type { RemoteInteractiveConfig } from "./entry.ts";

/** Drive Load Plan recovery with scripted user input and stop at the Agent boundary. */
export async function recreateManagedFixturePlan(
    cwd: string,
    planName: string,
    confirmation: "confirm" | "cancel" | null,
    connection?: RemoteInteractiveConfig["connection"],
) {
    let executions = 0;
    let confirmations = 0;
    let selectedRecreate = false;
    let offeredPlanning = false;
    const errors: string[] = [];
    const executePlan = () => {
        executions++;
        return Promise.resolve({ executionComplete: false });
    };
    const uiAPI = createSilentUiApi();
    uiAPI.promptSelect = (title, options) => {
        if (
            title === "What would you like to do?" &&
            options.some(({ value, label }) => value === "resume" && label === "Resume planning")
        )
            offeredPlanning = true;
        if (confirmation && !selectedRecreate && options.some(({ value }) => value === "reset")) {
            selectedRecreate = true;
            return Promise.resolve("reset");
        }
        if (/recreate/i.test(title) && options.some(({ value }) => value === "confirm")) {
            confirmations++;
            return Promise.resolve(confirmation);
        }
        return Promise.resolve(null);
    };
    uiAPI.appendSystemMessage = (message, isError) => {
        if (isError) errors.push(message);
    };
    if (connection) {
        configureRemoteSettingsConnection(connection);
        const clearMcp = configureRemoteMcpConnection(connection);
        const runtime = createInteractiveSessionRuntime({ remoteSessionControl: new RemoteSessionControl(connection) });
        const { sessionId } = await runtime.createSession({ cwd });
        const loadPlan = getCommandDefinition("load-plan");
        ok(loadPlan);
        runtime.executePlan = executePlan;
        try {
            await loadPlan.execute([planName], { uiAPI, sessionRuntime: runtime, sessionId, slashSurface: "tui" });
        } finally {
            await runtime.closeAllSessions();
            await clearMcp();
        }
        return { confirmations, executions, errors, ...(offeredPlanning && { offeredPlanning }) };
    }

    const loaded = await checkoutPlanDocuments.open(cwd).load(planName);
    ok(loaded?.revision, "Recovery Plan is unavailable.");
    const unavailable = () => {
        throw new Error("Unexpected Session action during managed recovery.");
    };
    const session: PlanSessionSurface = {
        id: "managed-recreate-fixture",
        cwd,
        getActiveAgentName: () => "engineer",
        getEffectiveAgentName: () => "engineer",
        switchAgent: unavailable,
        executePlan,
        runPlanningAgent: unavailable,
        runValidation: unavailable,
        runSlicerAgent: unavailable,
        getActiveExecutionWorkflow: () => null,
        setActiveExecutionWorkflow: unavailable,
        replaceWithExecutionSession: unavailable,
        clearActiveExecutionWorkflow: unavailable,
        reviewPlan: unavailable,
        activateForPlan: () => Promise.resolve(),
    };
    await handlePlanRecovery({
        projectRoot: cwd,
        plan: { ...loaded, planName },
        agentName: "engineer",
        uiAPI,
        session,
        ports: SYSTEM_RECOVERY_FLOW_PORTS,
    });
    return { confirmations, executions, errors, ...(offeredPlanning && { offeredPlanning }) };
}

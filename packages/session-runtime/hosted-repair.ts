import { SessionManager } from "@earendil-works/pi-coding-agent";
import { agentRegistry } from "@runwield/agents";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import type { AgentTurnOutcome } from "@runwield/workflow/host-contract";
import { renderOpenItems } from "@runwield/workflow/state";
import type { HostedSession } from "./hosted-session.ts";
import { readRequestAttemptEntries } from "./request-attempts.ts";

const repairAgentName = agentRegistry.ids.isolated.REVIEWER_FEEDBACK_ENGINEER;

interface RepairSession {
    manager: SessionManager;
    cwd: string;
    agentName: string;
    planName?: string;
}

interface RepairRequest {
    kind: "validation" | "publication" | "conversation";
    cwd: string;
    agentName: string;
    userRequest: string;
}

/** Selected isolated turn for the host to execute after preparing its Workflow. */
export interface RepairAgentTurn {
    sessionManager: SessionManager;
    cwd: string;
    agentName: string;
    userRequest: string;
    readonly resumePreviousRequest?: boolean;
}

interface RepairProviderFailure {
    outcome: "operational_failure";
}

const pendingRepairManagers = new WeakMap<HostedSession, Map<string, SessionManager>>();
const lastRepairSessions = new WeakMap<HostedSession, RepairSession>();

async function run<Result extends AgentTurnOutcome | RepairProviderFailure>(
    hostedSession: HostedSession,
    { kind, cwd, agentName, userRequest }: RepairRequest,
    execute: (turn: RepairAgentTurn) => Promise<Result>,
): Promise<Result> {
    const key = `${cwd}\u0000${userRequest}`;
    let managers = pendingRepairManagers.get(hostedSession);
    if (kind !== "conversation" && !managers) {
        managers = new Map();
        pendingRepairManagers.set(hostedSession, managers);
    }
    const sessionManager = (kind !== "conversation" ? managers?.get(key) : undefined) || SessionManager.inMemory(cwd);
    if (kind !== "conversation") managers?.set(key, sessionManager);

    const result = await execute({
        sessionManager,
        cwd,
        agentName,
        userRequest,
        get resumePreviousRequest() {
            const latest = readRequestAttemptEntries(sessionManager).at(-1);
            return Boolean(latest && latest.dispatchKind === "validation_repair" && latest.phase !== "completed");
        },
    });
    if ("completed" in result) {
        if (kind !== "publication") {
            lastRepairSessions.set(hostedSession, {
                manager: sessionManager,
                cwd,
                agentName,
                planName: hostedSession.getActiveExecutionWorkflow()?.planName,
            });
        }
        if (result.completed) managers?.delete(key);
    }
    return result;
}

async function continueLast(
    hostedSession: HostedSession,
    userRequest: string,
    execute: (turn: RepairAgentTurn) => Promise<AgentTurnOutcome>,
): Promise<AgentTurnOutcome> {
    let repair = lastRepairSessions.get(hostedSession);
    const workflow = hostedSession.getActiveExecutionWorkflow();
    if (repair && repair.planName !== workflow?.planName) repair = undefined;
    let prompt = userRequest;
    if (!repair) {
        const cwd = workflow?.executionCwd || hostedSession.cwd;
        const plan = workflow?.planName ? await checkoutPlanDocuments.open(cwd).load(workflow.planName) : null;
        const review = plan?.attrs.validationCheckpoint?.reviewState;
        prompt = [
            "Continue the interrupted validation repair in this checkout. Inspect the current files before editing.",
            plan?.markdown || "",
            review ? renderOpenItems(review.reviewLedger) : "",
            review?.lastRepairReport || workflow?.lastRepairReport || "",
            String(plan?.attrs.failureReason || ""),
            "User follow-up:",
            userRequest,
            "After completing the repair, call task_completed. RunWield will rerun CI.",
        ]
            .filter(Boolean)
            .join("\n\n");
        repair = {
            manager: SessionManager.inMemory(cwd),
            cwd,
            agentName: repairAgentName,
            planName: workflow?.planName,
        };
        lastRepairSessions.set(hostedSession, repair);
    }
    return execute({
        cwd: repair.cwd,
        agentName: repair.agentName,
        sessionManager: repair.manager,
        userRequest: prompt,
    });
}

export const hostedRepair = { run, continueLast };

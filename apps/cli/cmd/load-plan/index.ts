import { agentRegistry } from "@runwield/agents";
import { PlanStatuses } from "@runwield/plan-lifecycle";
import { openPlanStore, planRevision, planTitle } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { SYSTEM_BROWSER_PORT } from "@runwield/resources/browser";
import { CLI_BIN } from "@runwield/resources/cli-name";
import { getCwd } from "@runwield/resources/home";
import { requestSessionPlanReview } from "@runwield/session-runtime/plan-review";
import { reviewLoadedPlanDirectly } from "@runwield/session-runtime/saved-plan-review";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { planningAgentFor } from "@runwield/workflow/routing";
import { planTriage } from "@runwield/workflow/state";
import process from "node:process";
import { startInteractiveSession } from "../../../tui/chat-session.ts";
import { confirmProjectDirectory, DirectoryStartupCanceled } from "../../../tui/directory-warning.ts";
import { admitProjectWithIdentityChoice } from "../../../tui/project-identity-entry.ts";
import { setTerminalTitleForName } from "../../../tui/terminal-title.ts";
import { parseArgs } from "../../args.ts";
import { printCommandHelp } from "../help/index.ts";
import type { CommandContext } from "../registry.ts";
import { runSavedPlanMenu } from "./plan-menu.ts";

export { getLoadPlanCompletions } from "./getArgumentCompletions.ts";

export async function runLoadPlanCommand(argv: string[], options: CommandContext = {}): Promise<void> {
    const args = parseArgs(argv, { boolean: ["help"], alias: { h: "help" }, stopEarly: true });
    if (args.help) {
        printCommandHelp("load-plan");
        return;
    }

    let [ref] = args._.map(String);
    let { uiAPI, sessionRuntime, sessionId } = options;
    try {
        if (!uiAPI) {
            if (!ref) throw new Error(`Usage: ${CLI_BIN} load-plan <plan-name-or-id>`);
            const cwd = getCwd();
            if (!(await confirmProjectDirectory(cwd)) || !(await confirmProjectDirectory(projects.primaryRoot(cwd))))
                return;
            const project = await admitProjectWithIdentityChoice(cwd);
            if (!project) return;
            ref = (await openPlanStore(project).plans.get(ref)).id;
            uiAPI = await startInteractiveSession(null, {
                browser: SYSTEM_BROWSER_PORT,
                onSessionReady: (id, runtime) => {
                    sessionId = id;
                    sessionRuntime = runtime;
                },
            });
        }

        const runtime = sessionRuntime;
        const id = sessionId;
        const snapshot = runtime && id ? runtime.getSessionSnapshot(id) : undefined;
        if (!runtime || !id || !snapshot) throw new Error("Loading a Plan requires an active Session.");
        const project = await admitProjectWithIdentityChoice(snapshot.cwd);
        if (!project) return;
        const ui = uiAPI;
        const activateForPlan = async (selectedId: string, title: string) => {
            const result = await runtime.renameSession(selectedId, title);
            if (!result.ok) throw new Error(`Could not name the Session: ${result.error}`);
            setTerminalTitleForName(title);
        };

        await runSavedPlanMenu(project, ref, ui, {
            leaveDraft: () => runtime.leaveDraft(id),
            getDraftWriter: (planId) => runtime.getDraftWriter(id, project.id, planId),
            review: async (plan, intent) => {
                let selectedId = id;
                if (intent === "resume" && options.replaceRuntimeSession) {
                    const candidates = await runtime.listPlanAssociatedSessions(project.root, plan.id);
                    const current = candidates.some(
                        (item) => item.runwieldSessionId === snapshot.managed?.runwieldSessionId,
                    );
                    const prior = candidates.find((item) => !item.archivedAt && item.safePlanningResume);
                    if (!current && prior) {
                        const choice = await ui.promptSelect(`Continue ${plan.name} in its planning Session?`, [
                            { value: "switch", label: "Switch to the planning Session" },
                            { value: "stay", label: "Use this Session" },
                            { value: "cancel", label: "Cancel" },
                        ]);
                        if (choice === "switch") {
                            if (!(await runtime.verifyPlanAssociatedSession(prior)).ok)
                                throw new Error("The saved planning Session is no longer available.");
                            const resumed = await runtime.resumeSession({
                                cwd: project.root,
                                sessionId: prior.runwieldSessionId,
                            });
                            selectedId = resumed.sessionId;
                            options.replaceRuntimeSession(selectedId);
                        } else if (choice !== "stay") return;
                    }
                }
                const agents = agentRegistry.ids.primary;
                const previousAgent = runtime.getEffectiveAgentName(selectedId);
                let keepPlanAgentActive = false;
                try {
                    const result = await reviewLoadedPlanDirectly({
                        intent,
                        projectRoot: project.root,
                        plan,
                        agentName: planningAgentFor(plan.type),
                        uiAPI: {
                            appendSystemMessage: (message, isError, header) => ui.appendSystemMessage(message, isError, header),
                            promptSelect: (prompt, options) => ui.promptSelect(prompt, options),
                        },
                        session: {
                            managedRunwieldSessionId:
                                runtime.getSessionSnapshot(selectedId)?.managed?.runwieldSessionId,
                            getDraftWriter: (projectId, planId) =>
                                runtime.getDraftWriter(selectedId, projectId, planId),
                            leaveDraft: async () => {
                                if (selectedId !== id) await runtime.leaveDraft(id);
                                await runtime.leaveDraft(selectedId);
                            },
                            switchAgent: async (agentName) => {
                                await runtime.switchAgent(selectedId, { agentName });
                            },
                            activateForPlan: (title) => activateForPlan(selectedId, title),
                            executeApprovedPlan: (input) => runtime.executeApprovedPlan(selectedId, input),
                            executePlan: (input) => runtime.executePlan(selectedId, input),
                            runPlanningAgent: (input) => runtime.runPlanningAgent(selectedId, input),
                            runSlicerAgent: (input) => runtime.runSlicerAgent(selectedId, input),
                            reviewPlan: (request) =>
                                requestSessionPlanReview(runtime, selectedId, project.root, request),
                        },
                    });
                    keepPlanAgentActive = result.keepPlanAgentActive;
                } finally {
                    if (!keepPlanAgentActive && previousAgent !== runtime.getEffectiveAgentName(selectedId)) {
                        const returnAgent = previousAgent === agents.SLICER ? agents.ROUTER : previousAgent;
                        await runtime.switchAgent(selectedId, { agentName: returnAgent || agents.ROUTER });
                    }
                }
            },
            execute: async (plan, approvalEvidence) => {
                await activateForPlan(id, planTitle(plan.body, plan.name));
                const result = await runtime.executeApprovedPlan(id, {
                    planName: plan.name,
                    triageMeta: planTriage(plan),
                    approvalEvidence,
                });
                if (result.error) throw new Error(result.error);
                if (
                    result.executionContext ||
                    runtime.getRuntimeActiveExecutionWorkflow(id)?.triageMeta.planId === plan.id
                )
                    await runtime.leaveDraft(id);
            },
            decompose: async (plan) => {
                if (!plan.state.approvedHash) throw new Error("Approve this Epic before splitting it into children.");
                await activateForPlan(id, planTitle(plan.body, plan.name));
                const result = await runtime.runSlicerAgent(id, {
                    planName: plan.name,
                    triageMeta: planTriage(plan),
                    decompositionApproval: { planId: plan.id, revision: plan.state.approvedHash },
                });
                if (!result.ok) throw new Error(result.error || "Could not open Slicer.");
                await runtime.leaveDraft(id);
            },
            validate: async (plan) => {
                await activateForPlan(id, planTitle(plan.body, plan.name));
                const result = await runtime.runValidation(id, { planName: plan.name, triageMeta: planTriage(plan) });
                if (result?.error) throw new Error(result.error);
                if (
                    result?.kind === "verified" ||
                    runtime.getRuntimeActiveExecutionWorkflow(id)?.triageMeta.planId === plan.id
                )
                    await runtime.leaveDraft(id);
                if (result?.kind === "failed" && result.reason) ui.appendSystemMessage(result.reason, true, "RunWield");
            },
            followUp: async (plan, confirmTakeover) => {
                const workflow = await openCheckoutWorkflow({
                    cwd: project.root,
                    planName: plan.name,
                    planId: plan.id,
                });
                const attempt = await workflow.resumeAttempt({ attemptId: plan.state.executionId });
                const nextId = await runtime.replaceSessionForExecutionFollowUp(
                    id,
                    { ...attempt.state, executionStarted: true },
                    { expectedRevision: planRevision(plan), confirmTakeover },
                );
                await runtime.leaveDraft(id);
                options.replaceRuntimeSession?.(nextId);
            },
            integrate: async (plan) => {
                await activateForPlan(id, planTitle(plan.body, plan.name));
                const result = await runtime.runEpicIntegrationGate(id, { epicPlanName: plan.id });
                if (result.kind === "passed")
                    ui.appendSystemMessage(
                        `Open the Integration Gate Report with wld plans report ${plan.name}.`,
                        false,
                        "RunWield",
                    );
                if (result.kind === "findings" && result.repairChild.kind === "plan")
                    ui.appendSystemMessage(
                        `Integration review found issues. Open ${result.repairChild.childPlanName} to address them.`,
                        false,
                        "RunWield",
                    );
            },
            reconcileEpicDelivery: async (plan, confirm) => {
                const store = openPlanStore(project);
                if (plan.state.status === PlanStatuses.REVIEWED) {
                    const { confirmReviewedEpicDelivery } = await import("@runwield/workflow/epic-integration");
                    if (!(await confirmReviewedEpicDelivery(project.root, plan.id, confirm))) return plan;
                    plan = await store.plans.get(plan.id);
                    ui.appendSystemMessage(`Verified delivery for ${plan.name}.`, false, "RunWield");
                }
                if (
                    plan.state.status === PlanStatuses.VERIFIED &&
                    plan.state.publication.status === "published" &&
                    !(await store.workRecords.list(true)).some(({ planIds }) => planIds.includes(plan.id))
                ) {
                    const { openNativeWorkRecordRecording } =
                        await import("@runwield/session-runtime/host/work-records");
                    const result = await openNativeWorkRecordRecording(project.root, { store }).automatic(plan.id);
                    ui.appendSystemMessage(result.message, result.status === "failed", "RunWield");
                }
                return plan;
            },
        });
    } catch (error) {
        if (error instanceof DirectoryStartupCanceled) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (uiAPI) uiAPI.appendSystemMessage(message, true, "RunWield");
        else {
            console.error(message);
            process.exitCode = 1;
        }
    } finally {
        if (options.editor) {
            options.editor.setText("");
            options.editor.disableSubmit = false;
        }
    }
}

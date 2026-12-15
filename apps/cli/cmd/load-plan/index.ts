import { agentRegistry } from "@runwield/agents";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { SYSTEM_BROWSER_PORT } from "@runwield/resources/browser";
import { CLI_BIN } from "@runwield/resources/cli-name";
import { getCwd } from "@runwield/resources/home";
import { requestSessionPlanReview } from "@runwield/session-runtime/plan-review";
import { reviewLoadedPlanDirectly } from "@runwield/session-runtime/saved-plan-review";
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
        const activateForPlan = async (name: string) => {
            setTerminalTitleForName(name);
            await runtime.renameSession(id, name);
        };

        await runSavedPlanMenu(project, ref, ui, {
            review: async (plan) => {
                const agents = agentRegistry.ids.primary;
                const previousAgent = runtime.getEffectiveAgentName(id);
                let keepPlanAgentActive = false;
                try {
                    const result = await reviewLoadedPlanDirectly({
                        projectRoot: project.root,
                        plan,
                        agentName: plan.type === "change" ? agents.PLANNER : agents.ARCHITECT,
                        uiAPI: ui,
                        session: {
                            managedRunwieldSessionId: snapshot.managed?.runwieldSessionId,
                            switchAgent: async (agentName) => {
                                await runtime.switchAgent(id, { agentName });
                            },
                            activateForPlan,
                            executeApprovedPlan: (input) => runtime.executeApprovedPlan(id, input),
                            executePlan: (input) => runtime.executePlan(id, input),
                            runPlanningAgent: (input) => runtime.runPlanningAgent(id, input),
                            runSlicerAgent: (input) => runtime.runSlicerAgent(id, input),
                            reviewPlan: (request) => requestSessionPlanReview(runtime, id, project.root, request),
                        },
                    });
                    keepPlanAgentActive = result.keepPlanAgentActive;
                } finally {
                    if (!keepPlanAgentActive && previousAgent !== runtime.getEffectiveAgentName(id)) {
                        await runtime.switchAgent(id, { agentName: previousAgent || agents.ROUTER });
                    }
                }
            },
            execute: async (plan, approvalEvidence) => {
                const result = await runtime.executeApprovedPlan(id, {
                    planName: plan.name,
                    triageMeta: planTriage(plan),
                    approvalEvidence,
                });
                if (result.error) throw new Error(result.error);
            },
            validate: async (plan) => {
                const result = await runtime.runValidation(id, { planName: plan.name, triageMeta: planTriage(plan) });
                if (result?.error) throw new Error(result.error);
            },
            integrate: async (plan) => {
                const result = await runtime.runEpicIntegrationGate(id, { epicPlanName: plan.id });
                if (result.kind === "passed")
                    ui.appendSystemMessage(`Integration review passed for ${plan.name}.`, false, "RunWield");
                if (result.kind === "findings" && result.repairChild.kind === "plan")
                    ui.appendSystemMessage(
                        `Integration review found issues. Open ${result.repairChild.childPlanName} to address them.`,
                        false,
                        "RunWield",
                    );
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

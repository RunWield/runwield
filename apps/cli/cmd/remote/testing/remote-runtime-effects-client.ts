import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { parseProjectId } from "@runwield/projects";
/** Separate process. Exercise workflow boundaries with a real remote managed operation. */
import type { ExtensionToolContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createBackgroundTaskTool } from "@runwield/session-runtime/host/native-tools/background-task";
import { readFile, writeFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stdinStream } from "../../../../../test-support/stdin-stream.ts";
import { processLines } from "./remote-runtime-lines.ts";
import { configureRemotePersonalResources } from "../personal-resources.ts";
import { configureRemoteSettingsConnection } from "@runwield/pi-ai/settings/remote";
import { configureRemoteModelConnection } from "@runwield/pi-ai/models";
import { configureRemoteMcpConnection } from "@runwield/session-runtime/mcp/host";
import { RemoteSessionControl, type RemoteSessionControlConnection } from "@runwield/session-runtime/remote";
import { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";
import { SessionHost } from "@runwield/session-runtime/host";
import { runValidationPhase, createEngineValidationArgs } from "@runwield/session-runtime/host/validation";
import { continueWorkflowValidation } from "@runwield/session-runtime/host/validation";
import { runPublicationPhase } from "@runwield/workflow/validation-publication";
import { resolvePhaseContext } from "@runwield/workflow/validation-context";
import type { PhaseContext } from "@runwield/workflow/validation-types";
import { createValidationSessionPort } from "@runwield/session-runtime/host/validation";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";

import { withRetainedPlanReadFixture } from "../../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { remoteBackgroundTaskLogDirectory } from "@runwield/session-runtime/background-tasks";
import { git } from "../../../../../test-support/integration/workflow/validation-test-helpers.ts";

interface Input {
    connection: RemoteSessionControlConnection;
    resources: string;
    laptopHome: string;
    cwd: string;
    commandLog: string;
    scenario:
        | "handoff"
        | "validation"
        | "publication"
        | "repair"
        | "supervisor"
        | "publication-catch"
        | "ci-repair-progress"
        | "logs";
}
const lines = processLines(stdinStream());
const input: Input = JSON.parse((await lines.read()).value || "{}");
await lines.cancel();
configureRemotePersonalResources({
    globalRoot: input.resources,
    personalOwner: { kind: "managed-remote", identity: input.laptopHome },
});
configureRemoteSettingsConnection(input.connection);
const clearMcp = configureRemoteMcpConnection(input.connection);
const clearModels = await configureRemoteModelConnection(input.connection);
const host = new SessionHost();
const runtime = new SessionRuntime({
    sessionHost: host,
    sessionStore: null,
    remoteSessionControl: new RemoteSessionControl(input.connection),
    ownerProcessKind: "test",
    ownerInstanceId: crypto.randomUUID(),
});
let ciStarted = 0;
async function runScenario() {
    const { sessionId } = await runtime.createSession({ cwd: input.cwd, agentName: "remote-runtime" });
    await runtime
        .promptUserTurn(sessionId, {
            initialRequest: "Run the boundary scenario.",
            agentName: "remote-runtime",
            customTools: [
                {
                    name: "boundary_scenario",
                    label: "Boundary scenario",
                    description: "Run the requested workflow boundary.",
                    parameters: Type.Object({}),
                    execute: async () => {
                        const session = host.requireSession(sessionId);
                        if (input.scenario === "logs") {
                            const started = session.backgroundTasks.startShell({
                                command: "printf remote-output",
                                cwd: input.cwd,
                            });
                            await session.backgroundTasks.wait(started.task_id);
                            const tool = createBackgroundTaskTool({
                                hostedSession: session,
                                cwd: input.cwd,
                                allowShellStart: false,
                            });
                            const result = await tool.execute(
                                "background-status",
                                { action: "status", task_id: started.task_id },
                                undefined,
                                undefined,
                                {} as ExtensionToolContext,
                            );
                            const status = result.details;
                            if (!status) throw new Error("Background status failed");
                            const directory = remoteBackgroundTaskLogDirectory();
                            console.log(
                                JSON.stringify({
                                    scenario: input.scenario,
                                    status,
                                    directory,
                                    mode: directory ? (await stat(directory)).mode & 0o777 : 0,
                                    sessionMode: (await stat(dirname(status.log_path))).mode & 0o777,
                                    contents: await readFile(status.log_path, "utf8"),
                                }),
                            );
                        } else {
                            const manager = session.getRootSessionManager() as SessionManager | null;
                            if (!manager) throw new Error("Missing root manager");
                            let plan = await checkoutPlanDocuments.open(input.cwd).load("effect-gate");
                            if (!plan) throw new Error("Missing fixture Plan");
                            const planWorkflow = await openCheckoutWorkflow({
                                cwd: session.cwd,
                                planName: "effect-gate",
                                planId: plan.attrs.planId,
                                projectId: parseProjectId(session.getManagedMetadata()?.projectId),
                            });
                            let executionCwd = input.cwd;
                            if (input.scenario !== "handoff") {
                                await planWorkflow.startOrResume({
                                    executionCheckout: session.cwd,
                                    hostedSession: session,
                                    executionHost: sessionExecutionPreparationHost(session),
                                });
                                const workflow = session.getActiveExecutionWorkflow();
                                if (!workflow?.executionCwd || workflow.executionCwd === input.cwd)
                                    throw new Error("Expected isolated worktree");
                                executionCwd = workflow.executionCwd;
                                await writeFile(join(executionCwd, "sentinel.txt"), "remote implementation\n");
                                await (
                                    await planWorkflow.resumeAttempt({
                                        attemptId: workflow?.packageAttemptId || workflow?.worktreeId,
                                        hostedSession: session,
                                    })
                                ).acceptCompletion({});
                                plan = (await checkoutPlanDocuments.open(executionCwd).load("effect-gate"))!;
                            }
                            const args = {
                                hostedSession: session,
                                planName: "effect-gate",
                                planContent: plan.markdown,
                                triageMeta: plan.attrs,
                                git: createGitPort(),
                                localCI: {
                                    run: () => {
                                        ciStarted++;
                                        return Promise.resolve({
                                            kind: "completed" as const,
                                            exitCode: input.scenario === "ci-repair-progress" ? 1 : 0,
                                            output: "passed",
                                        });
                                    },
                                },
                                workRecordMnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                            };
                            if (["publication", "publication-catch", "repair"].includes(input.scenario)) {
                                await runValidationPhase(args);
                                if (input.scenario !== "repair") await runValidationPhase(args);
                            }
                            const engine = createEngineValidationArgs(args);
                            let publicationContext: PhaseContext | undefined;
                            if (input.scenario === "publication" || input.scenario === "publication-catch") {
                                const phase = await resolvePhaseContext(engine);
                                if (phase.kind !== "ok") throw new Error("Publication context unavailable");
                                publicationContext = phase.context;
                            }
                            session.replaceWorkflowContext(
                                { planName: "effect-gate", planId: "effect-gate-plan", status: plan.attrs.status },
                                { persist: true },
                            );
                            const canonicalPlan = await checkoutPlanDocuments.open(executionCwd).load("effect-gate");
                            const beforePlan = await readFile(join(executionCwd, "docs/plans/effect-gate.md"), "utf8");
                            const beforeRefs = await git(input.cwd, ["show-ref"]);
                            const beforeCommands = await readFile(input.commandLog, "utf8");
                            const ciBeforeFault = ciStarted;
                            let saveError = "";
                            try {
                                if (!["supervisor", "publication-catch", "ci-repair-progress"].includes(input.scenario))
                                    manager.appendCustomEntry("effect-gate-fault", { marker: "swallowed-save" });
                            } catch (error) {
                                saveError = String(error);
                            }
                            let boundaryError = "";
                            try {
                                if (input.scenario === "handoff") {
                                    await planWorkflow.startOrResume({
                                        executionCheckout: session.cwd,
                                        hostedSession: session,
                                        executionHost: sessionExecutionPreparationHost(session),
                                    });
                                } else if (input.scenario === "supervisor") {
                                    await continueWorkflowValidation(args);
                                } else if (input.scenario === "validation" || input.scenario === "ci-repair-progress") {
                                    await runValidationPhase(args);
                                } else if (input.scenario === "repair") {
                                    const port = createValidationSessionPort(session);
                                    await port.runIndependentRepairTurn({
                                        kind: "validation",
                                        agentName: "engineer",
                                        userRequest: "Repair the change",
                                        cwd: executionCwd,
                                    });
                                } else {
                                    if (!publicationContext) throw new Error("Publication context missing");
                                    await runPublicationPhase(engine, publicationContext, {
                                        humanReviewMode: "always",
                                        humanReviewDecision: "approved",
                                        humanReviewedAt: new Date().toISOString(),
                                    });
                                }
                            } catch (error) {
                                boundaryError = String(error);
                            }
                            console.log(
                                JSON.stringify({
                                    scenario: input.scenario,
                                    saveError,
                                    boundaryError,
                                    ciStarted,
                                    ciBeforeFault,
                                    executionCwd,
                                    beforePlan,
                                    planStatus: canonicalPlan?.attrs.status,
                                    validationPhase: canonicalPlan?.attrs.validationPhase,
                                    beforeRefs,
                                    beforeCommands,
                                    afterCommands: await readFile(input.commandLog, "utf8"),
                                }),
                            );
                        }
                        return { content: [{ type: "text" as const, text: "Scenario finished." }], details: {} };
                    },
                },
            ],
        })
        .catch((error: Error) => {
            if (input.scenario === "logs") throw error;
            console.log(JSON.stringify({ runtimeError: String(error) }));
        });
}

try {
    if (input.scenario === "logs") await runScenario();
    else await withRetainedPlanReadFixture(input.cwd, runScenario);
} finally {
    await runtime.closeAllSessionsWhenIdle();
    await clearMcp();
    clearModels();
}

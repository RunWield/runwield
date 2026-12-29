import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { projectGit } from "@runwield/projects";
import { planTriage } from "@runwield/workflow/state";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { stat, readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { bunRunArgs } from "../../../../test-support/runtime-source-args.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { git } from "../../../../test-support/git-test-fixture.ts";
import { assertRemoteStorageAbsent, withRemoteWorkflowFixture } from "./testing/remote-runtime-test-fixture.ts";
import { type BackgroundTaskStatus } from "@runwield/session-runtime/background-tasks";
import { deliveryStore, scriptReviewAndRecord, writeFixturePlan } from "./testing/remote-runtime-workflows-fixture.ts";

interface ScenarioReport {
    scenario: string;
    saveError?: string;
    boundaryError?: string;
    ciStarted?: number;
    ciBeforeFault?: number;
    executionCwd?: string;
    beforePlan?: string;
    planStatus?: string;
    validationPhase?: string | null;
    beforeRefs?: string;
    beforeCommands?: string;
    afterCommands?: string;
    directory?: string;
    mode?: number;
    sessionMode?: number;
    contents?: string;
    status?: BackgroundTaskStatus;
}

for (const scenario of [
    "handoff",
    "validation",
    "repair",
    "publication",
    "supervisor",
    "publication-catch",
    "ci-repair-progress",
    "logs",
] as const) {
    test(
        scenario === "logs"
            ? "remote background status reads private transient logs and runtime exit removes them"
            : `a caught remote save fault prevents ${scenario} effects`,
        async () => {
            await withRemoteWorkflowFixture(async (f) => {
                await setCustomSetting("codereview", "none", "project", f.remoteProject);
                if (scenario !== "logs")
                    await writeFixturePlan(
                        f.remoteProject,
                        {
                            name: "effect-gate",
                            body: "# Effect gate\n\nKeep project effects bounded.\n",
                            settings: { classification: "QUICK_FIX", executionAgent: "engineer" },
                        },
                        true,
                    );
                scriptReviewAndRecord(f);
                let faulted = false;
                let atFault: string[] = [];
                let modelsAtFault = 0;
                let commandsAtFault = "";
                async function snapshot(root: string): Promise<string[]> {
                    const result: string[] = [];
                    for (const item of (await readdir(root, { withFileTypes: true })).sort((a, b) =>
                        a.name.localeCompare(b.name),
                    )) {
                        const path = join(root, item.name);
                        if (item.isDirectory()) result.push(...(await snapshot(path)));
                        else if (path.includes("/plans/effect-gate/"))
                            result.push(`${path}:${(await readFile(path)).toString("base64")}`);
                    }
                    return result;
                }
                f.policy.before = async (request, path) => {
                    if (
                        path === "/session/request" &&
                        request.kind === "append" &&
                        (scenario === "supervisor"
                            ? request.contents.includes('"validationGeneration":"')
                            : scenario === "ci-repair-progress"
                              ? request.contents.includes('"ci":"failed"')
                              : scenario === "publication-catch"
                                ? request.contents.includes('"stage":"merge"')
                                : request.contents.includes("effect-gate-fault"))
                    ) {
                        if (!faulted) {
                            atFault = await snapshot(f.resources);
                            modelsAtFault = f.modelRequests.length;
                            commandsAtFault = await readFile(f.remoteCommandLog, "utf8");
                        }
                        faulted = true;
                        return new Response("boundary-save-refused", { status: 503 });
                    }
                };
                const output = await captureForegroundProcess(process.execPath, {
                    args: bunRunArgs(new URL("./testing/remote-runtime-effects-client.ts", import.meta.url).pathname),
                    cwd: f.remoteProject,
                    env: {
                        HOME: f.remoteHome,
                        WLD_TEST_SANDBOX_HOME: f.remoteHome,
                        TMPDIR: join(f.remoteHome, "tmp"),
                        MNEMOTECA_DB_PATH: join(f.remoteHome, "memory.db"),
                        PATH: `${join(f.remoteHome, "bin")}:/usr/bin:/bin`,
                    },
                    stdinText:
                        JSON.stringify({
                            connection: f.connection,
                            resources: f.resources,
                            laptopHome: f.homeDir,
                            cwd: f.remoteProject,
                            commandLog: f.remoteCommandLog,
                            scenario,
                        }) + "\n",
                });
                const stdout = new TextDecoder().decode(output.stdout);
                const stderr = new TextDecoder().decode(output.stderr);
                assertEquals(output.code, 0, stderr + stdout);
                const line = stdout.split("\n").find((line) => line.startsWith('{"scenario":'));
                assert(line, stdout + stderr);
                const report: ScenarioReport = JSON.parse(line);
                assertEquals(report.scenario, scenario);
                if (scenario === "logs") {
                    assert(report.directory);
                    assert(report.status?.kind === "shell");
                    assertEquals(report.mode, 0o700);
                    assertEquals(report.sessionMode, 0o700);
                    assert(relative(join(f.remoteHome, ".wld"), report.directory).startsWith(".."));
                    assertEquals(report.status.state, "completed");
                    assertEquals(report.status.output, "remote-output");
                    assertEquals(report.contents, "remote-output");
                    await assertRejects(() => stat(report.directory!), Error, "ENOENT");
                } else {
                    assert(faulted, `The save bridge must fail before the effect boundary: ${JSON.stringify(report)}`);
                    if (!["supervisor", "publication-catch", "ci-repair-progress"].includes(scenario))
                        assertStringIncludes(report.saveError || "", "Laptop Session save refused (503)");
                    if (!["supervisor", "publication-catch", "ci-repair-progress"].includes(scenario))
                        assertStringIncludes(report.boundaryError || "", "Laptop Session save refused (503)");
                    const afterFault = await snapshot(f.resources);
                    assertEquals(afterFault, atFault, "No Plan or controller write can follow the refused save");
                    assertEquals(f.modelRequests.length, modelsAtFault, "No repair agent may start after the fault");
                    if (["supervisor", "publication-catch", "ci-repair-progress"].includes(scenario))
                        assertEquals(
                            report.afterCommands,
                            commandsAtFault,
                            "No later Git command can follow the in-flight save fault",
                        );
                    assertEquals(report.ciStarted, scenario === "ci-repair-progress" ? 1 : report.ciBeforeFault);
                    const statusAtFault = scenario === "handoff" ? "approved" : "implemented";
                    assertEquals(report.planStatus, statusAtFault);
                    if (scenario === "repair") assertEquals(report.validationPhase, "semantic");
                    assertEquals(
                        report.ciBeforeFault,
                        ["repair", "publication", "publication-catch"].includes(scenario) ? 1 : 0,
                    );
                    if (!["supervisor", "publication-catch", "ci-repair-progress"].includes(scenario))
                        assertEquals(
                            report.afterCommands,
                            report.beforeCommands,
                            "The fault must prevent all later Git commands",
                        );
                    assert(report.executionCwd);
                    if (scenario !== "handoff")
                        assert(
                            report.executionCwd !== f.remoteProject,
                            "The fault must occur after isolated worktree preparation",
                        );
                    if (!["supervisor", "publication-catch", "ci-repair-progress"].includes(scenario))
                        assertEquals((await deliveryStore(f).plans.get("effect-gate")).body, report.beforePlan);
                    if (scenario !== "publication-catch")
                        assertEquals(await git(f.remoteProject, ["show-ref"]), report.beforeRefs);
                }
                await assertRemoteStorageAbsent(f);
            });
        },
    );
}

for (const boundary of ["handoff", "validation", "repair", "publication"] as const) {
    test(`a local Session still performs ${boundary} effects through the same workflow boundary`, async () => {
        await withRemoteWorkflowFixture(async (f) => {
            await setCustomSetting("codereview", "none", "project", f.remoteProject);
            await git(f.remoteProject, ["add", "-f", ".wld/settings.json"]);
            await git(f.remoteProject, ["commit", "-m", "Set the fixture's code review policy"]);
            const { Type } = await import("typebox");
            const { InteractiveSessionRuntime: SessionRuntime } = await import("@runwield/session-runtime/services");
            const { SessionHost } = await import("@runwield/session-runtime/host");
            const { openFileSessionStore } = await import("@runwield/session-runtime/persistence/file-store");
            const { startActiveExecutionWorkflow } = await import("@runwield/workflow/execution-start");
            const { runValidationPhase, createEngineValidationArgs } =
                await import("@runwield/session-runtime/host/validation");
            const { createValidationSessionPort } = await import("@runwield/session-runtime/host/validation");
            const { resolvePhaseContext } = await import("@runwield/workflow/validation-context");
            const { runPublicationPhase } = await import("@runwield/workflow/validation-publication");
            const { writeFile } = await import("node:fs/promises");
            const plan = await writeFixturePlan(
                f.remoteProject,
                {
                    name: "effect-gate",
                    body: "# Local effect gate\n",
                    settings: { classification: "QUICK_FIX", executionAgent: "engineer" },
                },
                true,
            );
            const store = openFileSessionStore();
            const host = new SessionHost();
            const runtime = new SessionRuntime({
                sessionHost: host,
                sessionStore: store,
                ownerProcessKind: "test",
                ownerInstanceId: crypto.randomUUID(),
            });
            let completed = false;
            let ci = 0;
            scriptReviewAndRecord(f);
            try {
                const { sessionId: id } = await runtime.createSession({
                    cwd: f.remoteProject,
                    agentName: "engineer",
                });
                await runtime.promptUserTurn(id, {
                    agentName: "engineer",
                    initialRequest: "Run the local boundary scenario.",
                    customTools: [
                        {
                            name: "boundary_scenario",
                            label: "Boundary scenario",
                            description: "Run a local workflow boundary.",
                            parameters: Type.Object({}),
                            execute: async () => {
                                const session = host.requireSession(id);
                                // This entry is a normal local save, not a remote capability fault.
                                session
                                    .getRootSessionManager()!
                                    .appendCustomEntry?.("effect-gate-fault", { marker: "local-save" });
                                await startActiveExecutionWorkflow({
                                    planName: "effect-gate",
                                    cwd: f.remoteProject,
                                    planId: plan.id,
                                    host: sessionExecutionPreparationHost(session),
                                });
                                const workflow = session.getActiveExecutionWorkflow()!;
                                if (boundary !== "handoff") {
                                    await writeFile(
                                        join(workflow.executionCwd!, "sentinel.txt"),
                                        "local implementation\n",
                                    );
                                    await (
                                        await (
                                            await openCheckoutWorkflow({
                                                cwd: f.remoteProject,
                                                planName: "effect-gate",
                                            })
                                        ).resumeSavedAttempt({
                                            workflow,
                                            hostedSession: session,
                                        })
                                    ).acceptCompletion({});
                                    const implemented = await deliveryStore(f).plans.get(plan.id);
                                    const args = {
                                        hostedSession: session,
                                        planName: "effect-gate",
                                        planContent: implemented.body,
                                        triageMeta: planTriage(implemented),
                                        git: projectGit,
                                        localCI: {
                                            run: () => {
                                                ci++;
                                                return Promise.resolve({
                                                    kind: "completed" as const,
                                                    check: { coverage: "full" as const },
                                                    exitCode: 0,
                                                    output: "passed",
                                                });
                                            },
                                        },
                                    };
                                    await runValidationPhase(args);
                                    if (boundary === "repair") {
                                        await createValidationSessionPort(session).runIndependentRepairTurn({
                                            kind: "validation",
                                            agentName: "engineer",
                                            userRequest: "Repair the local change.",
                                            cwd: workflow.executionCwd!,
                                        });
                                    } else if (boundary === "publication") {
                                        await runValidationPhase(args);
                                        const engine = createEngineValidationArgs(args);
                                        const phase = await resolvePhaseContext(engine);
                                        assertEquals(phase.kind, "ok");
                                        if (phase.kind !== "ok")
                                            throw new Error("Local publication context unavailable");
                                        await runPublicationPhase(engine, phase.context);
                                        const result = await runPublicationPhase(engine, phase.context);
                                        assertEquals(result.kind, "verified", JSON.stringify(result));
                                    }
                                }
                                completed = true;
                                return { content: [{ type: "text" as const, text: "Finished." }], details: {} };
                            },
                        },
                    ],
                });
                assert(completed, "The local operation must pass the live-capability boundary");
                assertEquals(ci, boundary === "handoff" ? 0 : 1);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                store.close();
            }
        });
    });
}

import type { ValidationLocalCIResult } from "@runwield/workflow/host-contract";
import { ok as assert } from "node:assert/strict";
import process from "node:process";
import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configureFixtureIdentity, git } from "../../git-test-fixture.ts";
import { dispatchPostTriage } from "@runwield/session-runtime/host/interactive-workflow";
import { createAgentHandler } from "@runwield/session-runtime/host/active-agent";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { fauxAssistantMessage, fauxToolCall, fauxText } from "@earendil-works/pi-ai";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import { ensureRootAgentSession } from "@runwield/session-runtime/host/native-session";
import { attachRecorder, makeUi, type ValidationUiRecorder } from "./validation-test-helpers.ts";
import { sessionMechanicalValidation, type LocalCIPort } from "@runwield/session-runtime/mechanical-validation";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { runMechanicalValidation } from "@runwield/session-runtime/host/validation";
import { readExecutionWorkflowSnapshot } from "@runwield/session-runtime/transcript";

interface MechanicalFixture {
    hostedSession: HostedSession;
    rootAgentSession: AgentSession;
    sessionManager: SessionManager;
    ui: ValidationUiRecorder;
}

interface LocalCIFixture {
    calls: string[];
    port: LocalCIPort;
}

function defineLocalCIFixture(results: ValidationLocalCIResult[]): LocalCIFixture {
    const remaining = [...results];
    const calls: string[] = [];
    return {
        calls,
        port: {
            run: async ({ cwd, onCommandStart }) => {
                calls.push(cwd);
                const result = remaining.shift();
                if (!result) throw new Error("Local CI fixture exhausted");
                if (result.kind === "completed") await onCommandStart?.("fixture check", result.check);
                return result;
            },
        },
    };
}

async function activateMechanicalFixture(
    projectRoot: string,
    sessionManager = SessionManager.inMemory(projectRoot),
): Promise<MechanicalFixture> {
    const ui = makeUi();
    const hostedSession = attachRecorder(
        new HostedSession({
            id: `mechanical-validation-${crypto.randomUUID()}`,
            cwd: projectRoot,
        }),
        ui,
    );
    hostedSession.setRootSessionManager(sessionManager);
    const rootAgentSession = await ensureRootAgentSession({
        hostedSession,
        agentName: "engineer",
        sessionManager,
    });
    assert("agent" in rootAgentSession);
    return { hostedSession, rootAgentSession, sessionManager, ui };
}

function taskCompletedMessage(summary: string) {
    return fauxAssistantMessage(fauxToolCall("task_completed", { message: summary }));
}

test("runLocalCI emits one semantic validation tool lifecycle", async () => {
    await withRuntimeCommandFixture("validation-local-ci-", async ({ projectRoot }) => {
        const ui = makeUi();
        const hostedSession = attachRecorder(new HostedSession({ id: "validation-local-ci", cwd: projectRoot }), ui);
        ui.promptText = () => Promise.resolve("printf validation-output");

        const result = await sessionMechanicalValidation.run({ hostedSession, cwd: projectRoot });

        assertEquals(result.kind, "completed");
        if (result.kind !== "completed") throw new Error("CI should complete.");
        assertEquals(result.exitCode, 0);
        assertEquals(
            ui.toolCalls.some((call) => call.name === "bash" && call.args === "printf validation-output"),
            true,
        );
        assertEquals(
            ui.toolOutputs.some((output) => output.includes("validation-output")),
            true,
        );
        assertEquals(
            ui.toolResults.some((result) => !result.isError),
            true,
        );
        await hostedSession.dispose();
    });
});

test("runLocalCI streams large validation output without failing the process buffer", async () => {
    await withRuntimeCommandFixture("validation-large-output-", async ({ projectRoot }) => {
        const ui = makeUi();
        const hostedSession = attachRecorder(
            new HostedSession({ id: "validation-large-output", cwd: projectRoot }),
            ui,
        );
        ui.promptText = () =>
            Promise.resolve(
                // A single pipe preserves the order of the large output and the tail marker.
                `${JSON.stringify(process.execPath)} -e "console.log('x'.repeat(1200000)); console.log('tail-marker')"`,
            );

        const result = await sessionMechanicalValidation.run({ hostedSession, cwd: projectRoot });

        assertEquals(result.kind, "completed");
        if (result.kind !== "completed") throw new Error("CI should complete.");
        assertEquals(result.exitCode, 0);
        assertStringIncludes(result.output, "tail-marker");
        assertStringIncludes(result.output, "Output truncated; showing the last");
        assertEquals(
            ui.toolResults.some((result) => !result.isError),
            true,
        );
        await hostedSession.dispose();
    });
});

for (const enabled of [false, true]) {
    test(`Mechanical Validation returns to Engineer after CI with Manual QA ${enabled ? "on" : "unset"}`, async () => {
        await withRuntimeCommandFixture(
            "mechanical-pass-",
            async ({ projectRoot, alternateRoot, setModelResponseFactory }) => {
                if (enabled) setExactProjectCustomSetting("generateManualQaChecklist", true, projectRoot);
                let modelCalls = 0;
                setModelResponseFactory(() => {
                    modelCalls++;
                    return fauxAssistantMessage(
                        fauxToolCall("manual_qa_completed", {
                            checklistMarkdown:
                                "Manual verification steps for small-fix\n- [ ] Save settings and reload.",
                        }),
                    );
                });
                const fixture = await activateMechanicalFixture(projectRoot);
                const ci = defineLocalCIFixture([
                    { kind: "completed", check: { coverage: "full" }, exitCode: 0, output: "ok" },
                ]);

                const result = await runMechanicalValidation(
                    {
                        hostedSession: fixture.hostedSession,
                        sessionManager: fixture.sessionManager,
                        cwd: alternateRoot,
                        manualQaName: "small-fix",
                        manualQaContext: "Fix the settings save action.",
                    },
                    ci.port,
                );

                assertEquals(result, { passed: true, attempts: 0 });
                assertEquals(ci.calls, [alternateRoot]);
                assertEquals(modelCalls, enabled ? 1 : 0);
                assertEquals(fixture.hostedSession.getRootAgentName(), "engineer");
                assertEquals(
                    fixture.sessionManager
                        .getBranch()
                        .some(
                            (entry) => entry.type === "custom" && entry.customType === "runwield.manual_qa_checklist",
                        ),
                    enabled,
                );
                assertEquals(fixture.ui.systemCalls.map((call) => call.validationProgress?.stage).filter(Boolean), [
                    "cycle",
                    "cycle",
                    "ci",
                    "cycle",
                    ...(enabled ? ["manual_qa"] : []),
                    "terminal",
                ]);
                assertEquals(fixture.ui.messages.includes("Making the quick fix test list."), enabled);
                assertEquals(
                    fixture.ui.messages.includes("Quick Fix complete. The full Verification Command passed."),
                    true,
                );
                await fixture.hostedSession.dispose();
            },
        );
    });
}

test("Mechanical Validation repairs through the real Engineer turn and then passes", async () => {
    await withRuntimeCommandFixture("mechanical-repair-", async ({ projectRoot, setModelMessages }) => {
        setExactProjectCustomSetting("generateManualQaChecklist", true, projectRoot);
        setModelMessages([
            taskCompletedMessage("- Repaired the fixture failure."),
            fauxAssistantMessage(
                fauxToolCall("manual_qa_completed", {
                    checklistMarkdown: "Manual verification steps for quick-fix\n- [ ] Exercise the repair.",
                }),
            ),
        ]);
        const fixture = await activateMechanicalFixture(projectRoot);
        const ci = defineLocalCIFixture([
            { kind: "completed", check: { coverage: "full" }, exitCode: 1, output: "fixture failure" },
            { kind: "completed", check: { coverage: "full" }, exitCode: 0, output: "ok" },
        ]);

        const result = await runMechanicalValidation(
            {
                hostedSession: fixture.hostedSession,
                sessionManager: fixture.sessionManager,
                cwd: projectRoot,
            },
            ci.port,
        );

        assertEquals(result, { passed: true, attempts: 1 });
        assertEquals(ci.calls, [projectRoot, projectRoot]);
        assertEquals(fixture.hostedSession.getRootAgentName(), "engineer");
        await fixture.hostedSession.dispose();
    });
});

test("Mechanical Validation ignores task completion from an earlier Engineer turn", async () => {
    await withRuntimeCommandFixture(
        "mechanical-stale-completion-",
        async ({ projectRoot, alternateRoot, setModelResponseFactory }) => {
            await prepareQuickFixRepository(projectRoot);
            const checkBaseTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
            setExactProjectCustomSetting("mechanicalValidation", "full", projectRoot);
            let prompt = "";
            setModelResponseFactory((context) => {
                prompt = JSON.stringify(context);
                return fauxAssistantMessage(fauxText("I stopped before completing the repair."));
            });
            const manager = SessionManager.create(projectRoot, alternateRoot);
            const fixture = await activateMechanicalFixture(projectRoot, manager);
            fixture.hostedSession.setActiveExecutionWorkflow({
                planName: "quick-fix",
                triageMeta: { classification: "QUICK_FIX", summary: "Preserve settings" },
                executionAgent: "engineer",
                executionStarted: true,
                executionAttemptStartedAtMs: 42,
                projectRoot,
                executionCwd: projectRoot,
                checkBaseTree,
                manualQaName: "settings",
                manualQaContext: "Verify after a reload.",
            });
            fixture.rootAgentSession.agent.state.messages.push({
                role: "toolResult",
                toolCallId: "stale-task-completed",
                toolName: "task_completed",
                content: [{ type: "text", text: "Completed earlier work." }],
                isError: false,
                timestamp: Date.now(),
            });
            setExactProjectCustomSetting("verification_command", "printf still-failing; exit 1", projectRoot);

            const result = await runMechanicalValidation(
                {
                    hostedSession: fixture.hostedSession,
                    sessionManager: fixture.sessionManager,
                    cwd: projectRoot,
                },
                sessionMechanicalValidation,
            );

            assertStringIncludes(prompt, "The output below is a tail; the full log path is at its end.");
            assertStringIncludes(
                prompt,
                "Read the log from the start when the tail shows timeouts, interrupted checks",
            );
            assertStringIncludes(prompt, "Full validation output saved to");
            assertStringIncludes(prompt, "still-failing");
            assertEquals(result.passed, false);
            assertEquals(
                result.reason,
                "Engineer stopped on a blocker during the QUICK_FIX repair. Its last message says what stopped it.",
            );
            const sessionFile = manager.getSessionFile();
            assert(sessionFile);
            const reopened = SessionManager.open(sessionFile, alternateRoot, projectRoot);
            const firstPending = reopened
                .getBranch()
                .map((entry) => readExecutionWorkflowSnapshot({ getBranch: () => [entry] })?.workflow)
                .find((workflow) => workflow?.validationContinuation);
            assertEquals(firstPending?.executionAttemptStartedAtMs, 42);
            assertEquals(firstPending?.projectRoot, projectRoot);
            assertEquals(firstPending?.triageMeta.summary, "Preserve settings");
            assertEquals(firstPending?.manualQaName, "settings");
            assertEquals(firstPending?.manualQaContext, "Verify after a reload.");
            assertEquals(fixture.hostedSession.getActiveExecutionWorkflow(), firstPending);

            setExactProjectCustomSetting("mechanicalValidation", "auto", projectRoot);
            const retryCI = defineLocalCIFixture([{ kind: "canceled", output: "Retry canceled." }]);
            const retry = await runMechanicalValidation(
                { hostedSession: fixture.hostedSession, sessionManager: manager },
                {
                    run(options) {
                        assertEquals(options.affectedSince, undefined);
                        return retryCI.port.run(options);
                    },
                },
            );
            assertEquals(retry.reason, "canceled");
            assertEquals(readExecutionWorkflowSnapshot(manager)?.workflow, firstPending);
            await fixture.hostedSession.dispose();
        },
    );
});

test("Mechanical Validation stops after three real Engineer repair completions", async () => {
    await withRuntimeCommandFixture("mechanical-exhausted-", async ({ projectRoot, setModelMessages }) => {
        setModelMessages([
            taskCompletedMessage("- First repair attempt."),
            taskCompletedMessage("- Second repair attempt."),
            taskCompletedMessage("- Third repair attempt."),
        ]);
        const fixture = await activateMechanicalFixture(projectRoot);
        const ci = defineLocalCIFixture(
            Array.from({ length: 4 }, () => ({
                kind: "completed" as const,
                check: { coverage: "full" as const },
                exitCode: 1,
                output: "still broken",
            })),
        );

        const result = await runMechanicalValidation(
            {
                hostedSession: fixture.hostedSession,
                sessionManager: fixture.sessionManager,
                cwd: projectRoot,
            },
            ci.port,
        );

        assertEquals(result.passed, false);
        assertEquals(result.attempts, 3);
        assertEquals(ci.calls.length, 4);
        assertEquals(
            fixture.ui.messages.some((message) => message.includes("quick fix tests still fail after 3 tries")),
            true,
        );
        assertEquals(
            fixture.sessionManager
                .getBranch()
                .some((entry) => entry.type === "custom" && entry.customType === "runwield.manual_qa_checklist"),
            false,
        );
        await fixture.hostedSession.dispose();
    });
});

test("Mechanical Validation preserves the Engineer session when local CI is canceled", async () => {
    await withRuntimeCommandFixture("mechanical-canceled-", async ({ projectRoot }) => {
        const fixture = await activateMechanicalFixture(projectRoot);
        const ci = defineLocalCIFixture([
            {
                kind: "canceled",
                output: "Validation canceled.",
            },
        ]);

        const result = await runMechanicalValidation(
            {
                hostedSession: fixture.hostedSession,
                sessionManager: fixture.sessionManager,
                cwd: projectRoot,
            },
            ci.port,
        );

        assertEquals(result, { passed: false, attempts: 0, reason: "canceled" });
        assertEquals(fixture.hostedSession.getRootAgentName(), "engineer");
        assertEquals(
            fixture.ui.messages.some((message) => message.includes("quick fix tests were stopped")),
            true,
        );
        await fixture.hostedSession.dispose();
    });
});

async function prepareQuickFixRepository(projectRoot: string) {
    const first = "export function readQuickFixValue() { return 1; }\n";
    const prior = "export function readExistingUserValue() { return 1; }\n";
    await git(projectRoot, ["init", "-b", "main"]);
    await configureFixtureIdentity(projectRoot);
    await Promise.all([
        writeFile(join(projectRoot, ".gitignore"), ".wld/\nargs.jsonl\n"),
        writeFile(join(projectRoot, "quick.ts"), first),
        writeFile(join(projectRoot, "user.ts"), prior),
        writeFile(
            join(projectRoot, "user.test.ts"),
            'import { readExistingUserValue } from "./user";\ntest("user", () => readExistingUserValue());\n',
        ),
        writeFile(
            join(projectRoot, "quick.test.ts"),
            'import { readQuickFixValue } from "./quick";\ntest("quick", () => readQuickFixValue());\n',
        ),
        writeFile(
            join(projectRoot, "runner.mjs"),
            `import { appendFileSync } from 'node:fs';
const files = process.argv.slice(2);
appendFileSync('args.jsonl', JSON.stringify(files) + '\\n');
if (files.includes('new.test.ts') && !(await Bun.file('repair.ts').exists())) process.exitCode = 1;
`,
        ),
    ]);
    await git(projectRoot, ["add", "."]);
    await git(projectRoot, ["commit", "-m", "Base"]);
    // These edits belong to the user and must not make user.test.ts part of the check.
    await writeFile(join(projectRoot, "user.ts"), prior.replace("return 1", "return 2"));
}

const quickFixTriage = { routingIntent: "QUICK_FIX", complexity: "LOW", summary: "Check the Quick Fix" } as const;

async function dispatchQuickFix(fixture: MechanicalFixture) {
    return await dispatchPostTriage({
        hostedSession: fixture.hostedSession,
        sessionManager: fixture.sessionManager,
        triage: quickFixTriage,
        userRequest: "Update the Quick Fix value.",
        localCI: sessionMechanicalValidation,
        images: [],
    });
}

test("CORE-VAL-14: a Quick Fix runs affected tests", async () => {
    await withRuntimeCommandFixture(
        "quick-fix-affected-",
        async ({ projectRoot, setModelMessages }) => {
            await prepareQuickFixRepository(projectRoot);
            setExactProjectCustomSetting(
                "verification_command",
                "bun runner.mjs quick.test.ts user.test.ts",
                projectRoot,
            );
            setExactProjectCustomSetting("affected_tests_command", "bun runner.mjs {tests}", projectRoot);
            setModelMessages([
                fauxAssistantMessage(
                    fauxToolCall("write", {
                        path: "quick.ts",
                        content: "export function readQuickFixValue() { return 2; }\n",
                    }),
                ),
                fauxAssistantMessage(
                    fauxToolCall("write", { path: "new.test.ts", content: 'test("a new test", () => true);\n' }),
                ),
                taskCompletedMessage("Changed one function and wrote a test."),
                fauxAssistantMessage(
                    fauxToolCall("write", { path: "repair.ts", content: "export const repair = true;\n" }),
                ),
                taskCompletedMessage("Fixed the failure."),
            ]);
            const fixture = await activateMechanicalFixture(projectRoot);
            try {
                await dispatchQuickFix(fixture);
                const runs = (await readFile(join(projectRoot, "args.jsonl"), "utf8"))
                    .trim()
                    .split("\n")
                    .map((line): string[] => JSON.parse(line));
                assertEquals(
                    runs.map((files) => files.sort()),
                    [
                        ["new.test.ts", "quick.test.ts"],
                        ["new.test.ts", "quick.test.ts"],
                    ],
                );
                const commands = fixture.ui.toolCalls.filter(({ name }) => name === "bash").map(({ args }) => args);
                assertEquals(commands.length, 2);
                for (const command of commands) {
                    assertStringIncludes(command, "new.test.ts");
                    assertStringIncludes(command, "quick.test.ts");
                    assertEquals(command.includes("user.test.ts"), false);
                }
                assert(fixture.ui.messages.includes("Running 2 affected test files."));
            } finally {
                await fixture.hostedSession.dispose();
            }
        },
        { useRealCymbal: true },
    );
});

for (const initialMode of ["full", "off"] as const) {
    test(`CORE-VAL-14: a Quick Fix switched from ${initialMode} to auto uses its original baseline`, async () => {
        await withRuntimeCommandFixture(
            "quick-fix-switch-mode-",
            async ({ projectRoot, setModelMessages }) => {
                await prepareQuickFixRepository(projectRoot);
                setExactProjectCustomSetting("mechanicalValidation", initialMode, projectRoot);
                setExactProjectCustomSetting(
                    "verification_command",
                    "bun runner.mjs quick.test.ts user.test.ts",
                    projectRoot,
                );
                setExactProjectCustomSetting("affected_tests_command", "bun runner.mjs {tests}", projectRoot);
                setModelMessages([
                    fauxAssistantMessage(
                        fauxToolCall("write", {
                            path: "quick.ts",
                            content: "export function readQuickFixValue() { return 2; }\n",
                        }),
                    ),
                    fauxAssistantMessage(fauxText("Should I keep this change?")),
                ]);
                const fixture = await activateMechanicalFixture(projectRoot);
                try {
                    await dispatchQuickFix(fixture);
                    assertEquals(
                        fixture.ui.toolCalls.filter(({ name }) => name === "bash"),
                        [],
                    );
                    setExactProjectCustomSetting("mechanicalValidation", "auto", projectRoot);
                    const answer = createAgentHandler("engineer", { hostedSession: fixture.hostedSession });
                    setModelMessages([taskCompletedMessage("Kept the change.")]);
                    await answer("Yes, keep the change.", [], fixture.sessionManager);
                    setModelMessages([
                        fauxAssistantMessage(
                            fauxToolCall("write", {
                                path: "quick.ts",
                                content: "export function readQuickFixValue() { return 3; }\n",
                            }),
                        ),
                        taskCompletedMessage("Updated the value."),
                    ]);
                    await answer("Change the value to 3 as well.", [], fixture.sessionManager);
                    assertEquals((await readFile(join(projectRoot, "args.jsonl"), "utf8")).trim().split("\n"), [
                        '["quick.test.ts"]',
                        '["quick.test.ts"]',
                    ]);
                } finally {
                    await fixture.hostedSession.dispose();
                }
            },
            { useRealCymbal: true },
        );
    });
}

test("a Quick Fix with no affected command runs the full command and explains why", async () => {
    await withRuntimeCommandFixture("quick-fix-fallback-", async ({ projectRoot, setModelMessages }) => {
        await prepareQuickFixRepository(projectRoot);
        setExactProjectCustomSetting("verification_command", "bun runner.mjs quick.test.ts user.test.ts", projectRoot);
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("write", {
                    path: "quick.ts",
                    content: "export function readQuickFixValue() { return 2; }\n",
                }),
            ),
            taskCompletedMessage("Changed the fixture."),
        ]);
        const fixture = await activateMechanicalFixture(projectRoot);
        try {
            await dispatchQuickFix(fixture);
            assertEquals(
                (await readFile(join(projectRoot, "args.jsonl"), "utf8")).trim(),
                '["quick.test.ts","user.test.ts"]',
            );
            assert(fixture.ui.toolCalls.some(({ args }) => args === "bun runner.mjs quick.test.ts user.test.ts"));
            assert(
                fixture.ui.messages.some(
                    (message) =>
                        message.includes("full Verification Command") && message.includes("affected_tests_command"),
                ),
            );
        } finally {
            await fixture.hostedSession.dispose();
        }
    });
});

for (const mode of ["auto", "full", "off"] as const) {
    test(`a Quick Fix starts with an unsnapshotable checkout (${mode})`, async () => {
        await withRuntimeCommandFixture("quick-fix-no-baseline-", async ({ projectRoot, setModelMessages }) => {
            await prepareQuickFixRepository(projectRoot);
            await git(projectRoot, ["init", "nested"]);
            await writeFile(join(projectRoot, "nested", "untracked.txt"), "Nested repository with no commit.");
            setExactProjectCustomSetting("mechanicalValidation", mode, projectRoot);
            setExactProjectCustomSetting(
                "verification_command",
                "bun runner.mjs quick.test.ts user.test.ts",
                projectRoot,
            );
            setExactProjectCustomSetting("affected_tests_command", "bun runner.mjs {tests}", projectRoot);
            setModelMessages([
                fauxAssistantMessage(
                    fauxToolCall("write", {
                        path: "quick.ts",
                        content: "export function readQuickFixValue() { return 2; }\n",
                    }),
                ),
                taskCompletedMessage("Changed the fixture."),
            ]);
            const fixture = await activateMechanicalFixture(projectRoot);
            try {
                await dispatchQuickFix(fixture);
                assertStringIncludes(await readFile(join(projectRoot, "quick.ts"), "utf8"), "return 2");
                assertEquals(
                    fixture.ui.toolCalls.filter(({ name }) => name === "bash").map(({ args }) => args),
                    mode === "off" ? [] : ["bun runner.mjs quick.test.ts user.test.ts"],
                );
                if (mode === "auto") {
                    assert(fixture.ui.messages.some((message) => message.includes("baseline")));
                }
            } finally {
                await fixture.hostedSession.dispose();
            }
        });
    });
}

test("a Quick Fix with checks off finishes and opens Manual QA without a passing check", async () => {
    await withRuntimeCommandFixture("quick-fix-checks-off-", async ({ projectRoot, setModelResponseFactories }) => {
        await prepareQuickFixRepository(projectRoot);
        setExactProjectCustomSetting("mechanicalValidation", "off", projectRoot);
        setExactProjectCustomSetting("generateManualQaChecklist", true, projectRoot);
        let qaPrompt = "";
        setModelResponseFactories([
            () =>
                fauxAssistantMessage(
                    fauxToolCall("write", {
                        path: "quick.ts",
                        content: "export function readQuickFixValue() { return 2; }\n",
                    }),
                ),
            () => taskCompletedMessage("Changed the fixture."),
            (context) => {
                qaPrompt = JSON.stringify(context);
                return fauxAssistantMessage(
                    fauxToolCall("manual_qa_completed", { checklistMarkdown: "- [ ] Test the updated value." }),
                );
            },
        ]);
        const fixture = await activateMechanicalFixture(projectRoot);
        fixture.ui.promptText = () => {
            throw new Error("Checks off must not ask for a command.");
        };
        try {
            await dispatchQuickFix(fixture);
            assertEquals(
                fixture.ui.toolCalls.filter(({ name }) => name === "bash"),
                [],
            );
            assertStringIncludes(qaPrompt, "Automated checks did not run.");
            const terminal = fixture.ui.systemCalls.findLast(
                ({ validationProgress }) => validationProgress?.stage === "terminal",
            );
            assertEquals(terminal?.validationProgress?.checks.ci, "skipped");
            assertStringIncludes(terminal?.message ?? "", "Project checks are off");
            assertEquals(terminal?.message.includes("passed"), false);
        } finally {
            await fixture.hostedSession.dispose();
        }
    });
});

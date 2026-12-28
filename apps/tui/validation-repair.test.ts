import assert from "node:assert/strict";
import { test } from "node:test";
import process from "node:process";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { NO_OPEN_BROWSER_PORT } from "@runwield/resources/browser";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { readValidationCheckpoint } from "@runwield/workflow/validation-attempt";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { PENDING_SEGMENT_CONTINUATION_CUSTOM_TYPE } from "@runwield/session-runtime/transcript";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { createInteractiveTuiComposition } from "./interactive-tui-composition.ts";
import { VirtualTerminal } from "./testing/virtual-terminal.ts";

for (const startupFailures of [1, 2]) {
    const scenario = startupFailures === 1 ? "CORE-VAL-10" : "CORE-VAL-11";
    test(`${scenario}: the TUI ${startupFailures === 1 ? "retries repair startup" : "pauses repair startup and resumes with Ctrl+Enter"}`, async (t) => {
        await withRuntimeCommandFixture("tui-repair-startup-", async ({ projectRoot, setModelResponseFactories }) => {
            process.chdir(projectRoot);
            workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
            await workflowValidationCommand.save(
                projectRoot,
                "echo 'Repair fixture check failed'; exit 1",
                "exact-project",
            );
            const { plans } = openPlanStore(await projects.open(projectRoot));
            const terminal = new VirtualTerminal({ columns: 156, rows: 48 });
            const composition = await createInteractiveTuiComposition(null, {
                browser: NO_OPEN_BROWSER_PORT,
                terminal,
                initialAgentName: "planner",
                skipModelWelcome: true,
            });
            try {
                const { runtime, sessionId } = composition;
                runtime.setInteractionAdapter(sessionId, {
                    supportsInteraction: () => true,
                    requestInteraction(request) {
                        assert.equal(request.type, "plan_review");
                        return { outcome: "accepted", _meta: { approved: true, approvalAction: "run" } };
                    },
                });
                const appendModel = SessionManager.prototype.appendModelChange;
                const reason = "Could not record the repair Agent model.";
                let failed = 0;
                t.mock.method(
                    SessionManager.prototype,
                    "appendModelChange",
                    function (this: SessionManager, ...args: Parameters<typeof appendModel>) {
                        const repair = this.getEntries().some(
                            (entry) =>
                                entry.type === "custom" &&
                                entry.customType === PENDING_SEGMENT_CONTINUATION_CUSTOM_TYPE &&
                                entry.data !== null &&
                                typeof entry.data === "object" &&
                                "kind" in entry.data &&
                                entry.data.kind === "validation_repair",
                        );
                        if (repair && failed < startupFailures) {
                            failed++;
                            throw new Error(reason);
                        }
                        return appendModel.apply(this, args);
                    },
                );
                const repairPrompts: string[] = [];
                setModelResponseFactories([
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("write_plan", { name: "feature", body: "# Feature", mode: "review" }),
                        ),
                    () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "Implemented." })),
                    (context) => {
                        repairPrompts.push(JSON.stringify(context.messages));
                        return fauxAssistantMessage("I need help with the failed check.");
                    },
                ]);
                const request = "Prepare the repair fixture change";
                terminal.typeText(request);
                terminal.pressEnter();
                await composition.waitForIdle(10_000);
                assert.equal(failed, startupFailures);
                const screen = terminal.getScreenText();
                assert.doesNotMatch(terminal.getScrollbackText(), /could not send (?:that|the) message/i);
                terminal.typeText("Draft probe");
                await composition.waitForIdle();
                const draftLine = terminal.getViewportLines().find((line) => line.includes("Draft probe"));
                assert(draftLine, "The editor should display the new draft");
                assert.match(
                    draftLine,
                    /^\s*Draft probe(?:\s|$)/,
                    "The submitted request must not be restored in the editor",
                );
                if (startupFailures === 2) {
                    assert(screen.includes(reason));
                    assert.match(screen, /Resume repair/);
                    assert.deepEqual(repairPrompts, []);
                    const saved = await plans.get("feature");
                    assert.equal(readValidationCheckpoint(saved)?.repair?.dispatched, undefined);
                    assert.equal(saved.validationCounts?.ciRepairs ?? 0, 0);
                    terminal.input("\x1d"); // Session → Artifacts
                    terminal.input("\x1d"); // Artifacts → Workflow
                    await composition.waitForIdle();
                    assert.match(terminal.getScreenText(), /│\s+Resume repair/);
                    terminal.input("\x1b[13;5u");
                    await composition.waitForIdle(10_000);
                }
                assert.equal(repairPrompts.length, 1, terminal.getScreenText());
                assert.match(repairPrompts[0], /Repair fixture check failed/);
                assert.equal((await plans.get("feature")).validationCounts?.ciRepairs, 1);
            } finally {
                await composition.dispose();
            }
        });
    });
}

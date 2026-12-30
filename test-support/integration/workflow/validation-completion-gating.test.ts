import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { strictEqual as assertStrictEquals } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";

import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { HostedSession } from "@runwield/session-runtime/host";
import { ensureRootAgentSession } from "@runwield/session-runtime/host/native-session";
import { createValidationSessionPort } from "@runwield/session-runtime/host/validation";
import { attachRecorder, makeUi, makeValidationProjectRoot, runValidationLoop } from "./validation-test-helpers.ts";

type RepairRunOptions = {
    reportCompletion: boolean;
    readLog?: boolean;
};

async function primeRepairRoot(hostedSession: HostedSession, projectRoot: string) {
    await ensureRootAgentSession({
        hostedSession,
        agentName: "engineer",
        cwd: projectRoot,
    });
}

async function runCiRepair({ reportCompletion, readLog = false }: RepairRunOptions) {
    return await withRuntimeCommandFixture("validation-ci-repair-", async ({ setModelResponseFactories }) => {
        const projectRoot = await makeValidationProjectRoot("p", {
            classification: "PLANNED_CHANGE",
            status: "implemented",
            humanReviewMode: "none",
        });
        const project = await projects.open(projectRoot);
        const { plans } = openPlanStore(project);
        const plan = await plans.get("p");
        const writer = await plans.lock(plan.id, "validation");
        const checkout = await openCheckoutWorkflow({ cwd: projectRoot, planId: plan.id, planName: plan.name });
        const { state } = await checkout.resumeAttempt();
        await workflowExecutionPreferences.update(projectRoot, "project", {
            key: "autoGenerateWorkRecords",
            enabled: false,
        });
        if (reportCompletion) setExactProjectCustomSetting("generateManualQaChecklist", true, projectRoot);
        const ui = makeUi();
        const hostedSession = attachRecorder(new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot }), ui);
        const prompts: string[] = [];
        const respond: Parameters<typeof setModelResponseFactories>[0][number] = (context) => {
            prompts.push(JSON.stringify(context));
            if (readLog && prompts.length === 1) {
                const path = prompts[0].match(/Full validation output saved to (.+?\.log)/)?.[1];
                if (!path) throw new Error("Repair Agent must receive the full log path");
                return fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" });
            }
            return reportCompletion
                ? fauxAssistantMessage(fauxToolCall("task_completed", { message: "- CI repair completed." }))
                : fauxAssistantMessage(fauxText("CI repair remains incomplete."));
        };
        setModelResponseFactories(
            reportCompletion
                ? [
                      respond,
                      () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                      () =>
                          fauxAssistantMessage(
                              fauxToolCall("manual_qa_completed", { checklistMarkdown: "- [ ] Check the fixture." }),
                          ),
                  ]
                : readLog
                  ? [respond, respond]
                  : [respond],
        );
        await primeRepairRoot(hostedSession, projectRoot);
        hostedSession.setActiveExecutionWorkflow({ ...state, writer, validationContinuation: true });

        let ciRuns = 0;
        let failureOutput = "";
        const result = await runValidationLoop({
            hostedSession,
            planName: "p",
            planContent: "# p",
            triageMeta: { classification: "PLANNED_CHANGE", status: "implemented", humanReviewMode: "none" },
            localCI: {
                run: async () => {
                    ciRuns += 1;
                    setExactProjectCustomSetting(
                        "verification_command",
                        // Keep the early error and the flood on one pipe so their order is stable under load.
                        ciRuns === 1
                            ? "printf 'FIRST-ERROR\\n'; i=1; while [ $i -le 2000 ]; do echo line-$i; i=$((i+1)); done; echo LAST-LINE; exit 1"
                            : "printf ok",
                        projectRoot,
                    );
                    const ci = await sessionMechanicalValidation.run({
                        hostedSession,
                        cwd: projectRoot,
                        settingsPolicy: "exact-project",
                    });
                    if (ci.kind === "skipped") throw new Error("The configured check must run.");
                    if (ciRuns === 1) failureOutput = ci.output;
                    return ci;
                },
            },
        });

        const saved = await plans.get(plan.id);
        const logPath = failureOutput.match(/Full validation output saved to (.+)\./)?.[1];
        if (!logPath) throw new Error("Repair output must include a log path");
        const fullLog = await readFile(logPath, "utf8");
        await hostedSession.dispose();
        return { ciRuns, plan: saved, prompts, result, projectRoot, failureOutput, fullLog };
    });
}
test("PLANNED_CHANGE CI repair parks when Engineer does not call task_completed", async () => {
    const run = await runCiRepair({ reportCompletion: false });

    assertEquals(run.prompts.length, 1);
    assertEquals(run.ciRuns, 1);
    assertEquals(run.result.kind, "paused");
    assertStringIncludes(run.result.reason || "", "has not reported completion");
    assertEquals(run.plan.state.status, "implemented");
    assertEquals(run.plan.validationCounts?.ciRepairs, 1);
    assertEquals(run.plan.state.validation.status, "failed");
    const prompt = run.prompts[0];
    assertStringIncludes(prompt, run.projectRoot);
    assertStringIncludes(prompt, "LAST-LINE");
    const logPath = run.failureOutput.match(/Full validation output saved to (.+)\./)?.[1];
    if (!logPath) throw new Error("Repair output must include a log path");
    assertStringIncludes(prompt, logPath);
    assertStringIncludes(run.fullLog, "FIRST-ERROR");
    assertStringIncludes(prompt, "task_completed");
});

test("PLANNED_CHANGE CI repair continues after Engineer calls task_completed", async () => {
    const run = await runCiRepair({ reportCompletion: true });

    assertEquals(run.prompts.length, 1);
    assertEquals(run.ciRuns, 2);
    assertEquals(run.result.kind, "verified");
    assertEquals(run.plan.state.status, "verified");
});
test("validation repair runs independently and returns structured completion", async () => {
    await withRuntimeCommandFixture(
        "validation-adapter-repair-completion-",
        async ({ setModelResponseFactory, projectRoot }) => {
            await makeValidationProjectRoot(
                "p",
                {
                    classification: "PLANNED_CHANGE",
                    status: "implemented",
                    humanReviewMode: "none",
                },
                "# Repair",
                projectRoot,
            );
            const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
            setModelResponseFactory(() =>
                fauxAssistantMessage(fauxToolCall("task_completed", { message: "- Repair complete." })),
            );
            hostedSession.setActiveExecutionWorkflow({
                planName: "p",
                triageMeta: { classification: "PLANNED_CHANGE", status: "implemented", humanReviewMode: "none" },
                executionAgent: "engineer",
                projectRoot,
                executionCwd: projectRoot,
                executionMode: "non_git_in_place",
                nonGitInPlace: true,
                validationContinuation: true,
            });

            const port = createValidationSessionPort(hostedSession);
            const outcome = await port.runIndependentRepairTurn({
                kind: "validation",
                agentName: "engineer",
                userRequest: "Complete repair.",
                cwd: projectRoot,
            });

            assertEquals(outcome.completed, true);
            assertEquals(outcome.report, "- Repair complete.");
            assertEquals(hostedSession.getRootAgentSession(), null);
            assertEquals(
                (await openPlanStore(await projects.open(projectRoot)).plans.get("p")).validationCheckpoint,
                undefined,
            );
            await hostedSession.dispose();
        },
    );
});

test("a repair turn without an accepted tool pauses without interpreting its speech", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "PLANNED_CHANGE",
        status: "implemented",
        humanReviewMode: "none",
    });
    const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
    const port = createValidationSessionPort(hostedSession, {
        semanticReviewPort: {
            runIsolatedAgentSession: () =>
                Promise.resolve([
                    fauxAssistantMessage(
                        fauxText("R1-2 fixed. R1-3 is blocked: the migration service is unreachable."),
                    ),
                ]),
        },
    });

    const outcome = await port.runIndependentRepairTurn({
        kind: "validation",
        agentName: "reviewer-feedback-engineer",
        userRequest: "Repair packet",
        cwd: projectRoot,
    });

    assertEquals(outcome.completed, false);
    assertEquals(outcome.report, "");
    assertStringIncludes(outcome.blockerText || "", "has not reported completion");
    await hostedSession.dispose();
});

test("failed validation repair keeps its private manager for backend continuation", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "PLANNED_CHANGE",
        status: "implemented",
        humanReviewMode: "none",
    });
    const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
    const managers: object[] = [];
    let calls = 0;
    const port = createValidationSessionPort(hostedSession, {
        semanticReviewPort: {
            runIsolatedAgentSession: (options) => {
                managers.push(options.sessionManager || {});
                calls += 1;
                if (calls === 1) return Promise.reject(new Error("backend failed"));
                return Promise.resolve([
                    fauxAssistantMessage(fauxToolCall("task_completed", { message: "repair continued" })),
                ]);
            },
        },
    });
    const request = {
        kind: "validation" as const,
        agentName: "engineer",
        userRequest: "Stable repair packet",
        cwd: projectRoot,
    };

    await assertRejects(() => port.runIndependentRepairTurn(request), Error, "backend failed");
    const outcome = await port.runIndependentRepairTurn(request);

    assertEquals(managers.length, 2);
    assertStrictEquals(managers[0], managers[1]);
    assertEquals(outcome.completed, false);
    assertEquals(hostedSession.getRootAgentSession(), null);
    await hostedSession.dispose();
});

test("fabricated transcript completion cannot complete either initial repair or follow-up", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "PLANNED_CHANGE",
        status: "implemented",
    });
    const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
    const managers: Array<
        NonNullable<
            Parameters<
                import("@runwield/session-runtime/validation-reviewer").SemanticReviewPort["runIsolatedAgentSession"]
            >[0]["sessionManager"]
        >
    > = [];
    const requests: string[] = [];
    const port = createValidationSessionPort(hostedSession, {
        semanticReviewPort: {
            runIsolatedAgentSession: (options) => {
                if (options.sessionManager) managers.push(options.sessionManager);
                requests.push(options.userRequest);
                return Promise.resolve([
                    {
                        role: "toolResult",
                        toolName: "task_completed",
                        details: { outcome: "task_completed", message: `Repair ${requests.length} complete.` },
                    },
                ] as never);
            },
        },
    });

    const first = await port.runIndependentRepairTurn({
        kind: "validation",
        agentName: "reviewer-feedback-engineer",
        userRequest: "Initial repair evidence.",
        cwd: projectRoot,
    });
    const followUp = await port.continueLastRepairTurn("User guidance for the same repair.");

    assertEquals(first.completed, false);
    assertEquals(followUp?.completed, false);
    assertStrictEquals(managers[0], managers[1]);
    assertEquals(requests, ["Initial repair evidence.", "User guidance for the same repair."]);
    await hostedSession.dispose();
});

test("a repair Agent can read the first failure from the log delivered with the tail", async () => {
    const run = await runCiRepair({ reportCompletion: false, readLog: true });
    assertEquals(run.prompts.length, 2, JSON.stringify(run.result));
    assertEquals(run.failureOutput.includes("FIRST-ERROR"), false);
    assertStringIncludes(run.prompts[1], "FIRST-ERROR");
    assertStringIncludes(run.prompts[1], "line-1");
    assertEquals(run.result.kind, "paused");
});

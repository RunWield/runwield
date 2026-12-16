import { assertEquals, assertRejects } from "../../assertions.ts";
import { getCwd } from "@runwield/resources/home";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { join } from "node:path";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import { ensureRootAgentSession, runRootTurn } from "@runwield/session-runtime/host/native-session";
import { RunawayLoopGuardStoppedError } from "@runwield/session-runtime/host/native-request-guards";
import { createValidationSessionPort } from "@runwield/session-runtime/host/validation";
import {
    failRequestDispatch,
    prepareRequestDispatch,
    readRequestAttemptEntries,
} from "@runwield/session-runtime/request-attempts";

function appendUserMessage(manager: SessionManager, text: string): void {
    manager.appendMessage({
        role: "user",
        timestamp: Date.now(),
        content: [{ type: "text", text }],
    });
}

test("validation repair retries opt into continuation only through the reused repair manager", async () => {
    const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd: getCwd() });
    const observed: Array<{ resume: boolean; requestId: string }> = [];
    const port = createValidationSessionPort(hostedSession, {
        semanticReviewPort: {
            runIsolatedAgentSession: (options) => {
                const manager = options.sessionManager as SessionManager;
                const prepared = prepareRequestDispatch(manager, {
                    userRequest: options.userRequest,
                    dispatchKind: "validation_repair",
                    backend: "pi",
                    resumePreviousRequest: options.resumePreviousRequest,
                });
                observed.push({ resume: options.resumePreviousRequest === true, requestId: prepared.requestId });
                if (!options.resumePreviousRequest) appendUserMessage(manager, prepared.userRequest);
                failRequestDispatch(manager, prepared, true);
                return Promise.resolve([]);
            },
        },
    });
    try {
        const input = {
            kind: "validation" as const,
            agentName: "engineer",
            cwd: getCwd(),
            userRequest: "Repair the failed validation check.",
        };
        await port.runIndependentRepairTurn(input);
        await port.runIndependentRepairTurn(input);
        assertEquals(
            observed.map((entry) => entry.resume),
            [false, true],
        );
        assertEquals(observed[1].requestId, observed[0].requestId);
    } finally {
        await hostedSession.dispose();
    }
});

test("runRootTurn blocks resumed count-100 and saved-stop requests after disk reopen", async () => {
    await withRuntimeCommandFixture(
        "request-dispatch-root-recovery-",
        async ({ projectRoot, homeDir, setModelResponseFactory }) => {
            let modelCalls = 0;
            setModelResponseFactory(() => {
                modelCalls += 1;
                return fauxAssistantMessage(fauxText("Unexpected provider response"));
            });
            const sessionDir = join(homeDir, "sessions");
            const createInterruptedTranscript = (
                id: string,
                withStop: boolean,
                savedTurnCount = 100,
                includeTaskId = true,
            ) => {
                const manager = SessionManager.create(projectRoot, sessionDir, { id });
                const started = prepareRequestDispatch(manager, {
                    userRequest: "Finish the saved Plan execution.",
                    dispatchKind: "plan_execution",
                    ...(includeTaskId ? { taskId: "saved-plan" } : {}),
                    backend: "pi",
                });
                appendUserMessage(manager, started.userRequest);
                if (withStop) {
                    manager.appendCustomEntry("runwield.loop_guard_stop", {
                        version: 1,
                        requestId: started.requestId,
                        reason: "repeated_tool_result",
                    });
                } else {
                    for (let turnCount = 1; turnCount <= savedTurnCount; turnCount += 1) {
                        manager.appendCustomEntry("runwield.loop_guard_turn", {
                            version: 1,
                            requestId: started.requestId,
                            turnCount,
                        });
                    }
                }
                const transcriptPath = manager.getSessionFile();
                if (!transcriptPath) throw new Error("Missing interrupted root transcript");
                return { transcriptPath, requestId: started.requestId };
            };

            const resumeRoot = async (id: string, transcriptPath: string) => {
                const manager = SessionManager.open(transcriptPath, sessionDir, projectRoot);
                const hostedSession = new HostedSession({ id, cwd: projectRoot, sessionManager: manager });
                const root = await ensureRootAgentSession({ hostedSession, agentName: "guide" });
                return { manager, hostedSession, root };
            };

            const countLimit = createInterruptedTranscript("count-100-recovery", false);
            const firstResume = await resumeRoot("count-100-recovery-resumed", countLimit.transcriptPath);
            try {
                await assertRejects(
                    () =>
                        runRootTurn({
                            hostedSession: firstResume.hostedSession,
                            agentName: "guide",
                            userRequest: "Continue the saved execution after restart.",
                            dispatchKind: "plan_execution",
                            taskId: "saved-plan",
                            resumePreviousRequest: true,
                        }),
                    RunawayLoopGuardStoppedError,
                    "model_turn_limit",
                );
                assertEquals(modelCalls, 0);
                const settled = readRequestAttemptEntries(firstResume.manager);
                assertEquals(settled.at(-1)?.requestId, countLimit.requestId);
                assertEquals(settled.at(-1)?.phase, "failed");
                assertEquals(settled.at(-1)?.requestRecorded, true);
            } finally {
                await firstResume.hostedSession.dispose();
            }

            const secondResume = await resumeRoot("count-100-recovery-twice", countLimit.transcriptPath);
            try {
                await assertRejects(
                    () =>
                        runRootTurn({
                            hostedSession: secondResume.hostedSession,
                            agentName: "guide",
                            userRequest: "Continue the saved execution after restart.",
                            dispatchKind: "plan_execution",
                            taskId: "saved-plan",
                            resumePreviousRequest: true,
                        }),
                    RunawayLoopGuardStoppedError,
                    "model_turn_limit",
                );
                assertEquals(modelCalls, 0);
                const attempts = readRequestAttemptEntries(secondResume.manager);
                assertEquals(attempts.at(-1)?.requestId, countLimit.requestId);
                assertEquals(attempts.at(-1)?.phase, "failed");
                assertEquals(attempts.at(-1)?.requestRecorded, true);
                assertEquals(attempts.filter((attempt) => attempt.phase === "completed").length, 0);
            } finally {
                await secondResume.hostedSession.dispose();
            }

            const belowLimit = createInterruptedTranscript("below-limit-recovery", false, 4);
            const belowLimitResume = await resumeRoot("below-limit-recovery-resumed", belowLimit.transcriptPath);
            try {
                await runRootTurn({
                    hostedSession: belowLimitResume.hostedSession,
                    agentName: "guide",
                    userRequest: "Continue the saved execution after restart.",
                    dispatchKind: "plan_execution",
                    taskId: "saved-plan",
                    resumePreviousRequest: true,
                });
                assertEquals(modelCalls, 1);
                const attempts = readRequestAttemptEntries(belowLimitResume.manager);
                assertEquals(attempts.at(-1)?.requestId, belowLimit.requestId);
                assertEquals(attempts.at(-1)?.phase, "completed");
                const turnCounts = belowLimitResume.manager
                    .getBranch()
                    .filter((entry) => entry.type === "custom" && entry.customType === "runwield.loop_guard_turn")
                    .map((entry) => (entry as { data?: { requestId?: string; turnCount?: number } }).data)
                    .filter((entry) => entry?.requestId === belowLimit.requestId)
                    .map((entry) => entry?.turnCount);
                assertEquals(turnCounts, [1, 2, 3, 4, 5]);
            } finally {
                await belowLimitResume.hostedSession.dispose();
            }

            const stopped = createInterruptedTranscript("saved-stop-recovery", true);
            const modelCallsBeforeStoppedReplay = modelCalls;
            const stoppedResume = await resumeRoot("saved-stop-recovery-resumed", stopped.transcriptPath);
            try {
                await assertRejects(
                    () =>
                        runRootTurn({
                            hostedSession: stoppedResume.hostedSession,
                            agentName: "guide",
                            userRequest: "Continue the saved execution after restart.",
                            dispatchKind: "plan_execution",
                            taskId: "saved-plan",
                            resumePreviousRequest: true,
                        }),
                    RunawayLoopGuardStoppedError,
                    "repeated_tool_result",
                );
                assertEquals(modelCalls, modelCallsBeforeStoppedReplay);
                const attempts = readRequestAttemptEntries(stoppedResume.manager);
                assertEquals(attempts.at(-1)?.requestId, stopped.requestId);
                assertEquals(attempts.at(-1)?.phase, "failed");
                assertEquals(attempts.filter((attempt) => attempt.phase === "completed").length, 0);
            } finally {
                await stoppedResume.hostedSession.dispose();
            }

            // The failed settlement of the first reopen must not clear the saved stop.
            const stoppedTwice = await resumeRoot("saved-stop-recovery-twice", stopped.transcriptPath);
            try {
                await assertRejects(
                    () =>
                        runRootTurn({
                            hostedSession: stoppedTwice.hostedSession,
                            agentName: "guide",
                            userRequest: "Continue the saved execution after restart.",
                            dispatchKind: "plan_execution",
                            taskId: "saved-plan",
                            resumePreviousRequest: true,
                        }),
                    RunawayLoopGuardStoppedError,
                    "repeated_tool_result",
                );
                assertEquals(modelCalls, modelCallsBeforeStoppedReplay);
                const attempts = readRequestAttemptEntries(stoppedTwice.manager);
                assertEquals(attempts.at(-1)?.requestId, stopped.requestId);
                assertEquals(attempts.at(-1)?.phase, "failed");
                assertEquals(
                    attempts.filter((attempt) => attempt.requestId === stopped.requestId).at(-1)?.phase,
                    "failed",
                );
                assertEquals(
                    attempts.filter(
                        (attempt) => attempt.requestId === stopped.requestId && attempt.phase === "completed",
                    ).length,
                    0,
                );
            } finally {
                await stoppedTwice.hostedSession.dispose();
            }

            const legacyStopped = createInterruptedTranscript("legacy-stop-recovery", true, 100, false);
            const legacyResume = await resumeRoot("legacy-stop-recovery-resumed", legacyStopped.transcriptPath);
            try {
                await assertRejects(
                    () =>
                        runRootTurn({
                            hostedSession: legacyResume.hostedSession,
                            agentName: "guide",
                            userRequest: "Finish the saved Plan execution.",
                            dispatchKind: "plan_execution",
                            taskId: "saved-plan",
                            resumePreviousRequest: true,
                        }),
                    RunawayLoopGuardStoppedError,
                    "repeated_tool_result",
                );
                assertEquals(modelCalls, 1);
                const resumedAttempt = readRequestAttemptEntries(legacyResume.manager).at(-1);
                assertEquals(resumedAttempt?.requestId, legacyStopped.requestId);
                assertEquals(resumedAttempt?.taskId, "saved-plan");
                assertEquals(resumedAttempt?.phase, "failed");
            } finally {
                await legacyResume.hostedSession.dispose();
            }
        },
    );
});

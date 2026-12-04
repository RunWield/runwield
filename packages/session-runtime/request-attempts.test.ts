import { test } from "node:test";
import { deepStrictEqual as assertEquals, notDeepStrictEqual as assertNotEquals } from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    BACKEND_CONTINUATION_REQUEST,
    completeRequestDispatch,
    failRequestDispatch,
    hasRecordedRequestDispatch,
    INTERRUPTED_CONTINUATION_REQUEST,
    prepareRequestDispatch,
    readRequestAttemptEntries,
    recordRequestAttemptSnapshot,
} from "@runwield/session-runtime/request-attempts";

function appendUserMessage(manager: SessionManager, text: string): void {
    manager.appendMessage({
        role: "user",
        timestamp: Date.now(),
        content: [{ type: "text", text }],
    });
}

function transcriptText(manager: SessionManager): string {
    return manager
        .getBranch()
        .filter((entry) => entry.type === "message")
        .flatMap(
            (entry) =>
                (entry as { message?: { content?: Array<{ type: string; text?: string }> } }).message?.content || [],
        )
        .filter((block) => block.type === "text")
        .map((block) => block.text || "")
        .join("\n");
}

test("an interrupted dispatch needs a recorded prompt from its own attempt", () => {
    const manager = SessionManager.inMemory(tmpdir());
    appendUserMessage(manager, "Earlier Plan review");
    const beforeHandoff = manager.getLeafId();
    const handoff = {
        userRequest: "Decompose the approved Epic",
        dispatchKind: "interactive",
        backend: "pi",
        taskId: "review-operation",
    } as const;
    const failed = prepareRequestDispatch(manager, handoff);
    assertEquals(hasRecordedRequestDispatch(manager, handoff.taskId), false);
    failRequestDispatch(manager, failed, false);
    appendUserMessage(manager, "An unrelated later reply");
    assertEquals(hasRecordedRequestDispatch(manager, handoff.taskId), false);

    prepareRequestDispatch(manager, handoff);
    appendUserMessage(manager, handoff.userRequest);
    manager.branch(beforeHandoff!);
    assertEquals(hasRecordedRequestDispatch(manager, handoff.taskId), true);
    assertEquals(hasRecordedRequestDispatch(manager, "other-review-operation"), false);
});

test("Plan backend retry keeps one Plan body and uses a stable request ID", () => {
    const manager = SessionManager.inMemory(tmpdir());
    const planBody = "# Plan body\n\nImplement the approved change.";
    const first = prepareRequestDispatch(manager, {
        userRequest: planBody,
        dispatchKind: "plan_execution",
        backend: "claude-cli",
    });
    appendUserMessage(manager, first.userRequest);
    failRequestDispatch(manager, first, true);

    const retry = prepareRequestDispatch(manager, {
        userRequest: planBody,
        dispatchKind: "plan_execution",
        backend: "pi",
        resumePreviousRequest: true,
    });
    appendUserMessage(manager, retry.userRequest);
    completeRequestDispatch(manager, retry);

    assertEquals(retry.requestId, first.requestId);
    assertNotEquals(retry.attemptId, first.attemptId);
    assertEquals(retry.userRequest, BACKEND_CONTINUATION_REQUEST);
    assertEquals(transcriptText(manager).split(planBody).length - 1, 1);
    assertEquals(transcriptText(manager).split(BACKEND_CONTINUATION_REQUEST).length - 1, 1);
    const attempts = readRequestAttemptEntries(manager);
    assertEquals(
        attempts.map((entry) => entry.phase),
        ["started", "failed", "started", "completed"],
    );
    assertEquals(attempts[1].backend, "claude-cli");
    assertEquals(attempts[2].backend, "pi");
});

test("failure before transcript recording safely resends the original request", () => {
    const manager = SessionManager.inMemory(tmpdir());
    const first = prepareRequestDispatch(manager, {
        userRequest: "original",
        dispatchKind: "quick_fix",
        backend: "claude-cli",
    });
    failRequestDispatch(manager, first, false);

    const retry = prepareRequestDispatch(manager, {
        userRequest: "original",
        dispatchKind: "quick_fix",
        backend: "pi",
        resumePreviousRequest: true,
    });

    assertEquals(retry.requestId, first.requestId);
    assertEquals(retry.userRequest, "original");
    assertEquals(retry.promptMode, "original");
});

test("explicitly resumed started request keeps identity after disk reopen and recovers stale recorded state", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "runwield-request-dispatch-recovery-"));
    const projectRoot = join(fixtureRoot, "project");
    const sessionDir = join(fixtureRoot, "sessions");
    await mkdir(projectRoot, { recursive: true });
    try {
        const manager = SessionManager.create(projectRoot, sessionDir, { id: "request-recovery" });
        const first = prepareRequestDispatch(manager, {
            userRequest: "Continue the interrupted task.",
            dispatchKind: "interactive",
            backend: "pi",
        });
        appendUserMessage(manager, first.userRequest);
        const transcriptPath = manager.getSessionFile();
        if (!transcriptPath) throw new Error("Missing request recovery transcript");

        const reopened = SessionManager.open(transcriptPath, sessionDir, projectRoot);
        const resumed = prepareRequestDispatch(reopened, {
            userRequest: "Continue the interrupted task.",
            dispatchKind: "interactive",
            backend: "pi",
            resumePreviousRequest: true,
        });

        assertEquals(resumed.requestId, first.requestId);
        assertNotEquals(resumed.attemptId, first.attemptId);
        assertEquals(resumed.promptMode, "continuation");
        assertEquals(resumed.userRequest, INTERRUPTED_CONTINUATION_REQUEST);
    } finally {
        await rm(fixtureRoot, { recursive: true, force: true });
    }
});

test("failed and completed requests stay fresh without explicit continuation intent", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "runwield-request-dispatch-fresh-"));
    const projectRoot = join(fixtureRoot, "project");
    const sessionDir = join(fixtureRoot, "sessions");
    await mkdir(projectRoot, { recursive: true });
    try {
        const manager = SessionManager.create(projectRoot, sessionDir, { id: "request-fresh" });
        const first = prepareRequestDispatch(manager, {
            userRequest: "Repeat this exact text.",
            dispatchKind: "interactive",
            backend: "pi",
        });
        appendUserMessage(manager, first.userRequest);
        failRequestDispatch(manager, first, true);
        const transcriptPath = manager.getSessionFile();
        if (!transcriptPath) throw new Error("Missing request recovery transcript");

        const reopened = SessionManager.open(transcriptPath, sessionDir, projectRoot);
        const intentionalRepeat = prepareRequestDispatch(reopened, {
            userRequest: "Repeat this exact text.",
            dispatchKind: "interactive",
            backend: "pi",
        });
        assertNotEquals(intentionalRepeat.requestId, first.requestId);

        completeRequestDispatch(reopened, intentionalRepeat);
        const afterCompletion = prepareRequestDispatch(reopened, {
            userRequest: "Repeat this exact text.",
            dispatchKind: "interactive",
            backend: "pi",
            resumePreviousRequest: true,
        });
        assertNotEquals(afterCompletion.requestId, intentionalRepeat.requestId);
    } finally {
        await rm(fixtureRoot, { recursive: true, force: true });
    }
});

test("resuming a Plan is scoped to the same Plan identity", () => {
    const manager = SessionManager.inMemory(tmpdir());
    const first = prepareRequestDispatch(manager, {
        userRequest: "Execute the saved plan.",
        dispatchKind: "plan_execution",
        taskId: "plan-a",
        backend: "pi",
    });
    appendUserMessage(manager, first.userRequest);
    failRequestDispatch(manager, first, true);

    const otherPlan = prepareRequestDispatch(manager, {
        userRequest: "Execute the saved plan.",
        dispatchKind: "plan_execution",
        taskId: "plan-b",
        backend: "pi",
        resumePreviousRequest: true,
    });
    assertNotEquals(otherPlan.requestId, first.requestId);

    const samePlanManager = SessionManager.inMemory(tmpdir());
    const samePlanFirst = prepareRequestDispatch(samePlanManager, {
        userRequest: "Execute the saved plan.",
        dispatchKind: "plan_execution",
        taskId: "plan-a",
        backend: "pi",
    });
    appendUserMessage(samePlanManager, samePlanFirst.userRequest);
    failRequestDispatch(samePlanManager, samePlanFirst, true);
    const samePlan = prepareRequestDispatch(samePlanManager, {
        userRequest: "Regenerated plan prompt with fresh router context.",
        dispatchKind: "plan_execution",
        taskId: "plan-a",
        backend: "pi",
        resumePreviousRequest: true,
    });
    assertEquals(samePlan.requestId, samePlanFirst.requestId);
});

test("resuming without a task identity requires the original request hash", () => {
    const manager = SessionManager.inMemory(tmpdir());
    const first = prepareRequestDispatch(manager, {
        userRequest: "Repair this exact request.",
        dispatchKind: "interactive",
        backend: "pi",
    });
    appendUserMessage(manager, first.userRequest);
    failRequestDispatch(manager, first, true);

    const changedRequest = prepareRequestDispatch(manager, {
        userRequest: "Actually, do this different request.",
        dispatchKind: "interactive",
        backend: "pi",
        resumePreviousRequest: true,
    });
    assertNotEquals(changedRequest.requestId, first.requestId);
});

test("a controller-owned request keeps its identity across changed prompts without becoming a continuation", () => {
    const manager = SessionManager.inMemory(tmpdir());
    const controllerRequestId = "request:controller-review";
    const first = prepareRequestDispatch(manager, {
        userRequest: "Review round one.",
        dispatchKind: "interactive",
        backend: "pi",
        controllerRequestId,
    });
    appendUserMessage(manager, first.userRequest);

    // A normal return settles the attempt as completed. The review may still be unfinished.
    completeRequestDispatch(manager, first);
    const nudged = prepareRequestDispatch(manager, {
        userRequest: "You have not called review_complete yet. Finish this review now.",
        dispatchKind: "interactive",
        backend: "pi",
        controllerRequestId,
    });
    assertEquals(nudged.requestId, controllerRequestId);
    assertNotEquals(nudged.attemptId, first.attemptId);
    assertEquals(nudged.promptMode, "original");
    assertEquals(nudged.userRequest, "You have not called review_complete yet. Finish this review now.");
    appendUserMessage(manager, nudged.userRequest);
    failRequestDispatch(manager, nudged, true);

    const retried = prepareRequestDispatch(manager, {
        userRequest: "The provider failed. Continue the same review.",
        dispatchKind: "interactive",
        backend: "pi",
        controllerRequestId,
    });
    assertEquals(retried.requestId, controllerRequestId);
    assertNotEquals(retried.attemptId, nudged.attemptId);
    assertEquals(retried.promptMode, "original");
    assertEquals(retried.userRequest, "The provider failed. Continue the same review.");

    const separateReview = prepareRequestDispatch(manager, {
        userRequest: "Review round one.",
        dispatchKind: "interactive",
        backend: "pi",
        controllerRequestId: "request:second-review",
    });
    assertNotEquals(separateReview.requestId, controllerRequestId);
    assertEquals(
        readRequestAttemptEntries(manager)
            .filter((attempt) => attempt.requestId === controllerRequestId)
            .map((attempt) => attempt.phase),
        ["started", "completed", "started", "failed", "started"],
    );
});

test("explicitly resumed started request resends original when no user message was recorded", () => {
    const manager = SessionManager.inMemory(tmpdir());
    const first = prepareRequestDispatch(manager, {
        userRequest: "Not yet recorded",
        dispatchKind: "interactive",
        backend: "pi",
    });

    const resumed = prepareRequestDispatch(manager, {
        userRequest: "Not yet recorded",
        dispatchKind: "interactive",
        backend: "pi",
        resumePreviousRequest: true,
    });

    assertEquals(resumed.requestId, first.requestId);
    assertEquals(resumed.promptMode, "original");
    assertEquals(resumed.userRequest, "Not yet recorded");
});

test("request attempt snapshots preserve the persisted IDs, UTF-16 hash and fields", () => {
    const source = SessionManager.inMemory(tmpdir());
    const target = SessionManager.inMemory(tmpdir());
    const { requestId, attemptId } = prepareRequestDispatch(source, {
        userRequest: "Review résumé 🧭",
        dispatchKind: "plan_execution",
        backend: "pi",
        taskId: "saved-plan",
    });
    const attempt = readRequestAttemptEntries(source).at(-1);
    if (!attempt) throw new Error("Missing started attempt");

    recordRequestAttemptSnapshot(target, attempt);

    assertEquals(
        target
            .getBranch()
            .filter((entry) => entry.type === "custom")
            .map(({ customType, data }) => ({ customType, data })),
        [
            {
                customType: "runwield.request_attempt",
                data: {
                    version: 1,
                    requestId,
                    attemptId,
                    requestHash: "05b3f7c7f604127ff5c3828a938d1ec5",
                    dispatchKind: "plan_execution",
                    backend: "pi",
                    phase: "started",
                    promptMode: "original",
                    requestRecorded: false,
                    taskId: "saved-plan",
                },
            },
        ],
    );
});

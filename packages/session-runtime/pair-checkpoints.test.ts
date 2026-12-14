import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { HostedSession } from "@runwield/session-runtime/host";
import {
    blocksPairWorkflowRecovery,
    clearPairCheckpoint,
    hasFinalPairAssent,
    readCurrentPairCheckpoint,
    recordPairCheckpointReport,
    recordPairCheckpointSnapshot,
    resolvePairCheckpoint,
    restorePairExecutionState,
} from "@runwield/session-runtime/pair-checkpoints";
import { prepareRequestDispatch } from "@runwield/session-runtime/request-attempts";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";

const workflow: ActiveExecutionWorkflow = {
    planName: "visual-plan",
    triageMeta: { planId: "visual-plan-stable-id", classification: "PLANNED_CHANGE" },
    executionAgent: "frontend-engineer",
    executionStarted: true,
    executionAttemptStartedAtMs: 1234,
    executionCwd: tmpdir(),
    collaborationStyle: "pair",
    pairCheckpointCount: 0,
};

function createPairSession(active = workflow) {
    const manager = SessionManager.inMemory(tmpdir());
    const session = new HostedSession({ id: crypto.randomUUID(), cwd: tmpdir(), sessionManager: manager });
    session.setActiveExecutionWorkflow(active);
    return { session, manager };
}

test("Pair journal without Plan IDs can use a durable attempt but not a name and timestamp", (context) => {
    for (const durable of [true, false]) {
        const active: ActiveExecutionWorkflow = {
            ...workflow,
            triageMeta: { classification: "PLANNED_CHANGE" },
            ...(durable ? { executionMode: "non_git_in_place", inPlaceAttemptId: "retained-pair-attempt" } : {}),
        };
        const { session, manager } = createPairSession(active);
        context.after(() => session.dispose());
        prepareRequestDispatch(manager, {
            userRequest: "Implement the Plan",
            backend: "pi",
            dispatchKind: "plan_execution",
        });
        const checkpoint = recordPairCheckpointReport({
            hostedSession: session,
            toolCallId: "legacy-report",
            report: { summary: "Review settings", final: true },
        });
        session.beginTurn("later-original-turn");
        prepareRequestDispatch(manager, { userRequest: "Continue", backend: "pi", dispatchKind: "interactive" });
        const result = resolvePairCheckpoint({
            hostedSession: session,
            checkpointId: checkpoint.report.checkpointId,
            decision: "continue",
            workflow: session.getActiveExecutionWorkflow()!,
        });
        if (durable) assert.equal(result.ok, true);
        else assert.deepEqual(result, { ok: false, reason: "workflow_mismatch" });
        assert.equal(hasFinalPairAssent(session, active), durable);
    }
});

test("Pair restoration preserves a different active attempt", (context) => {
    const { session, manager } = createPairSession();
    context.after(() => session.dispose());
    prepareRequestDispatch(manager, {
        userRequest: "Implement the Plan",
        backend: "pi",
        dispatchKind: "plan_execution",
    });
    recordPairCheckpointReport({
        hostedSession: session,
        toolCallId: "checkpoint-1",
        report: { summary: "Settings form", final: false },
    });
    session.setActiveExecutionWorkflow({ ...workflow, executionAttemptStartedAtMs: 9999 });

    assert.equal(restorePairExecutionState(session), null);
    assert.equal(session.getActiveExecutionWorkflow()?.executionAttemptStartedAtMs, 9999);
});

test("Pair snapshots preserve report and resolution provenance across transcript segments", (context) => {
    const { session, manager } = createPairSession();
    const { session: replacement, manager: replacementManager } = createPairSession();
    context.after(() => session.dispose());
    context.after(() => replacement.dispose());
    const original = prepareRequestDispatch(manager, {
        userRequest: "Implement the Plan",
        backend: "pi",
        dispatchKind: "plan_execution",
    });
    const checkpoint = recordPairCheckpointReport({
        hostedSession: session,
        toolCallId: "tool-report",
        report: { summary: "Settings form completed", final: true, evidence: ["/settings"] },
        timestampMs: 10,
    });
    assert.deepEqual(checkpoint.report.source, {
        runtimeTurnId: `generated:${original.requestId}`,
        requestId: original.requestId,
        attemptId: original.attemptId,
        dispatchKind: "plan_execution",
        promptMode: "original",
    });
    session.beginTurn("turn:review");
    const approval = prepareRequestDispatch(manager, {
        userRequest: "Continue",
        backend: "pi",
        dispatchKind: "interactive",
    });
    const resolved = resolvePairCheckpoint({
        hostedSession: session,
        checkpointId: checkpoint.report.checkpointId,
        decision: "continue",
        workflow: checkpoint.report.workflow,
        timestampMs: 20,
    });
    assert.ok(resolved.ok);
    assert.deepEqual(resolved.checkpoint.resolution?.userTurn, {
        runtimeTurnId: "turn:review",
        requestId: approval.requestId,
        attemptId: approval.attemptId,
        dispatchKind: "interactive",
        promptMode: "original",
    });

    recordPairCheckpointSnapshot(replacement, resolved.checkpoint);
    assert.deepEqual(readCurrentPairCheckpoint(replacement), resolved.checkpoint);
    assert.equal(hasFinalPairAssent(replacement, workflow), true);
    assert.deepEqual(
        replacementManager
            .getBranch()
            .filter((entry) => entry.type === "custom")
            .slice(-2)
            .map(({ customType, data }) => [customType, data]),
        [
            ["runwield.pair_checkpoint", resolved.checkpoint.report],
            ["runwield.pair_checkpoint", resolved.checkpoint.resolution],
        ],
    );

    clearPairCheckpoint(replacement, "workflow_cleared", 30);
    const last = replacementManager.getBranch().at(-1);
    assert.ok(last?.type === "custom");
    assert.deepEqual(last.data, {
        version: 1,
        state: "cleared",
        checkpointId: checkpoint.report.checkpointId,
        timestampMs: 30,
        reason: "workflow_cleared",
    });
    assert.equal(blocksPairWorkflowRecovery(last), true);
    assert.equal(readCurrentPairCheckpoint(replacement), null);
    assert.equal(hasFinalPairAssent(replacement, workflow), false);
});

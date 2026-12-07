import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, readFile as fsReadFile, rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertExists, assertRejects } from "../../../src/testing/assertions.ts";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { createTaskCompletedTool } from "@runwield/session-runtime/host/native-tools/task-completed";
import { makeToolProjectFixture } from "../../../src/testing/workflow-metrics-fixture.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import { workflowEvents, WORKFLOW_TOOL_EVENT_CUSTOM_TYPE } from "@runwield/workflow/events";
import {
    acknowledgeTaskCompletion,
    claimPendingTaskCompletion,
    listPendingTaskCompletions,
    openTaskCompletionTurn,
    recordAcceptedTaskCompletion,
    TASK_COMPLETION_CUSTOM_TYPE,
} from "@runwield/workflow/completion-outbox";

const EXTENSION_CONTEXT = {} as ExtensionToolContext;
const TASK_COMPLETION_PROJECT_ROOT = makeToolProjectFixture("runwield-task-completion-session-");
type HostedSessionManager = NonNullable<ConstructorParameters<typeof HostedSession>[0]["sessionManager"]>;

function hostedSessionManager(sessionManager: SessionManager): HostedSessionManager {
    return sessionManager as HostedSessionManager;
}

function executionWorkflow(planName: string): import("@runwield/workflow/state").ActiveExecutionWorkflow {
    return {
        planName,
        triageMeta: { classification: "PLANNED_CHANGE" },
        executionAgent: "engineer" as const,
        executionStarted: true,
        executionMode: "non_git_in_place" as const,
        nonGitInPlace: true,
        executionAttemptStartedAtMs: 1234,
    };
}

test("accepted task completion is recovered from a reopened session JSONL", async () => {
    const fixtureRoot = await fsMkdtemp(join(tmpdir(), "runwield-task-completion-jsonl-"));
    const projectRoot = join(fixtureRoot, "project");
    const sessionDir = join(fixtureRoot, "sessions");
    await fsMkdir(projectRoot, { recursive: true });
    try {
        const sessionManager = SessionManager.create(projectRoot, sessionDir, { id: "durable-jsonl" });
        sessionManager.appendMessage({
            role: "user",
            timestamp: Date.now(),
            content: [{ type: "text", text: "Start the durable completion fixture." }],
        });
        sessionManager.appendMessage(fauxAssistantMessage(fauxText("Ready for the task.")));
        const original = new HostedSession({
            id: "durable-jsonl-original",
            cwd: projectRoot,
            sessionManager: hostedSessionManager(sessionManager),
        });
        original.setActiveExecutionWorkflow(executionWorkflow("jsonl-plan"));
        original.beginTurn("original-turn");
        const tool = createTaskCompletedTool({
            hostedSession: original,
            agentName: "plan-engineer",
        });
        await tool.execute(
            "jsonl-completion",
            { message: "- Persisted to JSONL." },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );
        const sessionPath = sessionManager.getSessionFile();
        assertExists(sessionPath);
        assertEquals((await fsReadFile(sessionPath, "utf8")).includes(TASK_COMPLETION_CUSTOM_TYPE), true);

        const reopenedManager = SessionManager.open(sessionPath, sessionDir, projectRoot);
        const resumed = new HostedSession({
            id: "durable-jsonl-resumed",
            cwd: projectRoot,
            sessionManager: hostedSessionManager(reopenedManager),
        });
        const root = { dispose: () => {} };
        resumed.setRootAgentSession(root);
        resumed.setActiveExecutionWorkflow(executionWorkflow("jsonl-plan"));
        const retry = createTaskCompletedTool({ hostedSession: resumed, agentName: "plan-engineer" });
        await retry.execute(
            "jsonl-completion",
            { message: "- Persisted to JSONL." },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );
        await assertRejects(
            () =>
                retry.execute(
                    "jsonl-completion",
                    { message: "- Different evidence." },
                    undefined,
                    undefined,
                    EXTENSION_CONTEXT,
                ),
            Error,
            "already accepted with different evidence",
        );
        const completion = claimPendingTaskCompletion(resumed, root);

        assertExists(completion);
        assertEquals(completion.report, "- Persisted to JSONL.");
        assertEquals(claimPendingTaskCompletion(resumed, root), null);
        acknowledgeTaskCompletion(resumed, completion);
        assertEquals(listPendingTaskCompletions(resumed), []);
        const reopenedAfterAcknowledgment = SessionManager.open(sessionPath, sessionDir, projectRoot);
        const afterAcknowledgment = new HostedSession({
            id: "durable-jsonl-after-acknowledgment",
            cwd: projectRoot,
            sessionManager: hostedSessionManager(reopenedAfterAcknowledgment),
        });
        afterAcknowledgment.setActiveExecutionWorkflow(executionWorkflow("jsonl-plan"));
        const settledRetry = createTaskCompletedTool({
            hostedSession: afterAcknowledgment,
            agentName: "plan-engineer",
        });
        await settledRetry.execute(
            "jsonl-completion",
            { message: "- Persisted to JSONL." },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );
        assertEquals(listPendingTaskCompletions(afterAcknowledgment), []);
        assertEquals(claimPendingTaskCompletion(afterAcknowledgment, null), null);
        const entries = SessionManager.open(sessionPath, sessionDir, projectRoot).getBranch();
        assertEquals(
            entries.filter((entry) => entry.type === "custom" && entry.customType === WORKFLOW_TOOL_EVENT_CUSTOM_TYPE)
                .length,
            2,
        );
        assertEquals(
            entries.filter((entry) => entry.type === "custom" && entry.customType === TASK_COMPLETION_CUSTOM_TYPE)
                .length,
            2,
        );
    } finally {
        await fsRm(fixtureRoot, { recursive: true });
    }
});

test("a typed-only task completion survives a reopened session before its legacy mirror is written", async () => {
    const sessionDir = await fsMkdtemp(join(tmpdir(), "runwield-typed-completion-jsonl-"));
    try {
        const cwd = TASK_COMPLETION_PROJECT_ROOT;
        const manager = SessionManager.create(cwd, sessionDir);
        manager.appendMessage({ role: "user", timestamp: Date.now(), content: [{ type: "text", text: "Start." }] });
        manager.appendMessage(fauxAssistantMessage(fauxText("Ready.")));
        const original = new HostedSession({ cwd, sessionManager: hostedSessionManager(manager) });
        original.setActiveExecutionWorkflow(executionWorkflow("typed-only"));
        const accepted = workflowEvents(original).publish({
            toolCallId: "typed-only-call",
            kind: "task_completed",
            payload: { outcome: "task_completed", agentName: "plan-engineer", message: "- Saved before interruption." },
        });
        const path = manager.getSessionFile();
        assertExists(path);
        assertEquals((await fsReadFile(path, "utf8")).includes(TASK_COMPLETION_CUSTOM_TYPE), false);
        const reopened = new HostedSession({
            cwd,
            sessionManager: hostedSessionManager(SessionManager.open(path, sessionDir, cwd)),
        });
        const pending = listPendingTaskCompletions(reopened);
        assertEquals(
            pending.map((completion) => completion.completionId),
            [accepted.eventId],
        );
        const completion = claimPendingTaskCompletion(reopened, null);
        assertExists(completion);
        assertEquals(completion.completionId, accepted.eventId);
        acknowledgeTaskCompletion(reopened, completion);
        assertEquals(listPendingTaskCompletions(reopened), []);
        assertEquals(claimPendingTaskCompletion(reopened, null), null);
    } finally {
        await fsRm(sessionDir, { recursive: true });
    }
});

test("isolated task completion remains outside the root JSONL outbox", async () => {
    const sessionManager = SessionManager.inMemory(TASK_COMPLETION_PROJECT_ROOT);
    const hostedSession = new HostedSession({
        id: "isolated-completion",
        cwd: TASK_COMPLETION_PROJECT_ROOT,
        sessionManager: hostedSessionManager(sessionManager),
    });
    const root = { dispose: () => {} };
    const isolated = { dispose: () => {} };
    hostedSession.setRootAgentSession(root);
    hostedSession.setActiveExecutionWorkflow(executionWorkflow("isolated-plan"));
    const steeringTargetId = hostedSession.pushSteeringTargetSession(root);
    const tool = createTaskCompletedTool({
        hostedSession,
        agentName: "plan-engineer",
    });
    try {
        await workflowEvents(hostedSession).withSource(isolated, () =>
            tool.execute(
                "isolated-call",
                { message: "- Isolated work completed." },
                undefined,
                undefined,
                EXTENSION_CONTEXT,
            ),
        );
    } finally {
        hostedSession.popSteeringTargetSession(steeringTargetId);
    }

    assertEquals(listPendingTaskCompletions(hostedSession), []);
    assertEquals(claimPendingTaskCompletion(hostedSession, root), null);
    assertEquals(claimPendingTaskCompletion(hostedSession, isolated)?.report, "- Isolated work completed.");
    assertEquals(
        sessionManager
            .getBranch()
            .some((entry) => entry.type === "custom" && entry.customType === TASK_COMPLETION_CUSTOM_TYPE),
        false,
    );

    sessionManager.appendCustomEntry(TASK_COMPLETION_CUSTOM_TYPE, {
        version: 1,
        state: "accepted",
        completionId: "legacy-root-completion",
        agentName: "plan-engineer",
        report: "- Root work completed.",
        timestampMs: 1234,
        owner: "root",
        workflow: executionWorkflow("isolated-plan"),
    });
    assertEquals(claimPendingTaskCompletion(hostedSession, isolated), null);
    assertEquals(claimPendingTaskCompletion(hostedSession, root)?.completionId, "legacy-root-completion");
});

test("a fresh turn can claim a new legacy receipt without consuming a previous one", () => {
    const manager = SessionManager.inMemory(TASK_COMPLETION_PROJECT_ROOT);
    const session = new HostedSession({
        cwd: TASK_COMPLETION_PROJECT_ROOT,
        sessionManager: hostedSessionManager(manager),
    });
    const workflow = executionWorkflow("legacy-turn");
    session.setActiveExecutionWorkflow(workflow);
    const append = (completionId: string) =>
        manager.appendCustomEntry(TASK_COMPLETION_CUSTOM_TYPE, {
            version: 1,
            state: "accepted",
            completionId,
            agentName: "plan-engineer",
            report: "Completed legacy work.",
            timestampMs: 100,
            owner: "root",
            workflow,
        });
    append("previous-legacy-receipt");
    const turn = openTaskCompletionTurn(session, null);
    assertEquals(turn.claim(), null);
    append("fresh-legacy-receipt");
    const completion = turn.claim();
    assertExists(completion);
    assertEquals(completion.completionId, "fresh-legacy-receipt");
    acknowledgeTaskCompletion(session, completion);
    assertEquals(turn.claim(), null);
    assertEquals(
        listPendingTaskCompletions(session).map(({ completionId }) => completionId),
        ["previous-legacy-receipt"],
    );
});

test("durable completion does not cross into a different active workflow", async () => {
    const sessionManager = SessionManager.inMemory(TASK_COMPLETION_PROJECT_ROOT);
    const original = new HostedSession({
        id: "completion-scope-original",
        cwd: TASK_COMPLETION_PROJECT_ROOT,
        sessionManager: hostedSessionManager(sessionManager),
    });
    original.setActiveExecutionWorkflow(executionWorkflow("first-plan"));
    const tool = createTaskCompletedTool({
        hostedSession: original,
        agentName: "plan-engineer",
    });
    await tool.execute(
        "first-plan-completion",
        { message: "- First plan completed." },
        undefined,
        undefined,
        EXTENSION_CONTEXT,
    );

    const resumed = new HostedSession({
        id: "completion-scope-resumed",
        cwd: TASK_COMPLETION_PROJECT_ROOT,
        sessionManager: hostedSessionManager(sessionManager),
    });
    const root = { dispose: () => {} };
    resumed.setRootAgentSession(root);
    resumed.setActiveExecutionWorkflow(executionWorkflow("second-plan"));

    assertEquals(claimPendingTaskCompletion(resumed, root), null);
    assertEquals(listPendingTaskCompletions(resumed).length, 1);
});

test("acknowledging one completion consumes only that completion", async () => {
    const sessionManager = SessionManager.inMemory(TASK_COMPLETION_PROJECT_ROOT);
    const original = new HostedSession({
        id: "duplicate-completion-original",
        cwd: TASK_COMPLETION_PROJECT_ROOT,
        sessionManager: hostedSessionManager(sessionManager),
    });
    original.setActiveExecutionWorkflow(executionWorkflow("duplicate-plan"));
    const tool = createTaskCompletedTool({
        hostedSession: original,
        agentName: "plan-engineer",
    });
    await tool.execute("duplicate-first", { message: "- Same report." }, undefined, undefined, EXTENSION_CONTEXT);
    await tool.execute("duplicate-second", { message: "- Same report." }, undefined, undefined, EXTENSION_CONTEXT);
    assertEquals(listPendingTaskCompletions(original).length, 2);

    const resumed = new HostedSession({
        id: "duplicate-completion-resumed",
        cwd: TASK_COMPLETION_PROJECT_ROOT,
        sessionManager: hostedSessionManager(sessionManager),
    });
    const root = { dispose: () => {} };
    resumed.setRootAgentSession(root);
    resumed.setActiveExecutionWorkflow(executionWorkflow("duplicate-plan"));
    const completion = claimPendingTaskCompletion(resumed, root);
    assertExists(completion);
    assertEquals(completion.completionId, "task_completed:duplicate-second");

    acknowledgeTaskCompletion(resumed, completion);

    const pending = listPendingTaskCompletions(resumed);
    assertEquals(pending.length, 1);
    assertEquals(pending[0].completionId, "task_completed:duplicate-first");
});

test("historical mirrors of a typed completion never become extra claims", () => {
    const sessionManager = SessionManager.inMemory(TASK_COMPLETION_PROJECT_ROOT);
    const hostedSession = new HostedSession({
        id: "historical-completion",
        cwd: TASK_COMPLETION_PROJECT_ROOT,
        sessionManager: hostedSessionManager(sessionManager),
    });
    const workflow = executionWorkflow("historical-plan");
    hostedSession.setActiveExecutionWorkflow(workflow);
    const toolCallId = "historical-call";
    const agentName = "plan-engineer";
    const report = "- Existing evidence.";
    for (const timestampMs of [100, 200])
        sessionManager.appendCustomEntry(TASK_COMPLETION_CUSTOM_TYPE, {
            version: 1,
            state: "accepted",
            completionId: `${toolCallId}:${crypto.randomUUID()}`,
            agentName,
            report,
            timestampMs,
            owner: "root",
            workflow,
        });
    workflowEvents(hostedSession).publish({
        toolCallId,
        kind: "task_completed",
        payload: { outcome: "task_completed", agentName, message: report },
        acceptedAtMs: 100,
    });
    const beforeRetry = sessionManager.getBranch().length;
    recordAcceptedTaskCompletion({ hostedSession, toolCallId, agentName, report, timestampMs: 300 });
    assertEquals(sessionManager.getBranch().length, beforeRetry);
    assertEquals(listPendingTaskCompletions(hostedSession).length, 1);
    const completion = claimPendingTaskCompletion(hostedSession, null);
    assertExists(completion);
    assertEquals(completion.completionId, "task_completed:historical-call");
    assertEquals(claimPendingTaskCompletion(hostedSession, null), null);
    acknowledgeTaskCompletion(hostedSession, completion);
    assertEquals(listPendingTaskCompletions(hostedSession), []);
});

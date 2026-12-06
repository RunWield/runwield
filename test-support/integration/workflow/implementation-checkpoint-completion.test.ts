import { setCustomSetting } from "@runwield/pi-ai/settings";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { readFile } from "node:fs/promises";
import type { WorkflowMetricFixtureRecord } from "../../../src/testing/workflow-metrics-fixture.ts";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { equal, ok, rejects } from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { type ExtensionToolContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";

import { createTaskCompletedTool } from "@runwield/session-runtime/host/native-tools/task-completed";
import { HostedSession } from "@runwield/session-runtime/host";
import { SavedExecutionOriginError } from "@runwield/workflow";
import { claimPendingTaskCompletion, listPendingTaskCompletions } from "@runwield/workflow/completion-outbox";
import { makeValidationProjectRoot } from "./validation-test-helpers.ts";

const EXTENSION_CONTEXT = {} as ExtensionToolContext;
type HostedSessionManager = NonNullable<ConstructorParameters<typeof HostedSession>[0]["sessionManager"]>;

test("a reopened Session preserves a report with no attempt and checkpoints fresh evidence independently", async () => {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "PLANNED_CHANGE",
        status: "in_progress",
        executionMode: "non_git_in_place",
    });
    await setCustomSetting("workflowMetrics", true, "project", projectRoot);
    const before = await checkoutPlanDocuments.open(projectRoot).load("p");
    ok(before?.attrs.planId);
    const plan = await openCheckoutWorkflow({ cwd: projectRoot, planName: "p", planId: before.attrs.planId });
    const current = (await plan.resumeAttempt()).state;
    ok(current.packageAttemptId);

    const sessionDir = join(projectRoot, "sessions");
    const manager = SessionManager.create(projectRoot, sessionDir);
    manager.appendMessage({ role: "user", timestamp: Date.now(), content: "Implement the Plan." });
    manager.appendMessage(fauxAssistantMessage(fauxText("Ready.")));
    const old = new HostedSession({
        id: "old-report",
        cwd: projectRoot,
        sessionManager: manager as HostedSessionManager,
    });
    const oldRoot = { dispose: () => {} };
    old.setRootAgentSession(oldRoot);
    old.setActiveExecutionWorkflow({
        ...current,
        packageAttemptId: undefined,
        worktreeId: undefined,
        executionStarted: true,
        executionAttemptStartedAtMs: 1234,
    });
    const oldTarget = old.pushSteeringTargetSession(oldRoot);
    try {
        await createTaskCompletedTool({ hostedSession: old, agentName: "plan-engineer" }).execute(
            "old-completion",
            { message: "Unverified old report." },
            undefined,
            undefined,
            EXTENSION_CONTEXT,
        );
    } finally {
        old.popSteeringTargetSession(oldTarget);
    }
    const path = manager.getSessionFile();
    ok(path);
    old.dispose();

    const reopened = SessionManager.open(path, sessionDir, projectRoot);
    const session = new HostedSession({
        id: "reopened-report",
        cwd: projectRoot,
        sessionManager: reopened as HostedSessionManager,
    });
    const root = { dispose: () => {} };
    session.setRootAgentSession(root);
    try {
        const [unverified] = listPendingTaskCompletions(session);
        ok(unverified?.workflow);
        await rejects(plan.resumeAttempt({ attemptId: undefined }), SavedExecutionOriginError);
        await rejects(
            plan.resumeSavedAttempt({ workflow: unverified.workflow, hostedSession: session }),
            SavedExecutionOriginError,
        );
        equal((await checkoutPlanDocuments.open(projectRoot).load("p"))?.revision, before.revision);
        equal(listPendingTaskCompletions(session).length, 1);

        session.setActiveExecutionWorkflow({ ...current, executionStarted: true });
        const target = session.pushSteeringTargetSession(root);
        try {
            await createTaskCompletedTool({ hostedSession: session, agentName: "plan-engineer" }).execute(
                "fresh-completion",
                { message: "Fresh implementation report." },
                undefined,
                undefined,
                EXTENSION_CONTEXT,
            );
        } finally {
            session.popSteeringTargetSession(target);
        }
        const fresh = claimPendingTaskCompletion(session, root);
        ok(fresh?.workflow && fresh.completionId);
        const otherTarget = session.pushSteeringTargetSession(root);
        try {
            await createTaskCompletedTool({ hostedSession: session, agentName: "plan-engineer" }).execute(
                "unrelated-completion",
                { message: fresh.report },
                undefined,
                undefined,
                EXTENSION_CONTEXT,
            );
        } finally {
            session.popSteeringTargetSession(otherTarget);
        }
        const other = listPendingTaskCompletions(session).find(
            ({ report, completionId }) => report === fresh.report && completionId !== fresh.completionId,
        );
        ok(other?.completionId);
        const attempt = await plan.resumeSavedAttempt({ workflow: fresh.workflow, hostedSession: session });
        await attempt.acceptCompletion({ executionReport: fresh.report });
        equal((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.status, "implemented");
        equal((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.executionReport, fresh.report);
        await attempt.acceptCompletion({ executionReport: fresh.report });
        await workflowMetrics.recording.drain();
        const journal = await readFile(workflowMetrics.projects.journalPath(projectRoot), "utf8");
        const observations = journal
            .trim()
            .split("\n")
            .map((line): WorkflowMetricFixtureRecord => JSON.parse(line))
            .filter((row) => row.event === "implementation_finished");
        equal(observations.length, 1);
        const [observation] = observations;
        ok(typeof observation.transitionId === "string");
        equal(observation.operationId, observation.transitionId);
        equal(observation.eventId, workflowMetrics.outcomes.eventId(observation.event, observation.transitionId));
        equal(observation.planId, before.attrs.planId);
        equal(observation.outcome, "succeeded");
        const replay = new HostedSession({
            id: "verified-report-replay",
            cwd: projectRoot,
            sessionManager: SessionManager.open(path, sessionDir, projectRoot) as HostedSessionManager,
        });
        try {
            const pending = listPendingTaskCompletions(replay).map(({ completionId }) => completionId);
            equal(pending.includes(fresh.completionId), true);
            equal(pending.includes(other.completionId), true);
            equal(pending.includes(unverified.completionId), true);
        } finally {
            replay.dispose();
        }
    } finally {
        session.dispose();
    }
});

import { checkoutPlanStore } from "@runwield/plans/checkout-plan-store";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { approvePlanForExecution } from "../../../src/shared/testing/ready-plan-fixture.ts";
import { isAbsolute, join } from "node:path";
import { captureForegroundProcess } from "@runwield/resources/process";
import { test } from "node:test";
import { readFile as fsReadFile, stat as fsStat, writeFile as fsWriteFile } from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { git } from "../../../src/shared/git-test-fixture.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "@runwield/session-runtime/interactions";
import { listEntries as listWorktreeRegistryEntries } from "@runwield/project-runtime/test-fixtures";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { executePlan } from "@runwield/session-runtime/host/interactive-workflow";
import { listPendingTaskCompletions, recordAcceptedTaskCompletion } from "@runwield/workflow/completion-outbox";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { renamePlan } from "@runwield/plans/checkout-plan-rename";
import { preparePlanReviewVersion } from "@runwield/plans/retained-plan-review";

interface PlanExecutorSessionFixture {
    hostedSession: HostedSession;
    sessionManager: SessionManager;
}

type InteractionHandler = (
    request: RuntimeInteractionRequest,
) => RuntimeInteractionResponse | Promise<RuntimeInteractionResponse>;

function createSessionFixture(projectRoot: string, interaction?: InteractionHandler): PlanExecutorSessionFixture {
    const sessionManager = SessionManager.inMemory(projectRoot);
    const hostedSession = new HostedSession({
        id: `plan-executor-${crypto.randomUUID()}`,
        cwd: projectRoot,
        interactionAdapter: {
            supportsInteraction: (type) => type === "pair_checkpoint",
            requestInteraction: (request) =>
                interaction?.(request) ?? { outcome: "canceled", message: "Fixture supplied no answer." },
        },
    });
    // Pi's concrete manager implements the HostedSession runtime contract.
    hostedSession.setRootSessionManager(sessionManager);
    return { hostedSession, sessionManager };
}

async function initializeGitProject(projectRoot: string): Promise<void> {
    await git(projectRoot, ["init", "-b", "main"]);
    await git(projectRoot, ["config", "user.email", "test@example.com"]);
    await git(projectRoot, ["config", "user.name", "RunWield Test"]);
    await fsWriteFile(`${projectRoot}/README.md`, "fixture\n");
    await git(projectRoot, ["add", "."]);
    await git(projectRoot, ["commit", "-m", "fixture: initial project"]);
}

async function saveExecutablePlan(
    projectRoot: string,
    planName: string,
    attrs: Parameters<typeof seedPlan>[3] = {},
): Promise<void> {
    await seedPlan(projectRoot, planName, `# ${planName}`, {
        classification: "PLANNED_CHANGE",
        complexity: "MEDIUM",
        summary: planName,
        affectedPaths: ["implemented.txt"],
        status: "ready_for_work",
        executionAgent: "engineer",
        planId: `plan-${crypto.randomUUID()}`,
        ...attrs,
    });
    if (!attrs.status || attrs.status === "ready_for_work") await approvePlanForExecution(projectRoot, planName);
}

test("executePlan rejects a persisted Epic before starting an Agent", async () => {
    await withRuntimeCommandFixture("plan-executor-epic-", async ({ projectRoot, setModelResponseFactory }) => {
        await initializeGitProject(projectRoot);
        await saveExecutablePlan(projectRoot, "epic", {
            classification: "PROJECT",
            status: "ready_for_decomposition",
            executionAgent: undefined,
        });
        let modelCalls = 0;
        setModelResponseFactory(() => {
            modelCalls += 1;
            return fauxAssistantMessage(fauxText("Unexpected Agent call."));
        });
        const fixture = createSessionFixture(projectRoot);

        try {
            const result = await executePlan({
                planName: "epic",
                triageMeta: { classification: "PLANNED_CHANGE" },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });

            assertEquals(result.executionComplete, false);
            assertStringIncludes(result.error ?? "", "PROJECT Epic container");
            assertEquals(modelCalls, 0);
            assertEquals(fixture.hostedSession.getActiveExecutionWorkflow(), null);
        } finally {
            fixture.hostedSession.dispose();
        }
    });
});

test("executePlan recovers a genuinely missing Plan through the HostedSession interaction port", async () => {
    await withRuntimeCommandFixture("plan-executor-missing-", async ({ projectRoot }) => {
        const requests: RuntimeInteractionRequest[] = [];
        const fixture = createSessionFixture(projectRoot, (request) => {
            requests.push(request);
            return { outcome: "canceled", value: false };
        });

        try {
            const result = await executePlan({
                planName: "missing",
                triageMeta: { classification: "PLANNED_CHANGE" },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });

            assertEquals(
                requests.map((request) => request.type),
                ["approval"],
            );
            assertEquals(result.intentionalComplete, true);
            assertEquals(result.intentionalCompleteReason, "plan_not_found");
            assertEquals(await checkoutPlanDocuments.open(projectRoot).load("missing"), null);
        } finally {
            fixture.hostedSession.dispose();
        }
    });
});

test("executePlan records readiness for a recovered approval that supplies only the committed revision", async () => {
    await withRuntimeCommandFixture("plan-executor-recovered-", async ({ projectRoot }) => {
        await initializeGitProject(projectRoot);
        const requests: RuntimeInteractionRequest[] = [];
        const planName = "recovered";
        const planId = crypto.randomUUID();
        const fixture = createSessionFixture(projectRoot, async (request) => {
            requests.push(request);
            if (request.type === "approval" && requests.length === 1) {
                await saveExecutablePlan(projectRoot, planName, { planId, status: "draft" });
                return { outcome: "accepted", value: true };
            }
            if (request.type === "plan_review") {
                const lifecycle = checkoutPlanLifecycle.open(projectRoot);
                const displayedVersion = request._meta?.displayedVersion;
                assert(lifecycle && displayedVersion);
                const approved = await lifecycle.applyEvent(displayedVersion.planId, {
                    event: "review_approved",
                    displayedVersion,
                    approvalAction: "later",
                });
                assert(approved.approved && approved.revision);
                return {
                    outcome: "accepted",
                    _meta: { approved: true, approvalAction: approved.approvalAction, revision: approved.revision },
                };
            }
            return { outcome: "canceled" };
        });

        try {
            const result = await executePlan({
                planName,
                triageMeta: { classification: "PLANNED_CHANGE" },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });

            assertEquals(
                requests.map((request) => request.type),
                ["approval", "plan_review"],
            );
            assertEquals(result.intentionalCompleteReason, "saved_for_later");
            const ready = await checkoutPlanDocuments.open(projectRoot).load(planName);
            assertEquals(ready?.attrs.planId, planId);
            assertEquals(ready?.attrs.status, "ready_for_work");
        } finally {
            fixture.hostedSession.dispose();
        }
    });
});

test("recovered Approve and Run cannot execute a newer approval after execution confirmation", async () => {
    await withRuntimeCommandFixture("plan-executor-recovered-run-", async ({ projectRoot }) => {
        const planName = "recovered-run";
        const planId = crypto.randomUUID();
        const requests: RuntimeInteractionRequest[] = [];
        const newerBody = "# Separately reapproved while confirmation was open\n";
        const decision = {
            event: "review_approved" as const,
            approvalAction: "run" as const,
            executionAgent: "engineer" as const,
            collaborationRecommendation: "autonomous" as const,
        };
        const fixture = createSessionFixture(projectRoot, async (request) => {
            requests.push(request);
            if (request.type === "approval" && requests.length === 1) {
                await saveExecutablePlan(projectRoot, planName, { planId, status: "draft" });
                return { outcome: "accepted", value: true };
            }
            const lifecycle = checkoutPlanLifecycle.open(projectRoot);
            assert(lifecycle);
            if (request.type === "plan_review") {
                const displayedVersion = request._meta?.displayedVersion;
                assert(displayedVersion);
                const approval = await lifecycle.applyEvent(displayedVersion.planId, { ...decision, displayedVersion });
                assert(approval.approved && approval.revision);
                return { outcome: "accepted", _meta: { ...approval } };
            }
            if (request.type === "select" && request.prompt.startsWith("Git is not available")) {
                const saved = await checkoutPlanDocuments.open(projectRoot).load(planName);
                const store = checkoutPlanStore.open(projectRoot);
                assert(saved && store);
                assertEquals(saved.attrs.status, "ready_for_work");
                const version = await preparePlanReviewVersion(projectRoot, planName, saved.path);
                const id = version.displayedVersion.planId;
                await store.editBody(id, { body: newerBody, expectedRevision: saved.revision });
                const { displayedVersion } = await preparePlanReviewVersion(projectRoot, planName, saved.path);
                const approval = await lifecycle.applyEvent(id, { ...decision, displayedVersion });
                assert(approval.approved && approval.revision);
                await lifecycle.applyEvent(id, { event: "readiness_passed", expectedRevision: approval.revision });
                return { outcome: "selected", value: "proceed" };
            }
            return { outcome: "canceled" };
        });

        try {
            const result = await executePlan({
                planName,
                triageMeta: { planId, classification: "PLANNED_CHANGE" },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });
            assertEquals(
                requests.map((request) => request.type),
                ["approval", "plan_review", "select"],
            );
            assertEquals(result.executionComplete, false);
            assertStringIncludes(result.error || "", "Plan revision changed after approval.");
            const current = await checkoutPlanDocuments.open(projectRoot).load(planName);
            assertEquals(current?.body, newerBody);
            assertEquals(current?.attrs.status, "ready_for_work");
            assertEquals(fixture.hostedSession.getActiveExecutionWorkflow(), null);
        } finally {
            fixture.hostedSession.dispose();
        }
    });
});

test("execution reservation rejects a newer approved generation after handoff", async () => {
    await withRuntimeCommandFixture("plan-executor-stale-handoff-", async ({ projectRoot }) => {
        await initializeGitProject(projectRoot);
        const planName = "bound-approval";
        await saveExecutablePlan(projectRoot, planName, { status: "ready_for_work" });
        const ready = await checkoutPlanDocuments.open(projectRoot).load(planName);
        assert(ready?.attrs.planId);
        const evidence = await loadPlanActionEvidence(projectRoot, ready.attrs.planId);
        assert(evidence.kind === "success");
        const store = checkoutPlanStore.open(projectRoot);
        const lifecycle = checkoutPlanLifecycle.open(projectRoot);
        const { displayedVersion: version } = await preparePlanReviewVersion(projectRoot, planName, ready.path);
        assert(store && lifecycle);
        await store.editBody(version.planId, {
            body: "# Separately approved Plan\n",
            expectedRevision: ready.revision,
        });
        const { displayedVersion } = await preparePlanReviewVersion(projectRoot, planName, ready.path);
        const approved = await lifecycle.applyEvent(version.planId, {
            event: "review_approved",
            displayedVersion,
            approvalAction: "run",
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
        });
        assert(approved.revision);
        const newer = await lifecycle.applyEvent(version.planId, {
            event: "readiness_passed",
            expectedRevision: approved.revision,
        });
        const fixture = createSessionFixture(projectRoot);
        try {
            const result = await executePlan({
                planName,
                triageMeta: ready.attrs,
                approvalEvidence: evidence.evidence,
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });
            assertEquals(result.executionComplete, false);
            assertStringIncludes(result.error || "", "Plan revision changed after approval.");
            assertEquals((await store.read(version.planId)).revision, newer.revision);
            assertEquals(
                (await listWorktreeRegistryEntries(projectRoot)).some((entry) => entry.planId === version.planId),
                false,
            );
        } finally {
            fixture.hostedSession.dispose();
        }
    });
});

for (const { change, expectedStatus, replacePlan } of [
    { change: "a same-name approved replacement", expectedStatus: "approved", replacePlan: true },
    { change: "a same-name ready replacement", expectedStatus: "ready_for_work", replacePlan: true },
    { change: "a newer approved revision of the same Plan", expectedStatus: "approved", replacePlan: false },
] as const) {
    test(`executePlan rejects ${change} after recovered approval`, async () => {
        await withRuntimeCommandFixture("plan-executor-replacement-", async ({ projectRoot }) => {
            await initializeGitProject(projectRoot);
            const planName = "recovered";
            const originalId = crypto.randomUUID();
            const requests: RuntimeInteractionRequest[] = [];
            const pendingReview = Promise.withResolvers<RuntimeInteractionRequest>();
            const pendingDecision = Promise.withResolvers<RuntimeInteractionResponse>();
            const fixture = createSessionFixture(projectRoot, async (request) => {
                requests.push(request);
                if (request.type === "approval" && requests.length === 1) {
                    await saveExecutablePlan(projectRoot, planName, { planId: originalId, status: "draft" });
                    return { outcome: "accepted", value: true };
                }
                if (request.type !== "plan_review") return { outcome: "canceled" };
                pendingReview.resolve(request);
                return await pendingDecision.promise;
            });

            const execution = executePlan({
                planName,
                triageMeta: { planId: originalId, classification: "PLANNED_CHANGE" },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });
            try {
                const request = await Promise.race([pendingReview.promise, execution.then(() => null)]);
                const lifecycle = checkoutPlanLifecycle.open(projectRoot);
                const store = checkoutPlanStore.open(projectRoot);
                const displayedVersion = request?._meta?.displayedVersion;
                assert(lifecycle && store && displayedVersion);
                const approved = await lifecycle.applyEvent(displayedVersion.planId, {
                    event: "review_approved",
                    displayedVersion,
                    approvalAction: "later",
                });
                assert(approved.approved && approved.revision);
                assertEquals(displayedVersion.planId, originalId);
                let changed;
                if (replacePlan) {
                    await renamePlan(projectRoot, planName, "original", approved.revision);
                    changed = await store.create({
                        planName,
                        contextMarkdown: "# Replacement Plan\n",
                        definition: { classification: "PLANNED_CHANGE" },
                    });
                } else {
                    changed = await store.editBody(displayedVersion.planId, {
                        expectedRevision: approved.revision,
                        body: "# Revised Plan\n\nNew content requiring approval.\n",
                    });
                    assertEquals(changed.planId, displayedVersion.planId);
                }
                const current = await checkoutPlanDocuments.open(projectRoot).load(planName);
                assertEquals(current?.attrs.planId, changed.planId);
                assert(current);
                const { displayedVersion: changedVersion } = await preparePlanReviewVersion(
                    projectRoot,
                    planName,
                    current.path,
                );
                const newerApproval = await lifecycle.applyEvent(changedVersion.planId, {
                    event: "review_approved",
                    displayedVersion: changedVersion,
                    approvalAction: "later",
                });
                assert(newerApproval.approved && newerApproval.revision);
                assert(newerApproval.revision !== approved.revision);
                const newerRevision =
                    expectedStatus === "approved"
                        ? newerApproval.revision
                        : (
                              await lifecycle.applyEvent(changedVersion.planId, {
                                  event: "readiness_passed",
                                  expectedRevision: newerApproval.revision,
                              })
                          ).revision;
                pendingDecision.resolve({ outcome: "accepted", _meta: { ...approved } });
                const result = await execution;

                assertEquals(result.executionComplete, false);
                assertEquals(result.intentionalCompleteReason, "stale_plan_review");
                assertEquals(
                    requests.map((request) => request.type),
                    ["approval", "plan_review", "approval"],
                );
                const saved = await store.read(changed.planId);
                assertEquals(saved.attrs.status, expectedStatus);
                assertEquals(saved.revision, newerRevision);
                assertEquals((await store.read(displayedVersion.planId)).attrs.status, "approved");
            } finally {
                pendingDecision.resolve({ outcome: "canceled" });
                fixture.hostedSession.dispose();
            }
        });
    });
}

test("executePlan runs preparation, Engineer, checkpoint, lifecycle, and registry machinery together", async () => {
    await withRuntimeCommandFixture("plan-executor-complete-", async ({ projectRoot, setModelResponseFactories }) => {
        await initializeGitProject(projectRoot);
        await saveExecutablePlan(projectRoot, "feature");
        const transcriptDir = join(projectRoot, "sessions");
        const sessionManager = SessionManager.create(projectRoot, transcriptDir);
        const hostedSession = new HostedSession({ id: "plan-executor-receipt", cwd: projectRoot });
        hostedSession.setRootSessionManager(sessionManager);
        const report = "- Implemented the fixture.\n- Verified the fixture.";
        let otherCompletionId: string | null = null;
        setModelResponseFactories([
            () =>
                fauxAssistantMessage(
                    fauxToolCall("write", {
                        path: "implemented.txt",
                        content: "implemented in execution worktree\n",
                    }),
                ),
            () => {
                otherCompletionId = recordAcceptedTaskCompletion({
                    hostedSession,
                    toolCallId: "other-completion",
                    agentName: "plan-engineer",
                    report,
                    timestampMs: Date.now(),
                });
                return fauxAssistantMessage(fauxToolCall("task_completed", { message: report }));
            },
        ]);

        try {
            const result = await executePlan({
                planName: "feature",
                triageMeta: { classification: "PLANNED_CHANGE" },
                sessionManager: sessionManager,
                hostedSession: hostedSession,
                routerMessage: "Implement the fixture Plan.",
            });

            assertEquals(result.executionComplete, true);
            assertEquals(result.repairRequired, false);
            assertEquals(result.executionContext?.executionMode, "worktree");
            assert(result.executionContext?.executionCwd);
            assertEquals(
                await fsReadFile(`${result.executionContext.executionCwd}/implemented.txt`, "utf8"),
                "implemented in execution worktree\n",
            );
            assertEquals(
                await fsStat(`${projectRoot}/implemented.txt`)
                    .then(() => true)
                    .catch(() => false),
                false,
            );
            const persisted = await checkoutPlanDocuments.open(result.executionContext.executionCwd).load("feature");
            assertEquals(persisted?.attrs.status, "implemented");
            assertEquals(persisted?.attrs.executionReport, report);
            const registryEntries = await listWorktreeRegistryEntries(projectRoot);
            assertEquals(registryEntries.length, 1);
            assertEquals(registryEntries[0].status, "completed");

            const path = sessionManager.getSessionFile();
            assert(path);
            assert(otherCompletionId);
            const reopened = new HostedSession({ id: "plan-executor-reopened", cwd: projectRoot });
            reopened.setRootSessionManager(SessionManager.open(path, transcriptDir, projectRoot));
            try {
                const pending = listPendingTaskCompletions(reopened);
                assertEquals(
                    pending.map(({ completionId, report }) => ({ completionId, report })),
                    [{ completionId: otherCompletionId, report }],
                );
            } finally {
                reopened.dispose();
            }
        } finally {
            hostedSession.dispose();
        }
    });
});

test("executePlan carries project validation settings without hiding the versionable file", async () => {
    await withRuntimeCommandFixture("plan-executor-ci-settings-", async ({ projectRoot, setModelMessages }) => {
        await initializeGitProject(projectRoot);
        await setCustomSetting("verification_command", "printf primary", "project", projectRoot);
        await saveExecutablePlan(projectRoot, "ci-settings");
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("write", {
                    path: "implemented.txt",
                    content: "implemented\n",
                }),
            ),
            fauxAssistantMessage(
                fauxToolCall("task_completed", {
                    message: "- Implemented the fixture.\n- Verified setup.",
                }),
            ),
        ]);
        const fixture = createSessionFixture(projectRoot);

        try {
            const result = await executePlan({
                planName: "ci-settings",
                triageMeta: { classification: "PLANNED_CHANGE" },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });

            const executionCwd = result.executionContext?.executionCwd;
            assert(executionCwd, JSON.stringify(result));
            const primarySettings = await fsReadFile(`${projectRoot}/.wld/settings.json`, "utf8");
            assertEquals(await fsReadFile(`${executionCwd}/.wld/settings.json`, "utf8"), primarySettings);
            assertStringIncludes(await git(executionCwd, ["show", "HEAD:.wld/settings.json"]), "printf primary");
            const exclude = await captureForegroundProcess("git", {
                args: ["rev-parse", "--git-path", "info/exclude"],
                cwd: executionCwd,
            });
            assertEquals(exclude.code, 0);
            const rawExcludePath = new TextDecoder().decode(exclude.stdout).trim();
            const excludePath = isAbsolute(rawExcludePath) ? rawExcludePath : join(executionCwd, rawExcludePath);
            const excludeText = await fsReadFile(excludePath, "utf8");
            assertEquals(excludeText.split(/\r?\n/).includes(".wld/settings.json"), false);
        } finally {
            fixture.hostedSession.dispose();
        }
    });
});

test("executePlan leaves real execution state resumable when Engineer omits task_completed", async () => {
    await withRuntimeCommandFixture("plan-executor-paused-", async ({ projectRoot, setModelMessages }) => {
        await initializeGitProject(projectRoot);
        await saveExecutablePlan(projectRoot, "paused-feature");
        setModelMessages([fauxAssistantMessage(fauxText("I need another turn before completion."))]);
        const fixture = createSessionFixture(projectRoot);

        try {
            const result = await executePlan({
                planName: "paused-feature",
                triageMeta: { classification: "PLANNED_CHANGE" },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });

            assertEquals(result.executionComplete, false);
            assertEquals(result.repairRequired, false);
            assertEquals(result.executionContext?.executionMode, "worktree");
            assert(result.executionContext?.executionCwd);
            assertEquals(
                (await checkoutPlanDocuments.open(result.executionContext.executionCwd).load("paused-feature"))?.attrs
                    .status,
                "in_progress",
            );
            assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.planName, "paused-feature");
            assertEquals((await listWorktreeRegistryEntries(projectRoot))[0]?.status, "active");
        } finally {
            fixture.hostedSession.dispose();
        }
    });
});

const PAIR_UNAVAILABLE_NOTICE =
    "Pair Execution is recommended by the Plan but unavailable in this host; continuing with autonomous Plan execution.";

function recordSystemStatus(session: HostedSession): string[] {
    const messages: string[] = [];
    session.setEventSink((event) => {
        if (event.type === RuntimeEventTypes.SYSTEM_STATUS && "message" in event && typeof event.message === "string") {
            messages.push(event.message);
        }
    });
    return messages;
}

test("executePlan resolves Pair collaboration from the real Plan and host capability", async () => {
    await withRuntimeCommandFixture("plan-executor-pair-", async ({ projectRoot, setModelMessages }) => {
        await initializeGitProject(projectRoot);
        await saveExecutablePlan(projectRoot, "visual-feature", {
            executionAgent: "frontend-engineer",
            collaborationRecommendation: "pair",
        });
        setModelMessages([fauxAssistantMessage(fauxText("Pair execution is paused for another increment."))]);
        const fixture = createSessionFixture(projectRoot);
        fixture.hostedSession.setInteractionAdapter({
            requestInteraction: () => ({ outcome: "canceled", message: "Fixture supplied no answer." }),
        });
        const messages = recordSystemStatus(fixture.hostedSession);

        try {
            const result = await executePlan({
                planName: "visual-feature",
                triageMeta: { classification: "PLANNED_CHANGE" },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });

            assertEquals(result.executionComplete, false);
            assertEquals(result.executionContext?.executionAgent, "frontend-engineer");
            assertEquals(result.executionContext?.collaborationStyle, "pair");
            assertEquals(result.executionContext?.collaborationRecommendation, "pair");
            assertEquals(messages.includes("=== Executing Plan: visual-feature ==="), true);
            assertEquals(messages.includes(PAIR_UNAVAILABLE_NOTICE), false);
        } finally {
            fixture.hostedSession.dispose();
        }
    });
});

test("executePlan announces an unavailable Pair host and retains the Plan recommendation", async () => {
    await withRuntimeCommandFixture("plan-executor-pair-unavailable-", async ({ projectRoot, setModelMessages }) => {
        await initializeGitProject(projectRoot);
        await saveExecutablePlan(projectRoot, "paired-feature", { collaborationRecommendation: "pair" });
        setModelMessages([fauxAssistantMessage(fauxText("Continuing implementation."))]);
        const fixture = createSessionFixture(projectRoot);
        fixture.hostedSession.setInteractionAdapter(null);
        const messages = recordSystemStatus(fixture.hostedSession);

        try {
            const result = await executePlan({
                planName: "paired-feature",
                triageMeta: { classification: "PLANNED_CHANGE" },
                sessionManager: fixture.sessionManager,
                hostedSession: fixture.hostedSession,
            });

            assertEquals(result.executionComplete, false);
            assertEquals(result.executionContext?.executionAgent, "engineer");
            assertEquals(result.executionContext?.collaborationStyle, "autonomous");
            assertEquals(result.executionContext?.collaborationRecommendation, "pair");
            assertEquals(fixture.hostedSession.getRootAgentName(), "plan-engineer");
            assertEquals(messages.filter((message) => message === PAIR_UNAVAILABLE_NOTICE).length, 1);
        } finally {
            fixture.hostedSession.dispose();
        }
    });
});

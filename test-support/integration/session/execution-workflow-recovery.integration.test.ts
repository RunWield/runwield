import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { inspectAttachedWorktreeHead } from "@runwield/project-runtime/retained-worktree-git";
import { assertEquals } from "../../../src/testing/assertions.ts";
import {
    mkdtemp,
    readFile as fsReadFile,
    realpath,
    rm as fsRm,
    symlink,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { defineGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { parsePlanFrontMatter } from "@runwield/plans/format";

import { addEntry, getWorktreeRegistryPath } from "@runwield/project-runtime/test-fixtures";
import { HostedSession } from "@runwield/session-runtime/host";
import { workflowEvents } from "@runwield/workflow/events";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { hasFinalPairAssent, readCurrentPairCheckpoint } from "@runwield/session-runtime/pair-checkpoints";
import { appendExecutionWorkflowSnapshot } from "@runwield/session-runtime/transcript";
import {
    resolvePersistedExecutionRootConfiguration,
    restoreExecutionWorkflow,
} from "@runwield/session-runtime/workflow-recovery";
import { createPlanDeviationTool } from "@runwield/session-runtime/host/native-tools/plan-deviation";

const repository = defineGitFixture(async (root) => {
    await fsWriteFile(`${root}/README.md`, "fixture\n");
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "fixture"]);
});

type DeviationContext = Parameters<ReturnType<typeof createPlanDeviationTool>["execute"]>[4];

interface SavedPairCase {
    label: string;
    active: ActiveExecutionWorkflow | null;
    saved: ActiveExecutionWorkflow;
    decision?: ActiveExecutionWorkflow;
    key?: string;
    decisionKey?: string;
    shown?: boolean;
    assent?: boolean;
}

function appendLegacyPairReport(
    manager: SessionManager,
    workflow: ActiveExecutionWorkflow,
    workflowAttemptKey: string,
    final = false,
) {
    manager.appendCustomEntry("runwield.pair_checkpoint", {
        version: 1,
        state: "reported",
        checkpointId: "legacy-checkpoint",
        checkpointNumber: 7,
        workflowAttemptKey,
        timestampMs: Date.now(),
        workflow,
        report: { summary: "Legacy checkpoint", final },
        source: {
            runtimeTurnId: "report-turn",
            requestId: "report-request",
            attemptId: "report-attempt",
            dispatchKind: "plan_execution",
            promptMode: "original",
        },
    });
}

type RecoveryCase =
    | "legacy_pair_completed"
    | "legacy_pair_typed_completed"
    | "legacy_pair"
    | "legacy_pair_abandoned"
    | "legacy_pair_replaced"
    | "legacy_pair_replaced_checkout"
    | "legacy_pair_wrong_path"
    | "legacy_pair_unattached"
    | "legacy_pair_stop"
    | "legacy_pair_cleared"
    | "legacy_pair_typed_clear"
    | "matching"
    | "implemented"
    | "wrong_checkout_id"
    | "abandoned"
    | "unattached_checkout"
    | "wrong_id"
    | "ambiguous"
    | "finished"
    | "cleared"
    | "pair_stopped"
    | "pair_cleared"
    | "other_owner"
    | "missing_checkout"
    | "planning_association"
    | "task_completed"
    | "typed_task_completed";

for (const scenario of [
    "legacy_pair_completed",
    "legacy_pair_typed_completed",
    "legacy_pair",
    "legacy_pair_abandoned",
    "legacy_pair_replaced",
    "legacy_pair_replaced_checkout",
    "legacy_pair_wrong_path",
    "legacy_pair_unattached",
    "legacy_pair_stop",
    "legacy_pair_cleared",
    "legacy_pair_typed_clear",
    "matching",
    "implemented",
    "wrong_checkout_id",
    "abandoned",
    "unattached_checkout",
    "wrong_id",
    "ambiguous",
    "finished",
    "cleared",
    "pair_stopped",
    "pair_cleared",
    "other_owner",
    "missing_checkout",
    "planning_association",
    "task_completed",
    "typed_task_completed",
] as RecoveryCase[]) {
    test(`legacy execution recovery ${scenario} preserves writable ownership safety`, async () => {
        await withRuntimeCommandFixture("execution-recovery-", async () => {
            const root = await repository.checkout();
            const checkout = `${root}-execution`;
            try {
                await withRetainedPlanFixture(root, async () => {
                    const primaryPlanPath = await seedPlan(root, "feature", "# Original requirement", {
                        classification: "PLANNED_CHANGE",
                        status: "ready_for_work",
                        planId: "execution-plan",
                        executionAgent: "engineer",
                    });
                    await git(root, ["add", "."]);
                    await git(root, ["commit", "-m", "Plan"]);
                    await git(root, ["worktree", "add", "-b", "execution", checkout]);
                    await enterProjectRuntime(checkout);
                    const checkoutPlan = await checkoutPlanDocuments.open(checkout).load("feature");
                    if (!checkoutPlan) throw new Error("Expected execution Plan.");
                    if (scenario === "wrong_checkout_id") {
                        // Restore an independent historical Plan at the same path. Editing the inherited Plan preserves its ID.
                        await fsRm(checkoutPlan.path);
                    }
                    const executionPlanPath = await seedPlan(
                        checkout,
                        "feature",
                        "# Original requirement",
                        {
                            classification: "PLANNED_CHANGE",
                            status:
                                scenario === "finished"
                                    ? "verified"
                                    : scenario === "implemented"
                                      ? "implemented"
                                      : "in_progress",
                            planId: scenario === "wrong_checkout_id" ? "different-plan" : "execution-plan",
                            executionAgent: "engineer",
                        },
                        scenario === "wrong_checkout_id" ? {} : { expectedRevision: checkoutPlan.revision },
                    );
                    const entry = {
                        id: "execution-attempt",
                        planId: "execution-plan",
                        planName: "feature",
                        baseBranch: "main",
                        baseRef: "refs/heads/main",
                        baseCommit: await git(root, ["rev-parse", "HEAD"]),
                        ...(scenario === "legacy_pair" && { baseTree: await git(root, ["rev-parse", "HEAD^{tree}"]) }),
                        branch: "execution",
                        path: checkout,
                        status:
                            scenario === "abandoned" ||
                            scenario === "legacy_pair_abandoned" ||
                            scenario === "legacy_pair_replaced"
                                ? ("abandoned" as const)
                                : ("active" as const),
                        createdAt: new Date().toISOString(),
                        updatedAt: new Date().toISOString(),
                    };
                    await addEntry(root, entry);
                    if (scenario === "legacy_pair_replaced") {
                        await addEntry(root, { ...entry, id: "replacement-attempt", status: "active" });
                    }
                    if (scenario === "ambiguous") {
                        const path = getWorktreeRegistryPath(root);
                        const registry = JSON.parse(await fsReadFile(path, "utf8"));
                        registry.entries.push({ ...entry, id: "conflicting-attempt" });
                        await fsWriteFile(path, JSON.stringify(registry));
                    }
                    if (scenario === "legacy_pair_replaced_checkout") {
                        const originalCheckout = await inspectAttachedWorktreeHead(root, entry);
                        if (originalCheckout.kind !== "attached")
                            throw new Error("Expected the original Git checkout.");
                        const path = getWorktreeRegistryPath(root);
                        const registry = JSON.parse(await fsReadFile(path, "utf8"));
                        registry.entries[0].checkoutId = originalCheckout.checkoutId;
                        await fsWriteFile(path, JSON.stringify(registry));
                        await git(root, ["worktree", "remove", "--force", checkout]);
                        await git(root, ["worktree", "add", checkout, "execution"]);
                        await enterProjectRuntime(checkout);
                        const replacement = await checkoutPlanDocuments.open(checkout).load("feature");
                        if (!replacement) throw new Error("Expected the replacement checkout's Plan.");
                        await seedPlan(
                            checkout,
                            "feature",
                            "# Original requirement",
                            {
                                classification: "PLANNED_CHANGE",
                                status: "in_progress",
                                planId: "execution-plan",
                                executionAgent: "engineer",
                            },
                            { expectedRevision: replacement.revision },
                        );
                    }
                    if (scenario === "missing_checkout") await git(root, ["worktree", "remove", "--force", checkout]);
                    if (scenario === "unattached_checkout" || scenario === "legacy_pair_unattached") {
                        await fsRm(`${checkout}/.git`);
                        await git(root, ["worktree", "prune", "--expire", "now"]);
                    }
                    const manager = SessionManager.inMemory(root);
                    manager.appendCustomEntry("runwield.workflow_context", {
                        planName: "feature",
                        planId: "execution-plan",
                        routingIntent: "PLANNED_CHANGE",
                        complexity: "MEDIUM",
                    });
                    manager.appendCustomEntry("runwield.active_agent", {
                        agentName: scenario === "other_owner" ? "router" : "plan-engineer",
                    });
                    manager.appendCustomEntry("runwield.plan_association", {
                        planId: scenario === "wrong_id" ? "wrong-plan" : "execution-plan",
                        planName: "feature",
                        purpose: scenario === "planning_association" ? "planning" : "execution",
                        segmentId: "legacy-segment",
                        segmentKind: "execution",
                        recordedAt: new Date().toISOString(),
                    });
                    if (scenario === "cleared") {
                        manager.appendCustomEntry("runwield.execution_workflow", { version: 1, workflow: null });
                    }
                    if (scenario === "pair_stopped" || scenario === "pair_cleared") {
                        manager.appendCustomEntry("runwield.pair_checkpoint", {
                            version: 1,
                            state: scenario === "pair_cleared" ? "cleared" : "resolved",
                            reason: "workflow_cleared",
                            decision: scenario === "pair_stopped" ? "stop" : undefined,
                        });
                    }
                    if (scenario === "task_completed") {
                        manager.appendCustomEntry("runwield.task_completion", { version: 1, state: "accepted" });
                    }
                    const session = new HostedSession({
                        cwd: root,
                        sessionManager: manager,
                        interactionAdapter: {
                            supportsInteraction: (type) => type === "plan_deviation_confirmation",
                            requestInteraction: () => ({ outcome: "accepted", value: true }),
                        },
                    });
                    if (scenario.startsWith("legacy_pair")) {
                        let savedBaseline: string | undefined;
                        if (scenario === "legacy_pair") {
                            await git(checkout, ["add", "--", executionPlanPath]);
                            savedBaseline = await git(checkout, ["write-tree"]);
                            assertEquals(savedBaseline !== (await git(root, ["rev-parse", "HEAD^{tree}"])), true);
                        }
                        const savedWorkflow: ActiveExecutionWorkflow = {
                            planName: "feature",
                            triageMeta: checkoutPlan.attrs,
                            executionAgent: "engineer",
                            executionStarted: true,
                            executionCwd: scenario === "legacy_pair_wrong_path" ? root : checkout,
                            projectRoot: root,
                            worktreeId: "execution-attempt",
                            worktreeBranch: "execution",
                            executionMode: "worktree",
                            baselineTree: savedBaseline,
                            collaborationStyle: "pair",
                            collaborationRecommendation: "pair",
                            pairCheckpointCount: 7,
                        };
                        appendLegacyPairReport(manager, savedWorkflow, "worktree:execution-attempt");
                        if (scenario === "legacy_pair" || scenario === "legacy_pair_stop") {
                            manager.appendCustomEntry("runwield.pair_checkpoint", {
                                version: 1,
                                state: "resolved",
                                checkpointId: "legacy-checkpoint",
                                timestampMs: Date.now(),
                                workflowAttemptKey: "worktree:execution-attempt",
                                workflow: savedWorkflow,
                                decision: scenario === "legacy_pair_stop" ? "stop" : "switch_to_autonomous",
                                userTurn: {
                                    runtimeTurnId: "decision-turn",
                                    requestId: "decision-request",
                                    attemptId: "decision-attempt",
                                    dispatchKind: "interactive",
                                    promptMode: "original",
                                },
                            });
                        }
                        if (scenario === "legacy_pair_cleared") {
                            manager.appendCustomEntry("runwield.pair_checkpoint", {
                                version: 1,
                                state: "cleared",
                                checkpointId: "legacy-checkpoint",
                                reason: "workflow_cleared",
                            });
                        }
                        if (scenario === "legacy_pair_typed_clear") {
                            manager.appendCustomEntry("runwield.execution_workflow", { version: 1, workflow: null });
                        }
                    }
                    if (scenario === "legacy_pair_completed") {
                        manager.appendCustomEntry("runwield.task_completion", { version: 1, state: "accepted" });
                    }
                    if (scenario === "legacy_pair_typed_completed" || scenario === "typed_task_completed") {
                        workflowEvents(session).publish({
                            toolCallId: "typed-completion-without-mirror",
                            kind: "task_completed",
                            payload: { outcome: "task_completed", agentName: "plan-engineer", message: "- Completed." },
                        });
                    }
                    const registryPath = getWorktreeRegistryPath(root);
                    const wrongCheckout =
                        scenario === "wrong_checkout_id"
                            ? {
                                  primary: await fsReadFile(primaryPlanPath),
                                  execution: await fsReadFile(executionPlanPath),
                                  registry: await fsReadFile(registryPath),
                                  transcript: manager.getEntries().length,
                              }
                            : undefined;
                    if (wrongCheckout) {
                        assertEquals(
                            parsePlanFrontMatter(wrongCheckout.primary.toString()).attrs.planId,
                            "execution-plan",
                        );
                        const attrs = parsePlanFrontMatter(wrongCheckout.execution.toString()).attrs;
                        assertEquals(attrs.planId, "different-plan");
                        assertEquals(attrs.status, "in_progress");
                        assertEquals(attrs.executionAgent, "engineer");
                    }
                    const entriesBeforeRestore = manager.getEntries().length;
                    const executeRecoveredDeviation =
                        scenario === "matching" || scenario === "implemented" || scenario === "legacy_pair";
                    if (scenario === "legacy_pair") {
                        await restoreExecutionWorkflow(session, { persist: false });
                        assertEquals(session.getActiveExecutionWorkflow()?.pairCheckpointCount, 7);
                        assertEquals(
                            resolvePersistedExecutionRootConfiguration(session)?.usePairCheckpointTool,
                            undefined,
                        );
                        assertEquals(manager.getEntries().length, entriesBeforeRestore);
                    }
                    await restoreExecutionWorkflow(session);
                    const rootConfiguration = resolvePersistedExecutionRootConfiguration(session);
                    if (scenario === "legacy_pair") {
                        assertEquals(session.getActiveExecutionWorkflow()?.pairCheckpointCount, 7);
                        assertEquals(session.getActiveExecutionWorkflow()?.collaborationStyle, "autonomous");
                        assertEquals(session.getActiveExecutionWorkflow()?.triageMeta.status, "in_progress");
                        assertEquals(rootConfiguration?.projectStateContext.includes("switch_to_autonomous"), true);
                    } else if (scenario === "legacy_pair_stop") {
                        assertEquals(session.getActiveExecutionWorkflow()?.pairPauseReason, "stop");
                        assertEquals(session.getActiveExecutionWorkflow()?.pairStopRequested, true);
                        assertEquals(rootConfiguration?.usePairCheckpointTool, true);
                    } else if (scenario.startsWith("legacy_pair")) {
                        assertEquals(rootConfiguration, null);
                        assertEquals(session.getActiveExecutionWorkflow(), null);
                        assertEquals(manager.getEntries().length, entriesBeforeRestore);
                        if (scenario !== "legacy_pair_cleared") {
                            assertEquals(readCurrentPairCheckpoint(session)?.report.checkpointId, "legacy-checkpoint");
                        }
                    }
                    const entriesBeforeResume = manager.getEntries().length;
                    await restoreExecutionWorkflow(session);
                    assertEquals(
                        manager.getEntries().length,
                        entriesBeforeResume,
                        "Repeated restoration must not append state.",
                    );
                    const result = await createPlanDeviationTool({ hostedSession: session }).execute(
                        "recovered-deviation",
                        {
                            supersededRequirement: "Original requirement",
                            replacementRequirement: "Confirmed replacement",
                        },
                        undefined,
                        undefined,
                        {} as DeviationContext,
                    );
                    assertEquals(result.details.decision, executeRecoveredDeviation ? "recorded" : "inactive");
                    if (wrongCheckout) {
                        assertEquals(session.getActiveExecutionWorkflow(), null);
                        assertEquals(manager.getEntries().length, wrongCheckout.transcript);
                        assertEquals(await fsReadFile(primaryPlanPath), wrongCheckout.primary);
                        assertEquals(await fsReadFile(executionPlanPath), wrongCheckout.execution);
                        assertEquals(await fsReadFile(registryPath), wrongCheckout.registry);
                    }
                    assertEquals(
                        (await checkoutPlanDocuments.open(root).load("feature"))?.attrs.planDeviations?.length || 0,
                        0,
                    );
                    if (scenario !== "missing_checkout") {
                        assertEquals(
                            (scenario === "unattached_checkout" || scenario === "legacy_pair_unattached"
                                ? parsePlanFrontMatter(await fsReadFile(`${checkout}/docs/plans/feature.md`, "utf8"))
                                      .attrs
                                : (await checkoutPlanDocuments.open(checkout).load("feature"))?.attrs
                            )?.planDeviations?.length || 0,
                            executeRecoveredDeviation ? 1 : 0,
                        );
                    }
                });
            } finally {
                await fsRm(root, { recursive: true });
                await fsRm(checkout, { recursive: true }).catch(() => {});
            }
        });
    });
}

test("legacy Pair recovery verifies the deliberate in-place attempt and directory", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pair-in-place-")));
    try {
        await withRetainedPlanFixture(root, async () => {
            const planId = "execution-plan";
            const attemptId = "in-place-attempt";
            await seedPlan(root, "feature", "# In-place requirement", {
                classification: "PLANNED_CHANGE",
                status: "in_progress",
                planId,
                executionAgent: "engineer",
                executionMode: "non_git_in_place",
                inPlaceAttemptId: attemptId,
            });
            for (const savedAttemptId of [attemptId, "previous-in-place-attempt"]) {
                const manager = SessionManager.inMemory(root);
                manager.appendCustomEntry("runwield.active_agent", { agentName: "engineer" });
                appendLegacyPairReport(
                    manager,
                    {
                        planName: "feature",
                        triageMeta: { planId },
                        executionAgent: "engineer",
                        executionStarted: true,
                        executionCwd: root,
                        projectRoot: root,
                        executionMode: "non_git_in_place",
                        nonGitInPlace: true,
                        inPlaceAttemptId: savedAttemptId,
                        collaborationStyle: "pair",
                        collaborationRecommendation: "pair",
                    },
                    `in-place:${savedAttemptId}`,
                );
                const session = new HostedSession({ cwd: root, sessionManager: manager });
                try {
                    await restoreExecutionWorkflow(session);
                    const configuration = resolvePersistedExecutionRootConfiguration(session);
                    if (savedAttemptId === attemptId) {
                        assertEquals(session.getActiveExecutionWorkflow()?.inPlaceAttemptId, attemptId);
                        assertEquals(session.getActiveExecutionWorkflow()?.pairCheckpointCount, 7);
                        assertEquals(configuration?.cwd, root);
                        assertEquals(configuration?.agentName, "plan-engineer");
                        assertEquals(configuration?.usePairCheckpointTool, true);
                    } else {
                        assertEquals(session.getActiveExecutionWorkflow(), null);
                        assertEquals(configuration, null);
                        assertEquals(readCurrentPairCheckpoint(session)?.report.checkpointId, "legacy-checkpoint");
                    }
                } finally {
                    await session.dispose();
                }
            }
        });
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("a reopened typed Session uses Pair assent only for its active Plan, attempt, and checkout", async () => {
    const root = await repository.checkout();
    const activePath = `${root}-active`;
    const oldPath = `${root}-old`;
    const aliasPath = `${root}-alias`;
    const sessions = join(root, "sessions");
    try {
        await git(root, ["worktree", "add", "-b", "active", activePath]);
        await git(root, ["worktree", "add", "-b", "old", oldPath]);
        await symlink(activePath, aliasPath, "dir");
        const workflow: ActiveExecutionWorkflow = {
            planName: "pair-plan",
            triageMeta: { planId: "pair-plan-id", classification: "PLANNED_CHANGE" },
            executionAgent: "engineer",
            executionStarted: true,
            executionCwd: activePath,
            worktreeId: "same-attempt",
            executionMode: "worktree",
            collaborationStyle: "pair",
        };
        const aliased = { ...workflow, executionCwd: aliasPath };
        const legacy = { ...workflow, worktreeId: undefined, executionAttemptStartedAtMs: 1234 };
        const baselineTree = await git(activePath, ["rev-parse", "HEAD^{tree}"]);
        const legacyTree = { ...workflow, worktreeId: undefined, baselineTree };
        const currentWithFacts = { ...workflow, baselineTree, executionAttemptStartedAtMs: 1234 };
        const reportWithFacts = { ...currentWithFacts, executionCwd: aliasPath };
        const conflictingFacts = [
            { field: "attempt ID", value: { worktreeId: "prior-attempt" }, key: "worktree:prior-attempt" },
            { field: "start time", value: { executionAttemptStartedAtMs: 9999 } },
            { field: "baseline tree", value: { baselineTree: "prior-tree" } },
        ];
        const noIdentity = {
            ...aliased,
            triageMeta: { classification: "PLANNED_CHANGE" as const },
            worktreeId: undefined,
        };
        const inPlace: ActiveExecutionWorkflow = {
            ...workflow,
            executionCwd: root,
            executionMode: "non_git_in_place",
            worktreeId: undefined,
            inPlaceAttemptId: "in-place-actual",
        };
        const cases: SavedPairCase[] = [
            ...conflictingFacts.flatMap<SavedPairCase>(({ field, value, key }) => [
                {
                    label: `the report declares a different ${field}`,
                    active: currentWithFacts,
                    saved: { ...reportWithFacts, ...value },
                    key,
                },
                {
                    label: `the decision declares a different ${field}`,
                    active: currentWithFacts,
                    saved: reportWithFacts,
                    decision: { ...reportWithFacts, ...value },
                    decisionKey: key,
                    shown: true,
                },
                {
                    label: `the active owner declares a different ${field}`,
                    active: { ...currentWithFacts, ...value },
                    saved: reportWithFacts,
                },
            ]),
            { label: "checkout alias", active: workflow, saved: aliased, shown: true, assent: true },
            { label: "different checkout", active: workflow, saved: { ...aliased, executionCwd: oldPath } },
            { label: "missing checkout", active: workflow, saved: { ...aliased, executionCwd: undefined } },
            {
                label: "different decision checkout",
                active: workflow,
                saved: aliased,
                decision: { ...aliased, executionCwd: oldPath },
                shown: true,
            },
            { label: "missing Plan and attempt identity", active: workflow, saved: noIdentity, key: "" },
            { label: "both have empty keys", active: noIdentity, saved: noIdentity, key: "" },
            {
                label: "reused Plan name and path",
                active: workflow,
                saved: { ...aliased, worktreeId: "prior-attempt" },
                key: "worktree:prior-attempt",
            },
            { label: "durable legacy Git key", active: workflow, saved: noIdentity, shown: true, assent: true },
            {
                label: "legacy start key supplies the missing timestamp",
                active: legacy,
                saved: { ...legacy, executionCwd: aliasPath, executionAttemptStartedAtMs: undefined },
                key: "started:1234",
                shown: true,
                assent: true,
            },
            {
                label: "report start key contradicts its saved timestamp",
                active: legacy,
                saved: { ...legacy, executionAttemptStartedAtMs: 9999 },
                key: "started:1234",
            },
            {
                label: "decision start key contradicts its saved timestamp",
                active: legacy,
                saved: legacy,
                decision: { ...legacy, executionAttemptStartedAtMs: 9999 },
                key: "started:1234",
                shown: true,
            },
            {
                label: "legacy tree key supplies the missing baseline",
                active: legacyTree,
                saved: { ...legacyTree, executionCwd: aliasPath, baselineTree: undefined },
                key: `tree:${baselineTree}`,
                shown: true,
                assent: true,
            },
            {
                label: "the same name, checkout, and tree without a saved or active Plan ID",
                active: { ...legacyTree, triageMeta: noIdentity.triageMeta },
                saved: { ...noIdentity, baselineTree: undefined },
                key: `tree:${baselineTree}`,
            },
            {
                label: "a matching legacy report does not authorize a decision missing its Plan ID",
                active: legacyTree,
                saved: { ...legacyTree, baselineTree: undefined },
                decision: noIdentity,
                key: `tree:${baselineTree}`,
                shown: true,
            },
            {
                label: "the same name, checkout, and start time without a saved or active Plan ID",
                active: { ...legacy, triageMeta: noIdentity.triageMeta },
                saved: noIdentity,
                key: "started:1234",
            },
            {
                label: "report tree key contradicts its saved baseline",
                active: legacyTree,
                saved: { ...legacyTree, baselineTree: "prior-tree" },
                key: `tree:${baselineTree}`,
            },
            {
                label: "decision tree key contradicts its saved baseline",
                active: legacyTree,
                saved: legacyTree,
                decision: { ...legacyTree, baselineTree: "prior-tree" },
                key: `tree:${baselineTree}`,
                shown: true,
            },
            {
                label: "report start key contradicts the active timestamp despite a matching durable attempt",
                active: { ...workflow, executionAttemptStartedAtMs: 9999 },
                saved: { ...aliased, executionAttemptStartedAtMs: 1234 },
                key: "started:1234",
            },
            {
                label: "decision tree key contradicts the active baseline despite a matching durable attempt",
                active: { ...workflow, baselineTree: "prior-tree" },
                saved: aliased,
                decision: { ...aliased, baselineTree },
                decisionKey: `tree:${baselineTree}`,
                shown: true,
            },
            {
                label: "report and decision start keys identify different timestamps despite a matching durable attempt",
                active: workflow,
                saved: aliased,
                key: "started:1234",
                decisionKey: "started:9999",
                shown: true,
            },
            {
                label: "report and decision tree keys disagree when both payloads omit the baseline",
                active: workflow,
                saved: aliased,
                key: `tree:${baselineTree}`,
                decisionKey: "tree:prior-tree",
                shown: true,
            },
            {
                label: "legacy providers can agree on the baseline while choosing different key kinds",
                active: legacyTree,
                saved: { ...legacyTree, executionAttemptStartedAtMs: 1234 },
                key: "started:1234",
                decisionKey: `tree:${baselineTree}`,
                shown: true,
                assent: true,
            },
            {
                label: "report journal identifies a different attempt from its payload",
                active: workflow,
                saved: aliased,
                key: "worktree:prior-attempt",
            },
            {
                label: "decision journal identifies a different attempt from its payload",
                active: workflow,
                saved: aliased,
                decisionKey: "worktree:prior-attempt",
                shown: true,
            },
            {
                label: "report payload supplies conflicting attempt identities",
                active: workflow,
                saved: { ...aliased, packageAttemptId: "prior-attempt" },
            },
            {
                label: "report omitted its Plan ID and decision names another Plan",
                active: workflow,
                saved: noIdentity,
                decision: { ...aliased, triageMeta: { ...aliased.triageMeta, planId: "different-plan-id" } },
                shown: true,
            },
            {
                label: "durable legacy in-place key",
                active: inPlace,
                saved: { ...inPlace, inPlaceAttemptId: undefined },
                key: "in-place:in-place-actual",
                shown: true,
                assent: true,
            },
            { label: "explicitly cleared", active: null, saved: aliased },
        ];
        for (const scenario of cases) {
            const manager = SessionManager.create(root, sessions);
            manager.appendMessage({ role: "user", timestamp: Date.now(), content: [{ type: "text", text: "Start." }] });
            manager.appendMessage(fauxAssistantMessage(fauxText("Ready.")));
            const key = scenario.key ?? "worktree:same-attempt";
            appendLegacyPairReport(manager, scenario.saved, key, true);
            manager.appendCustomEntry("runwield.pair_checkpoint", {
                version: 1,
                state: "resolved",
                checkpointId: "legacy-checkpoint",
                timestampMs: Date.now(),
                workflowAttemptKey: scenario.decisionKey ?? key,
                workflow: scenario.decision ?? scenario.saved,
                decision: "continue",
                userTurn: {
                    runtimeTurnId: "decision-turn",
                    requestId: "decision-request",
                    attemptId: "decision-attempt",
                    dispatchKind: "interactive",
                    promptMode: "original",
                },
            });
            appendExecutionWorkflowSnapshot(manager, scenario.active);
            const file = manager.getSessionFile();
            if (!file) throw new Error("Expected saved Session transcript.");
            const before = await fsReadFile(file);
            const session = new HostedSession({ cwd: root, sessionManager: SessionManager.open(file, sessions, root) });
            try {
                await restoreExecutionWorkflow(session);
                const configuration = resolvePersistedExecutionRootConfiguration(session);
                assertEquals(
                    Boolean(configuration?.projectStateContext.includes("Legacy checkpoint")),
                    Boolean(scenario.shown),
                    scenario.label,
                );
                assertEquals(session.getActiveExecutionWorkflow()?.executionCwd, scenario.active?.executionCwd);
                assertEquals(
                    hasFinalPairAssent(session, scenario.active ?? workflow),
                    Boolean(scenario.assent),
                    scenario.label,
                );
                if (!scenario.assent) assertEquals(hasFinalPairAssent(session, scenario.saved), false, scenario.label);
                assertEquals(await fsReadFile(file), before);
            } finally {
                await session.dispose();
            }
        }
    } finally {
        for (const path of [root, activePath, oldPath, aliasPath]) await fsRm(path, { recursive: true, force: true });
    }
});

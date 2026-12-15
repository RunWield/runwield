/**
 * Golden concurrent Plan workflow coverage.
 */

import type { GoldenPlanMetadata } from "../testing/scenario-plans.ts";
import type { PlanState } from "@runwield/plan-store";
import { ok as assert } from "node:assert/strict";
import { lstat } from "node:fs/promises";
import { assertEventIncludes } from "../testing/scenario-runner.ts";
import type { GoldenScriptTurn } from "../testing/scenario-actor.ts";
import type { captureGoldenDeliveryEvidence } from "../testing/published-plan-fixture.ts";
import { assertsGoldenCoverage } from "../testing/portfolio-assertions.ts";

interface CapturedPlan {
    name?: string;
    attrs?: { status?: string; planId?: string } | null;
}

interface RegistryEntry {
    status?: string;
    planName?: string;
    planId?: string;
    createdAt?: string;
    path?: string;
}

interface CapturedProjectState {
    plans?: CapturedPlan[];
    registryEntries?: RegistryEntry[];
    nonTerminalRegistryEntries?: RegistryEntry[];
}

interface GitState {
    trackedFiles?: string;
    status?: string;
}

interface PublishedPlan {
    remoteTree?: string;
    remotePlanStatus?: string;
    remotePlanAttrs?: GoldenPlanMetadata;
    controllerState?: PlanState | null;
    deliveredText?: string;
    validatedCommitPublished?: boolean;
    deliveryEvidence?: Awaited<ReturnType<typeof captureGoldenDeliveryEvidence>>;
    registeredWorktrees?: string[];
    worktreeBranchExists?: boolean;
}

interface GoldenScenarioResult {
    name: string;
    state: Record<string, unknown> & {
        projectState?: CapturedProjectState;
        concurrentActiveProjectState?: CapturedProjectState;
        concurrentScreens?: Record<string, unknown>;
        gitState?: GitState;
        publishedA?: PublishedPlan;
        publishedB?: PublishedPlan;
    };
    screenText: string;
    events: string[];
    actor: { consumed: string[]; remaining: string[] };
    artifactDir: string | null;
}

function plans(result: GoldenScenarioResult): CapturedPlan[] {
    return result.state.projectState?.plans || [];
}

function reviewTurns(planName: string, artifact: string, firstTurn: number): GoldenScriptTurn[] {
    const revalidating = firstTurn > 1;
    const label = revalidating ? "revalidates" : "approves";
    return [
        {
            id: `reviewer-${label}-${planName}-lists-diff`,
            agent: "reviewer",
            phase: "semantic_review",
            planName,
            ordinal: firstTurn,
            optional: revalidating,
            requiredTools: ["review_diff"],
            toolCalls: [{ name: "review_diff", arguments: { command: "list", scope: "full" } }],
        },
        {
            id: `reviewer-${label}-${planName}-inspects-diff`,
            agent: "reviewer",
            phase: "semantic_review",
            planName,
            ordinal: firstTurn + 1,
            optional: revalidating,
            requiredTools: ["review_diff"],
            toolCallsFromTranscript(messages) {
                const result = messages.findLast(
                    (message) => message.role === "toolResult" && message.toolName === "review_diff",
                );
                assert(result?.role === "toolResult" && !result.isError, `Could not list the diff for ${planName}`);
                const listing = result.content.find((block) => block.type === "text")?.text ?? "";
                const paths = [...listing.matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1]);
                assert(paths.includes(artifact), `Expected ${artifact} in the review diff for ${planName}`);
                return paths.map((path) => ({
                    name: "review_diff",
                    arguments: { command: "show", scope: "full", path },
                }));
            },
        },
        {
            id: `reviewer-${label}-${planName}`,
            agent: "reviewer",
            phase: "semantic_review",
            planName,
            ordinal: firstTurn + 2,
            optional: revalidating,
            requiredTools: ["review_complete"],
            toolCalls: [{ name: "review_complete", arguments: { approved: true, feedback: `Reviewed ${planName}.` } }],
        },
    ];
}

export const concurrentPlansIdentityScenario = {
    // Both Plans deliver to the same target; human policy gates have dedicated journeys.
    globalSettings: {
        defaultProvider: "golden",
        defaultModel: "faux",
        codereview: "none",
        plans: { autoMergeIntoTargetBranch: true },
    },
    name: "project-two-plans-preserve-identity-and-drain-registry",
    composedTui: true,
    initialAgentName: "engineer",
    terminal: { columns: 100, rows: 30 },
    timeoutMs: 240000,
    coverage: ["workflow:concurrent-plans"],
    committedProjectFiles: [
        { path: ".wld/settings.json", text: `${JSON.stringify({ verification_command: "true" }, null, 4)}\n` },
    ],
    initialPlans: [
        {
            planName: "concurrent-a",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Concurrent A\naffectedPaths: []\nstatus: ready_for_work\n---\n# Concurrent A\n",
        },
        {
            planName: "concurrent-b",
            text: "---\nclassification: PLANNED_CHANGE\ncomplexity: LOW\nsummary: Concurrent B\naffectedPaths: []\nstatus: ready_for_work\n---\n# Concurrent B\n",
        },
    ],
    scriptedInteractions: [
        { type: "select", promptIncludes: "Work on concurrent-", value: "execute" },
        { type: "select", promptIncludes: "Work on concurrent-", value: "execute" },
    ],
    script: [
        {
            id: "engineer-starts-concurrent-a",
            agent: "engineer",
            phase: "engineer",
            planName: "concurrent-a",
            ordinal: 1,
            requiredTools: ["bash", "task_completed"],
            thinking: "Implement Plan A in its own execution worktree while Plan B starts in another TUI session.",
            toolCalls: [
                { name: "bash", arguments: { command: "printf alpha > golden-concurrent-a.txt; sleep 10" } },
                { name: "task_completed", arguments: { message: "- Implemented concurrent Plan A." } },
            ],
        },
        {
            id: "engineer-starts-concurrent-b",
            agent: "engineer",
            phase: "engineer",
            planName: "concurrent-b",
            ordinal: 1,
            requiredTools: ["bash", "task_completed"],
            thinking: "Implement Plan B in its own execution worktree while Plan A is still running.",
            toolCalls: [
                { name: "bash", arguments: { command: "printf beta > golden-concurrent-b.txt; sleep 1" } },
                { name: "task_completed", arguments: { message: "- Implemented concurrent Plan B." } },
            ],
        },
        {
            id: "engineer-closes-concurrent-b",
            agent: "engineer",
            phase: "engineer",
            planName: "concurrent-b",
            ordinal: 2,
            text: "Plan B awaits validation.",
        },
        {
            id: "engineer-closes-concurrent-a",
            agent: "engineer",
            phase: "engineer",
            planName: "concurrent-a",
            ordinal: 2,
            text: "Plan A awaits validation.",
        },
        ...[1, 2].map((ordinal): GoldenScriptTurn => ({
            id: `recorder-documents-concurrent-delivery-${ordinal}`,
            agent: "recorder",
            phase: "work_record",
            ordinal,
            toolCalls: [
                {
                    name: "work_record_completed",
                    arguments: {
                        title: `Concurrent Plan Work Record ${ordinal}`,
                        summary: "Recorded the supplied delivery evidence for the completed Plan.",
                    },
                },
            ],
        })),
        ...reviewTurns("concurrent-a", "golden-concurrent-a.txt", 1),
        ...reviewTurns("concurrent-b", "golden-concurrent-b.txt", 1),
        // Permit the real recovery path if a candidate changes. The deterministic
        // source-drift cases in publication-revalidation.test.ts cover that policy.
        ...reviewTurns("concurrent-a", "golden-concurrent-a.txt", 4),
        ...reviewTurns("concurrent-b", "golden-concurrent-b.txt", 4),
    ],
    actions: [
        { type: "type", text: "/load-plan concurrent-a" },
        { type: "enter" },
        { type: "enter" },
        { type: "waitForEvent", event: "runtime:tool:start:bash", timeoutMs: 30000 },
        { type: "startConcurrentSession", name: "plan-b", initialAgentName: "engineer" },
        { type: "sleep", ms: 500 },
        { type: "concurrentType", name: "plan-b", text: "/load-plan concurrent-b" },
        { type: "concurrentEnter", name: "plan-b" },
        { type: "concurrentEnter", name: "plan-b" },
        // This wait includes worktree preparation and the managed execution-segment handoff.
        { type: "waitForEvent", event: "concurrent:plan-b:runtime:tool:start:bash", timeoutMs: 60000 },
        { type: "sleep", ms: 1000 },
        {
            type: "captureProjectState",
            planNames: ["concurrent-a", "concurrent-b"],
            key: "concurrentActiveProjectState",
        },
        // Observe completed validation before waiting for publication; the child still has one 240-second deadline.
        { type: "waitForPlanStatus", planName: "concurrent-a", statuses: ["reviewed", "verified"], timeoutMs: 120000 },
        { type: "waitForPlanStatus", planName: "concurrent-a", statuses: ["verified"], timeoutMs: 120000 },
        { type: "waitForPlanStatus", planName: "concurrent-b", statuses: ["verified"], timeoutMs: 120000 },
        { type: "waitForConcurrentIdle", name: "plan-b", timeoutMs: 120000 },
        { type: "waitForIdle", timeoutMs: 120000 },
        { type: "captureConcurrentScreens" },
        { type: "captureGitState", paths: ["golden-concurrent-a.txt", "golden-concurrent-b.txt"] },
        {
            type: "capturePublicationState",
            planName: "concurrent-a",
            deliveredPath: "golden-concurrent-a.txt",
            key: "publishedA",
            includeDeliveryEvidence: true,
        },
        {
            type: "capturePublicationState",
            planName: "concurrent-b",
            deliveredPath: "golden-concurrent-b.txt",
            key: "publishedB",
            includeDeliveryEvidence: true,
        },
        { type: "captureProjectState", planNames: ["concurrent-a", "concurrent-b"] },
    ],
    assertions: [
        assertsGoldenCoverage("workflow:concurrent-plans", async (result: GoldenScenarioResult) => {
            assertEventIncludes(result, "terminal:type:/load-plan concurrent-a");
            assertEventIncludes(result, "concurrent:plan-b:terminal:type:/load-plan concurrent-b");
            assertEventIncludes(result, "runtime:tool:start:bash");
            assertEventIncludes(result, "concurrent:plan-b:runtime:tool:start:bash");
            assertEventIncludes(result, "runtime:completion:review-accepted");
            assertEventIncludes(result, "concurrent:plan-b:runtime:completion:review-accepted");
            const registryEntries = result.state.concurrentActiveProjectState?.registryEntries || [];
            assert(
                registryEntries.length >= 1,
                `Expected auditable registry attempt for Plan A; got ${JSON.stringify(registryEntries)}`,
            );
            const registryPlanNames = registryEntries.map((entry) => entry.planName);
            assert(
                registryPlanNames.includes("concurrent-a") && registryPlanNames.includes("concurrent-b"),
                `Expected active registry attempts for both Plans; got ${registryPlanNames.join(", ")}`,
            );
            const active = result.state.concurrentActiveProjectState?.plans;
            const a = active?.find(plan => plan.name === "concurrent-a")?.attrs?.planId;
            const b = active?.find(plan => plan.name === "concurrent-b")?.attrs?.planId;
            assert(a && b && a !== b, "Each saved Plan needs a distinct ID.");
            for (const entry of registryEntries) {
                if (entry.planName === "concurrent-a") {
                    assert(entry.planId === a, `Plan A registry identity drifted: ${entry.planId}`);
                }
                if (entry.planName === "concurrent-b") {
                    assert(entry.planId === b, `Plan B registry identity drifted: ${entry.planId}`);
                }
            }
            const executionPaths = registryEntries.map((entry) => entry.path);
            assert(
                executionPaths.length === 2 && executionPaths.every(Boolean) && new Set(executionPaths).size === 2,
                "Expected separate execution worktree paths for the two Plans",
            );
            const captured = plans(result);
            const first = captured.find((entry) => entry.name === "concurrent-a")?.attrs;
            const second = captured.find((entry) => entry.name === "concurrent-b")?.attrs;
            assert(first?.status === "verified", `Expected concurrent-a delivery to verify; got ${first?.status}`);
            assert(second?.status === "verified", `Expected concurrent-b delivery to verify; got ${second?.status}`);
            assert(first?.planId === a, `Unexpected concurrent-a planId ${first?.planId}`);
            assert(second?.planId === b, `Unexpected concurrent-b planId ${second?.planId}`);
            const remoteTree = String(result.state.publishedB?.remoteTree || "");
            assert(
                remoteTree.includes("golden-concurrent-a.txt") && remoteTree.includes("golden-concurrent-b.txt"),
                `Expected both delivery artifacts upstream; got ${remoteTree}`,
            );
            const validatedCommits = new Set<string>();
            const workRecordIds = new Set<string>();
            for (const [published, planId, contents] of [
                [result.state.publishedA, a, "alpha"],
                [result.state.publishedB, b, "beta"],
            ] as const) {
                assert(published?.remotePlanStatus === "verified", `Expected ${planId} verified upstream`);
                assert(published.remotePlanAttrs?.planId === planId, `Expected the published Plan ID to be ${planId}`);
                assert(published.deliveredText === contents, `Expected ${planId} to deliver ${contents}`);
                assert(published.validatedCommitPublished, `Expected ${planId}'s validated commit upstream`);
                const validatedCommit = published.remotePlanAttrs.validatedCommit;
                const stamp = published.remotePlanAttrs.deliveryEvidence;
                const receipt = published.controllerState?.publication;
                assert(
                    validatedCommit && stamp?.mode === "worktree_merge",
                    `Expected a Git delivery attestation for ${planId}`,
                );
                assert(
                    stamp.executionCommit === validatedCommit && stamp.targetBranch === "main",
                    `Expected ${planId}'s attestation to name its validated commit and target`,
                );
                assert(
                    receipt?.status === "published" && receipt.landingBranch === "main",
                    `Expected ${planId}'s saved receipt for its validated commit and target`,
                );
                validatedCommits.add(validatedCommit);
                const evidence = published.deliveryEvidence;
                assert(
                    evidence?.validatedArtifact === contents,
                    `Expected ${contents} in ${planId}'s validated commit`,
                );
                workRecordIds.add(evidence.workRecord.id);
                assert(
                    evidence.workRecord.planIds.includes(published.remotePlanAttrs.planId || ""),
                    `Expected ${planId}'s Work Record to link to the saved Plan`,
                );
            }
            assert(validatedCommits.size === 2, "Expected a separate validated commit for each Plan");
            assert(workRecordIds.size === 2, "Expected separate published Work Records");
            assert(result.state.publishedA?.worktreeBranchExists && result.state.publishedB?.worktreeBranchExists);
            for (const { path, planId } of registryEntries) {
                assert(path && (await lstat(path)).isDirectory());
                const saved = result.state.projectState?.registryEntries?.find(entry => entry.planId === planId);
                assert(saved?.path === path && saved.status === "completed", "Keep each completed checkout with its Plan.");
            }
            assert(
                !String(result.state.gitState?.trackedFiles || "").trim(),
                "Expected publication to leave the primary checkout untouched.",
            );
            assert(result.state.projectState?.nonTerminalRegistryEntries?.length === 0, "Neither Plan should remain active.");
        }),
    ],
};

export const concurrentWorkflowScenarios = [concurrentPlansIdentityScenario];

import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import { ensurePlanIdentity } from "@runwield/plans/checkout-plan-identity";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../plans/testing/retained-plan-fixture.ts";
import type { TriageMeta } from "@runwield/workflow/state";
import type { SessionRuntimeEvent } from "@runwield/session-runtime/events";
import { hostname } from "node:os";
import { test } from "node:test";
import { lstatSync } from "node:fs";
import fs from "node:fs/promises";
import {
    chmod as fsChmod,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rm as fsRm,
    utimes as fsUtimes,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import process from "node:process";
import { assertEquals, assertExists, assertRejects, assertStringIncludes } from "../../assertions.ts";

import { setCustomSetting } from "@runwield/pi-ai/settings";
import { parsePlanFrontMatter } from "@runwield/plans/format";

import { defineGitFixture, git } from "../../git-test-fixture.ts";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { enterProjectRuntime, resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { readCheckoutWorktree, readCheckoutWorktreeForPlan } from "@runwield/project-runtime/retained-worktrees";
import { createWorkRecordMnemotecaFixture } from "../work-records/test-fixtures/mnemoteca-port.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import { removeWorktreeGitArtifacts } from "@runwield/project-runtime/test-fixtures";
import { getRunWieldRuntimeDir } from "@runwield/project-runtime/legacy-paths";
import { createTestWorktreeAttempt, makeRepo } from "../project-runtime/testing/worktree-test-helpers.ts";
import { createEngineValidationArgs } from "@runwield/session-runtime/host/validation";
import { resolvePhaseContext } from "@runwield/workflow/validation-context";
import { runPublicationPhase } from "@runwield/workflow/validation-publication";
import { continueWorkflowValidation } from "@runwield/session-runtime/host/validation";
import { openPublication, PUBLICATION_REVALIDATION_MESSAGE } from "@runwield/workflow/publication-runtime";
import { createValidationProgress } from "@runwield/workflow/state";
import { sessionValidationFeedback } from "@runwield/session-runtime/validation-feedback";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import {
    attachRecorder,
    makeRecordedSession,
    makeUi,
    makeValidationProjectRoot,
    NO_ISOLATED_AGENT_PORT,
    runValidationLoop,
    runValidationPhase,
} from "./validation-test-helpers.ts";

const footerExecutionRepo = defineGitFixture((repoPath) =>
    withRetainedPlanFixture(repoPath, async () => {
        await seedPlan(repoPath, "footer-plan", "# footer-plan\n\nvalidation fixture\n", {
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            status: "ready_for_work",
            summary: "validation fixture",
            affectedPaths: [],
        });
        await ensurePlanIdentity(repoPath, "footer-plan");
        await git(repoPath, ["add", "."]);
        await git(repoPath, ["commit", "-m", "fixture base"]);
    }),
);

function makeValidationUi() {
    const uiAPI = makeUi();
    return { uiAPI, hostedSession: makeRecordedSession("validation-core-test", uiAPI) };
}

type LifecycleStatus = "implemented" | "validated_ci" | "reviewed";

async function makeLifecycleRun(status: LifecycleStatus, attrs: TriageMeta = {}) {
    const projectRoot = await makeValidationProjectRoot("p", {
        classification: "QUICK_FIX",
        status,
        ...attrs,
    });
    const { hostedSession } = makeValidationUi();
    const triageMeta: TriageMeta = { classification: "QUICK_FIX", status, ...attrs };
    hostedSession.setWorkflowExecutionContext({
        planName: "p",
        triageMeta,
    });
    hostedSession.setActiveExecutionWorkflow({
        planName: "p",
        triageMeta,
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });
    return { projectRoot, hostedSession };
}

const publicationReviewDecisions = ["approved", "skipped", "not_required"] satisfies NonNullable<
    TriageMeta["humanReviewDecision"]
>[];
for (const decision of publicationReviewDecisions) {
    test(`publication clears the repair Agent after Code Review is ${decision}`, async () => {
        const { hostedSession, projectRoot } = await makeLifecycleRun("reviewed", {
            humanReviewMode: decision === "not_required" ? "none" : "ask",
            humanReviewDecision: decision,
        });
        hostedSession.setRootAgentName("reviewer-feedback-engineer");
        hostedSession.resetAgentInfoStack("Validation Repair Engineer", "", "", "reviewer-feedback-engineer");
        const events: SessionRuntimeEvent[] = [];
        hostedSession.setEventSink((event: SessionRuntimeEvent) => {
            if (event.type === "system_status") {
                assertEquals(hostedSession.getRootAgentName(), null);
                assertEquals(hostedSession.getActiveAgentInfo(), null);
            }
            events.push(event);
        });
        try {
            const result = await runValidationPhase({
                hostedSession,
                planName: "p",
                planContent: "# p",
                triageMeta: { classification: "QUICK_FIX", status: "reviewed", humanReviewDecision: decision },
                git: createGitPort(),
                localCI: { run: () => Promise.reject(new Error("Unexpected CI")) },
                workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                semanticReviewPort: NO_ISOLATED_AGENT_PORT,
            });
            assertEquals(result.kind, "verified");
            assertEquals(hostedSession.getRootAgentName(), null);
            assertEquals(hostedSession.getActiveAgentInfo(), null);
            const cleared = events.find((event) => event.type === "agent_changed" && event.agentName === "");
            assertEquals(cleared?.type, "agent_changed");
            if (cleared?.type === "agent_changed") assertEquals(cleared.busyLines, []);
        } finally {
            hostedSession.dispose();
            await fsRm(projectRoot, { recursive: true });
        }
    });
}

async function makePlannedReviewWorktree() {
    const projectRoot = await makeRepo();
    return await withRetainedPlanFixture(projectRoot, async () => {
        await setCustomSetting("codereview", "none", "project", projectRoot);
        await seedPlan(projectRoot, "p", "# p\n\nvalidation fixture\n", {
            planId: "test:p",
            classification: "PLANNED_CHANGE",
            status: "validated_ci",
            summary: "validation fixture",
            affectedPaths: [],
        });
        await git(projectRoot, ["add", "."]);
        await git(projectRoot, ["commit", "-m", "add validation plan"]);

        const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-validation-worktree-"));
        const worktree = await createTestWorktreeAttempt({
            projectRoot,
            planName: "p",
            worktreeRoot,
        });
        const uiAPI = makeUi();
        const hostedSession = attachRecorder(
            new HostedSession({ id: "validation-worktree-test", cwd: projectRoot }),
            uiAPI,
        );
        hostedSession.setActiveExecutionWorkflow({
            planName: "p",
            triageMeta: { classification: "PLANNED_CHANGE", status: "validated_ci" },
            executionAgent: "engineer",
            projectRoot,
            executionCwd: worktree.path,
            executionMode: "worktree",
            baselineTree: worktree.baseTree,
            worktreeId: worktree.id,
            worktreeBranch: worktree.branch,
            worktreeBaseBranch: worktree.baseBranch,
        });
        return {
            projectRoot,
            worktree,
            executionCwd: worktree.path,
            hostedSession,
            uiAPI,
            cleanup: async () => {
                await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true }).catch(() => {});
                await fsRm(projectRoot, { recursive: true }).catch(() => {});
                await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
            },
        };
    });
}

for (const interruption of ["abandoned catalog lock", "Git commit hook"]) {
    test(
        `publication resumes reviewed work after ${interruption} and presents a pause only once`,
        {
            skip: process.platform === "win32",
        },
        async function () {
            const fixture = await makePlannedReviewWorktree();
            return await withRetainedPlanFixture(fixture.projectRoot, async () => {
                let obstruction = "";
                try {
                    const plan = await checkoutPlanDocuments.open(fixture.executionCwd).load("p");
                    if (!plan) throw new Error("Missing execution Plan");
                    await seedPlan(
                        fixture.executionCwd,
                        "p",
                        plan.body,
                        {
                            ...plan.attrs,
                            status: "reviewed",
                            humanReviewMode: "none",
                            humanReviewDecision: "not_required",
                        },
                        { expectedRevision: plan.revision },
                    );
                    await fsWriteFile(`${fixture.executionCwd}/delivered.txt`, "reviewed implementation\n");
                    const mainBefore = await git(fixture.projectRoot, ["rev-parse", "main"]);
                    if (interruption === "abandoned catalog lock") {
                        obstruction = resolveProjectRuntimeLayout(fixture.projectRoot).selected.planCatalogLockPath;
                        const past = new Date(Date.now() - 60_000);
                        await fsWriteFile(
                            obstruction,
                            JSON.stringify({
                                token: "abandoned-by-live-workspace",
                                pid: process.pid,
                                hostname: hostname(),
                                updatedAtMs: past.getTime(),
                            }),
                        );
                        await fsUtimes(obstruction, past, past);
                    } else {
                        obstruction = `${fixture.projectRoot}/.git/hooks/pre-commit`;
                        await fsWriteFile(obstruction, "#!/bin/sh\necho 'commit hook rejected' >&2\nexit 1\n");
                        await fsChmod(obstruction, 0o755);
                    }
                    sessionValidationFeedback.setProgress(
                        fixture.hostedSession,
                        createValidationProgress({
                            kind: "workflow",
                            outcome: "running",
                            stage: "merge",
                            cycle: 1,
                            maxCycles: 3,
                            checks: {
                                ci: "passed",
                                semanticReview: "passed",
                                humanReview: "skipped",
                                merge: "running",
                            },
                        }),
                    );
                    const result = await continueWorkflowValidation({
                        hostedSession: fixture.hostedSession,
                        planName: "p",
                        planContent: plan.body,
                        triageMeta: { classification: "PLANNED_CHANGE", status: "reviewed" },
                        git: createGitPort(),
                        localCI: { run: () => Promise.reject(new Error("Completed CI must not run again")) },
                        workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
                    });
                    if (interruption === "abandoned catalog lock") {
                        assertEquals(
                            result.kind,
                            "verified",
                            JSON.stringify({
                                result,
                                publication: await openPublication(fixture.projectRoot)
                                    .attempt(fixture.worktree.id)
                                    .load(),
                            }),
                        );
                        assertEquals(
                            await git(fixture.projectRoot, ["show", "main:delivered.txt"]),
                            "reviewed implementation",
                        );
                    } else {
                        assertEquals(result.kind, "paused", JSON.stringify(result));
                        assertStringIncludes(result.reason || "", "Fix the Git hook or commit error");
                        assertEquals(
                            fixture.uiAPI.messages.filter((message: string) => message === result.reason).length,
                            1,
                        );
                        assertEquals(sessionValidationFeedback.getProgress(fixture.hostedSession)?.outcome, "paused");
                        assertEquals(await git(fixture.projectRoot, ["rev-parse", "main"]), mainBefore);
                        assertEquals(
                            (await checkoutPlanDocuments.open(fixture.executionCwd).load("p"))?.attrs.status,
                            "reviewed",
                        );
                        assertEquals(
                            await fsReadFile(`${fixture.executionCwd}/delivered.txt`, "utf8"),
                            "reviewed implementation\n",
                        );
                    }
                } finally {
                    if (obstruction) await fsRm(obstruction).catch(() => {});
                    await fixture.cleanup();
                }
            });
        },
    );
}

for (const malformed of [false, true])
    test(
        malformed
            ? "publication preserves malformed authority errors during sibling cleanup"
            : "publication retries when a legacy checkout arrives as sibling checkouts disappear during registry reads",
        async (t) => {
            const fixture = await makePlannedReviewWorktree();
            return await withRetainedPlanFixture(fixture.projectRoot, async () => {
                const sibling = `${fixture.projectRoot}-sibling`;
                const secondSibling = `${fixture.projectRoot}-sibling-two`;
                const legacyArrival = `${fixture.projectRoot}-legacy-arrival`;
                const lstat = fs.lstat;
                let armed = false;
                let arrived = false;
                let removed = false;
                let secondRemoved = false;
                let nextRead = false;
                try {
                    const plan = await checkoutPlanDocuments.open(fixture.executionCwd).load("p");
                    if (!plan) throw new Error("Missing execution Plan");
                    await seedPlan(
                        fixture.executionCwd,
                        "p",
                        plan.body,
                        {
                            ...plan.attrs,
                            status: "reviewed",
                            humanReviewMode: "none",
                            humanReviewDecision: "not_required",
                        },
                        { expectedRevision: plan.revision },
                    );
                    await fsWriteFile(join(fixture.executionCwd, "delivered.txt"), "reviewed implementation\n");
                    await git(fixture.projectRoot, ["worktree", "add", "-b", "sibling-cleanup", sibling]);
                    await enterProjectRuntime(sibling);
                    await git(fixture.projectRoot, ["worktree", "add", "-b", "sibling-cleanup-two", secondSibling]);
                    const layout = await enterProjectRuntime(secondSibling);
                    const publicationLock = join(
                        resolveProjectRuntimeLayout(fixture.projectRoot).selected.planLocksDir,
                        "p.lock",
                    );
                    const siblingGit = join(await fsRealpath(sibling), ".git");
                    const secondSiblingGit = join(await fsRealpath(secondSibling), ".git");
                    const primaryGit = join(await fsRealpath(fixture.projectRoot), ".git");
                    const record = fixture.hostedSession.getEventSink();
                    fixture.hostedSession.setEventSink((event: SessionRuntimeEvent) => {
                        if (event.type === "system_status" && event.message.includes("Merging work into main"))
                            armed = true;
                        if (typeof record === "function") record(event);
                    });
                    Object.defineProperty(fs, "lstat", {
                        value: async (...args: Parameters<typeof fs.lstat>) => {
                            const result = await lstat(...args);
                            // Schedule real filesystem changes in passive inspection, after admission has finished.
                            const inspecting = new Error().stack?.includes("inspectHomeProjectRuntime") === true;
                            if (!malformed && armed && inspecting && !arrived) {
                                // Vanished siblings leave reads ready. A checkout with a legacy registry that
                                // appears before this read lists checkouts keeps it pending until entry adopts it.
                                arrived = true;
                                await git(fixture.projectRoot, [
                                    "worktree",
                                    "add",
                                    "-b",
                                    "legacy-arrival",
                                    legacyArrival,
                                ]);
                                const registry = join(getRunWieldRuntimeDir(legacyArrival), "worktrees.json");
                                await fsMkdir(dirname(registry), { recursive: true });
                                await fsWriteFile(registry, JSON.stringify({ version: 2, entries: [] }));
                            }
                            const passiveRead =
                                [siblingGit, secondSiblingGit].includes(String(args[0])) &&
                                new Error().stack?.includes("inspectHomeProjectRuntime") === true;
                            if (removed && String(args[0]) === primaryGit) nextRead = true;
                            if (armed && passiveRead && !removed && String(args[0]) === siblingGit) {
                                assertEquals((await lstat(publicationLock)).isFile(), true);
                                removed = true;
                                if (malformed) await fsWriteFile(layout.primary.layoutMarkerPath, "invalid marker\n");
                                else await git(fixture.projectRoot, ["worktree", "remove", "--force", sibling]);
                            }
                            if (
                                !malformed &&
                                armed &&
                                passiveRead &&
                                nextRead &&
                                !secondRemoved &&
                                String(args[0]) === secondSiblingGit
                            ) {
                                secondRemoved = true;
                                await git(fixture.projectRoot, ["worktree", "remove", "--force", secondSibling]);
                            }
                            return result;
                        },
                    });
                    const args = createEngineValidationArgs({
                        hostedSession: fixture.hostedSession,
                        planName: "p",
                        planContent: plan.body,
                        triageMeta: { classification: "PLANNED_CHANGE", status: "reviewed" },
                        git: createGitPort(),
                        localCI: { run: () => Promise.reject(new Error("Completed CI must not run again")) },
                        workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
                    });
                    const phase = await resolvePhaseContext(args);
                    if (phase.kind !== "ok") throw new Error("Missing phase context");
                    // A zero jitter draw retries immediately without registering a wait.
                    const randomValues = crypto.getRandomValues.bind(crypto);
                    t.mock.method(crypto, "getRandomValues", (bytes: ArrayBufferView) => {
                        if (bytes instanceof Uint32Array && bytes.length === 1) return bytes.fill(0x01000000);
                        return randomValues(bytes);
                    });
                    const register = args.session.registerActiveInteraction;
                    let observedRetry = false;
                    args.session.registerActiveInteraction = (id, controller) => {
                        register(id, controller);
                        if (id.startsWith("validation-retry:")) {
                            observedRetry = true;
                            assertEquals(
                                lstatSync(publicationLock, { throwIfNoEntry: false }),
                                undefined,
                                "Retry must release the publishing Plan lock",
                            );
                        }
                    };
                    const publish = () =>
                        runPublicationPhase(args, phase.context, {
                            humanReviewMode: "none",
                            humanReviewDecision: "not_required",
                            humanReviewedAt: null,
                        });
                    if (malformed) {
                        await assertRejects(publish, Error, "Home runtime marker is unreadable");
                        assertEquals(observedRetry, false);
                    } else {
                        const result = await publish();
                        assertEquals(result.result.kind, "verified", JSON.stringify(result));
                        assertEquals(secondRemoved, true, "The second passive read must race cleanup too");
                        assertEquals(arrived, true);
                        assertEquals(observedRetry, true);
                        assertEquals(
                            await git(fixture.projectRoot, ["show", "main:delivered.txt"]),
                            "reviewed implementation",
                        );
                    }
                    assertEquals(removed, true, "The real authority inspection boundary must be exercised");
                } finally {
                    Object.defineProperty(fs, "lstat", { value: lstat });
                    await fsRm(sibling, { recursive: true, force: true });
                    await fsRm(secondSibling, { recursive: true, force: true });
                    await fsRm(legacyArrival, { recursive: true, force: true });
                    await fixture.cleanup();
                }
            });
        },
    );

for (const sealed of [false, true]) {
    test(`publication rereads a target edited after phase resolution (sealed: ${sealed})`, async () => {
        const fixture = await makePlannedReviewWorktree();
        return await withRetainedPlanFixture(fixture.projectRoot, async () => {
            try {
                const { projectRoot, worktree } = fixture;
                await git(projectRoot, ["branch", "release/next"]);
                const mainBefore = await git(projectRoot, ["rev-parse", "main"]);
                const args = createEngineValidationArgs({
                    hostedSession: fixture.hostedSession,
                    planName: "p",
                    planContent: "# stale Plan",
                    triageMeta: { classification: "PLANNED_CHANGE", status: "reviewed", targetBranch: "main" },
                    git: createGitPort(),
                    localCI: { run: () => Promise.reject(new Error("Unexpected CI")) },
                    workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                    semanticReviewPort: NO_ISOLATED_AGENT_PORT,
                });
                const phase = await resolvePhaseContext(args);
                if (phase.kind !== "ok") throw new Error("Missing phase context");
                assertEquals(phase.context.worktreeBaseBranch, "main");
                if (sealed) {
                    await openPublication(projectRoot).attempt(worktree.id).start({
                        planName: "p",
                        targetBranch: "main",
                        executionBranch: worktree.branch,
                        executionCwd: worktree.path,
                        validatedCommit: mainBefore,
                        targetHeadAtSeal: mainBefore,
                    });
                }
                const plan = await checkoutPlanDocuments.open(worktree.path).load("p");
                if (!plan) throw new Error("Missing execution Plan");
                await seedPlan(
                    worktree.path,
                    "p",
                    plan.body,
                    {
                        ...plan.attrs,
                        status: "reviewed",
                        targetBranch: "release/next",
                    },
                    { expectedRevision: plan.revision },
                );
                await fsWriteFile(`${worktree.path}/delivered.txt`, "late target edit\n");
                const result = await runPublicationPhase(args, phase.context, {
                    humanReviewMode: "none",
                    humanReviewDecision: "not_required",
                    humanReviewedAt: null,
                });
                assertEquals(await git(projectRoot, ["rev-parse", "main"]), mainBefore);
                if (sealed) {
                    assertEquals(result.result.kind, "paused");
                    assertEquals(result.result.reason, PUBLICATION_REVALIDATION_MESSAGE);
                    assertEquals(result.result.continueValidation, true);
                    assertEquals(await git(projectRoot, ["rev-parse", "release/next"]), mainBefore);
                    assertEquals(await openPublication(projectRoot).attempt(worktree.id).load(), null);
                    const currentPlan = await checkoutPlanDocuments.open(worktree.path).load("p");
                    assertEquals(currentPlan?.attrs.status, "implemented");
                    assertEquals(currentPlan?.attrs.targetBranch, "release/next");
                    assertEquals(await fsReadFile(`${worktree.path}/delivered.txt`, "utf8"), "late target edit\n");
                } else {
                    assertEquals(result.result.kind, "verified", JSON.stringify(result));
                    assertEquals(await git(projectRoot, ["show", "release/next:delivered.txt"]), "late target edit");
                }
            } finally {
                await fixture.cleanup();
            }
        });
    });
}

for (const targetBranch of ["release/next", " origin/release/next ", undefined]) {
    test(`delivery rereads the execution Plan target: ${targetBranch ?? "recorded default"}`, async () => {
        const fixture = await makePlannedReviewWorktree();
        return await withRetainedPlanFixture(fixture.projectRoot, async () => {
            try {
                await git(fixture.projectRoot, ["branch", "release/next"]);
                const mainBefore = await git(fixture.projectRoot, ["rev-parse", "main"]);
                const plan = await checkoutPlanDocuments.open(fixture.executionCwd).load("p");
                if (!plan) throw new Error("Missing execution Plan");
                // The Session, registry and primary Plan still describe the old target.
                // Only the execution document changes after the workflow was loaded.
                await seedPlan(
                    fixture.executionCwd,
                    "p",
                    plan.body,
                    {
                        ...plan.attrs,
                        status: "reviewed",
                        targetBranch,
                        humanReviewMode: "none",
                        humanReviewDecision: "not_required",
                    },
                    { expectedRevision: plan.revision },
                );
                await fsWriteFile(`${fixture.executionCwd}/delivered.txt`, "selected target\n");
                sessionValidationFeedback.setProgress(
                    fixture.hostedSession,
                    createValidationProgress({
                        kind: "workflow",
                        outcome: "failed",
                        stage: "terminal",
                        cycle: 1,
                        maxCycles: 3,
                        checks: { ci: "failed", semanticReview: "canceled", humanReview: "canceled", merge: "failed" },
                    }),
                );
                const result = await runValidationLoop({
                    hostedSession: fixture.hostedSession,
                    planName: "p",
                    planContent: "# stale Plan",
                    triageMeta: { classification: "PLANNED_CHANGE", status: "validated_ci", targetBranch: "main" },
                    git: createGitPort(),
                    workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                    semanticReviewPort: NO_ISOLATED_AGENT_PORT,
                });
                assertEquals(result.kind, "verified", JSON.stringify(result));
                assertEquals(sessionValidationFeedback.getProgress(fixture.hostedSession)?.checks, {
                    ci: "passed",
                    semanticReview: "passed",
                    humanReview: "skipped",
                    merge: "passed",
                });
                assertEquals(sessionValidationFeedback.getProgress(fixture.hostedSession)?.outcome, "verified");
                assertEquals(
                    await openPublication(fixture.projectRoot).attempt(fixture.worktree.id).load(),
                    null,
                    fixture.uiAPI.messages.join("\n"),
                );
                assertEquals(fixture.uiAPI.messages.join("\n").includes("could not finish adding"), false);
                const expectedTarget = targetBranch ? "release/next" : "main";
                assertEquals(
                    await git(fixture.projectRoot, ["show", `${expectedTarget}:delivered.txt`]),
                    "selected target",
                );
                const publishedPlan = await git(fixture.projectRoot, ["show", `${expectedTarget}:docs/plans/p.md`]);
                assertEquals(parsePlanFrontMatter(publishedPlan).attrs.targetBranch, expectedTarget);
                if (targetBranch) {
                    assertEquals(await git(fixture.projectRoot, ["rev-parse", "main"]), mainBefore);
                    assertEquals(fixture.uiAPI.messages.join("\n").includes("Merging work into main"), false);
                }
            } finally {
                await fixture.cleanup();
            }
        });
    });
}

test("startActiveExecutionWorkflow seeds footer workflow context from Plan front matter", async () => {
    const projectRoot = await footerExecutionRepo.checkout({ prefix: "footer-context-start-" });
    return await withRetainedPlanFixture(projectRoot, async () => {
        const plan = await checkoutPlanDocuments.open(projectRoot).load("footer-plan");
        const uiAPI = makeUi();
        const hostedSession = attachRecorder(
            new HostedSession({ id: "footer-context-start-test", cwd: projectRoot }),
            uiAPI,
        );

        await startActiveExecutionWorkflow({
            planName: "footer-plan",
            triageMeta: plan?.attrs || {},
            currentStatus: "ready_for_work",
            host: sessionExecutionPreparationHost(hostedSession),
        });

        const workflowContext = hostedSession.getWorkflowContext();
        assertEquals(typeof workflowContext?.planId, "string");
        assertEquals(
            { ...workflowContext, planId: "<generated>" },
            {
                routingIntent: "PLANNED_CHANGE",
                complexity: "MEDIUM",
                planName: "footer-plan",
                planId: "<generated>",
                status: "ready_for_work",
            },
        );
        assertEquals(hostedSession.getActiveExecutionWorkflow()?.executionAgent, "engineer");
    });
});

test("shouldContinueParentEpicAfterValidation ignores standalone FEATURE plans", async () => {
    const { projectRoot, hostedSession } = await makeLifecycleRun("reviewed", {
        classification: "PLANNED_CHANGE",
        humanReviewMode: "none",
        humanReviewDecision: "not_required",
    });
    hostedSession.setActiveExecutionWorkflow({
        planName: "p",
        triageMeta: {
            classification: "PLANNED_CHANGE",
            status: "reviewed",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        executionAgent: "engineer",
        projectRoot,
        executionCwd: projectRoot,
        nonGitInPlace: true,
    });

    const result = await runValidationLoop({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: {
            classification: "PLANNED_CHANGE",
            status: "reviewed",
            humanReviewMode: "none",
            humanReviewDecision: "not_required",
        },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(result.kind, "verified");
    assertEquals(result.epicContinuation, undefined);
    assertEquals(plan?.attrs.status, "verified");
    assertEquals(plan?.attrs.deliveryEvidence, { version: 1, mode: "non_git_in_place" });
});

test("runValidationLoop shows why FEATURE validation fails when workflow diff is empty", async () => {
    const fixture = await makePlannedReviewWorktree();
    return await withRetainedPlanFixture(fixture.projectRoot, async () => {
        const { executionCwd, hostedSession, uiAPI, cleanup } = fixture;
        try {
            const result = await runValidationLoop({
                hostedSession,
                planName: "p",
                planContent: "# p",
                triageMeta: { classification: "PLANNED_CHANGE", status: "validated_ci" },
                semanticReviewPort: NO_ISOLATED_AGENT_PORT,
            });

            const plan = await checkoutPlanDocuments.open(executionCwd).load("p");
            assertEquals(result.kind, "failed");
            assertStringIncludes(result.reason || "", "No implementation changes detected");
            assertEquals(plan?.attrs.status, "implemented");
            const messages: string[] = uiAPI.messages;
            assertEquals(
                messages.some((message) => message.includes("Ask the Engineer to restore the code")),
                true,
            );
        } finally {
            await cleanup();
        }
    });
});

test("runValidationLoop fails PROJECT validation when workflow diff only changes a plan document", async () => {
    const projectRoot = await makeRepo();
    return await withRetainedPlanFixture(projectRoot, async () => {
        const { hostedSession } = makeValidationUi();
        await seedPlan(projectRoot, "p", "# p\n", { classification: "PROJECT", status: "validated_ci" });
        await enterProjectRuntime(projectRoot);
        await git(projectRoot, ["config", "user.email", "runwield@example.com"]);
        await git(projectRoot, ["config", "user.name", "RunWield Test"]);
        await git(projectRoot, ["add", "."]);
        await git(projectRoot, ["commit", "-m", "validation baseline"]);
        const baselineTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
        const baselinePlan = await checkoutPlanDocuments.open(projectRoot).load("p");
        await seedPlan(
            projectRoot,
            "p",
            "# p\n\nPlan-only follow-up.\n",
            {
                classification: "PROJECT",
                status: "validated_ci",
                summary: "validation fixture",
                affectedPaths: [],
            },
            { expectedRevision: baselinePlan?.revision },
        );
        hostedSession.setActiveExecutionWorkflow({
            planName: "p",
            triageMeta: { classification: "PROJECT", status: "validated_ci" },
            executionAgent: "engineer",
            projectRoot,
            executionCwd: projectRoot,
            executionMode: "worktree",
            baselineTree,
            worktreeId: "wt1",
            worktreeBranch: "runwield/worktree/p-wt1",
            worktreeBaseBranch: "main",
        });

        const result = await runValidationLoop({
            hostedSession,
            planName: "p",
            planContent: "# p",
            triageMeta: { classification: "PROJECT", status: "validated_ci" },
            semanticReviewPort: NO_ISOLATED_AGENT_PORT,
        });

        const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
        assertEquals(result.kind, "failed");
        assertStringIncludes(result.reason || "", "only plan document changes");
        assertEquals(plan?.attrs.status, "implemented");
    });
});

test("runValidationLoop starts at implemented and records only the mechanical pass boundary", async () => {
    const expectedWorkflowContext = {
        routingIntent: "QUICK_FIX",
        complexity: "MEDIUM",
        planName: "p",
        status: "implemented",
    };
    const { projectRoot, hostedSession } = await makeLifecycleRun("implemented", { complexity: "MEDIUM" });
    let ciCalls = 0;
    assertEquals(hostedSession.getWorkflowContext(), expectedWorkflowContext);

    const result = await runValidationPhase({
        hostedSession,
        planName: "p",
        planContent: "# p",
        triageMeta: { classification: "QUICK_FIX", status: "implemented", complexity: "MEDIUM" },
        semanticReviewPort: NO_ISOLATED_AGENT_PORT,
        localCI: {
            run: () => {
                ciCalls += 1;
                return Promise.resolve({ kind: "completed", exitCode: 0, output: "ok" });
            },
        },
    });

    const plan = await checkoutPlanDocuments.open(projectRoot).load("p");
    assertEquals(ciCalls, 1);
    assertEquals(result.kind, "paused");
    const { validationProgress, ...workflowContext } = hostedSession.getWorkflowContext() || {};
    assertEquals(workflowContext, expectedWorkflowContext);
    assertEquals(validationProgress?.checks.ci, "passed");
    assertEquals(plan?.attrs.status, "implemented");
    assertEquals(plan?.attrs.validationPhase, "semantic");
    assertEquals(plan?.attrs.validationCiAttempts, 0);
});

test("validation returns a lifecycle invariant when controller preparation reads malformed YAML", async () => {
    const projectRoot = await makeRepo();
    return await withRetainedPlanFixture(projectRoot, async () => {
        await seedPlan(projectRoot, "p", "# Plan\n", { classification: "PLANNED_CHANGE", status: "implemented" });
        const hostedSession = attachRecorder(
            new HostedSession({ id: "malformed-validation", cwd: projectRoot }),
            makeUi(),
        );
        const malformed = "---\nstatus: [implemented\n---\n# Broken Plan\n";
        try {
            await fsWriteFile(join(projectRoot, "docs/plans/p.md"), malformed);
            const result = await runValidationPhase({
                hostedSession,
                planName: "p",
                planContent: "# Stale cached Plan",
                triageMeta: { classification: "PLANNED_CHANGE", status: "implemented" },
                semanticReviewPort: NO_ISOLATED_AGENT_PORT,
                localCI: { run: () => Promise.reject(new Error("Malformed Plans must not run CI")) },
            });
            assertEquals(result.kind, "failed");
            assertEquals(result.recovery?.code, "policy/lifecycle_invariant");
            assertEquals(await fsReadFile(join(projectRoot, "docs/plans/p.md"), "utf8"), malformed);
        } finally {
            hostedSession.dispose();
            await fsRm(projectRoot, { recursive: true });
        }
    });
});

test("validation recovers an unregistered execution checkout before selecting a stale primary Plan", async () => {
    const projectRoot = await footerExecutionRepo.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        const parent = await fsMkdtemp(join(tmpdir(), "validation-unregistered-"));
        const executionCwd = join(parent, "execution");
        const hostedSession = attachRecorder(
            new HostedSession({ id: "recover-validation", cwd: projectRoot }),
            makeUi(),
        );
        try {
            const primary = await checkoutPlanDocuments.open(projectRoot).load("footer-plan");
            assertExists(primary);
            const planId = primary.attrs.planId;
            assertExists(planId);
            assertEquals(primary.attrs.status, "ready_for_work");
            const planPath = join("docs", "plans", "footer-plan.md");
            const primaryBefore = await fsReadFile(join(projectRoot, planPath));
            const baseCommit = await git(projectRoot, ["rev-parse", "HEAD"]);
            const baselineTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
            const branch = "runwield/worktree/footer-plan-recovered";
            const worktreeId = "recovered-validation-attempt";
            await git(projectRoot, ["worktree", "add", "-b", branch, executionCwd, "HEAD"]);
            await enterProjectRuntime(executionCwd);
            const executionPlan = await checkoutPlanDocuments.open(executionCwd).load("footer-plan");
            assertExists(executionPlan);
            assertEquals(executionPlan.attrs.planId, planId);
            await seedPlan(
                executionCwd,
                "footer-plan",
                "# Implemented execution Plan\n",
                {
                    classification: "PLANNED_CHANGE",
                    status: "implemented",
                },
                { expectedRevision: executionPlan.revision },
            );
            const savedExecution = parsePlanFrontMatter(await fsReadFile(join(executionCwd, planPath), "utf8"));
            assertEquals(savedExecution.attrs.planId, planId);
            assertEquals(savedExecution.attrs.status, "implemented");
            assertEquals(savedExecution.attrs.worktreeId, undefined);
            assertEquals(await readCheckoutWorktree(projectRoot, worktreeId), null);
            assertEquals(await readCheckoutWorktreeForPlan(projectRoot, planId), null);
            const staleTriage: TriageMeta = { planId, classification: "PLANNED_CHANGE", status: "ready_for_work" };
            let ciCwd = "";
            const result = await runValidationPhase({
                hostedSession,
                planName: "footer-plan",
                planContent: "# Cached Plan",
                triageMeta: staleTriage,
                executionContext: {
                    planName: "footer-plan",
                    triageMeta: staleTriage,
                    projectRoot,
                    executionMode: "worktree",
                    executionCwd,
                    executionAgent: "engineer",
                    worktreeId,
                    worktreeBranch: branch,
                    worktreeBaseBranch: "main",
                    worktreeBaseCommit: baseCommit,
                    baselineTree,
                },
                semanticReviewPort: NO_ISOLATED_AGENT_PORT,
                localCI: {
                    run: ({ cwd }) => {
                        ciCwd = cwd;
                        return Promise.resolve({ kind: "completed", exitCode: 0, output: "ok" });
                    },
                },
            });
            const canonicalExecutionCwd = await fsRealpath(executionCwd);
            assertEquals(ciCwd, canonicalExecutionCwd);
            assertEquals(result.kind, "paused");
            assertEquals(result.continueValidation, true);
            const receipt = await readCheckoutWorktree(projectRoot, worktreeId);
            assertExists(receipt);
            assertEquals(receipt.planId, planId);
            assertEquals(receipt.planName, "footer-plan");
            assertEquals(await fsRealpath(receipt.path), canonicalExecutionCwd);
            assertEquals(receipt.branch, branch);
            assertEquals(receipt.baseCommit, baseCommit);
            assertEquals(receipt.executionBaselineTree, baselineTree);
            const recovered = await checkoutPlanDocuments.open(executionCwd).load("footer-plan");
            assertEquals(recovered?.attrs.planId, planId);
            assertEquals(recovered?.attrs.validationPhase, "semantic");
            assertEquals(recovered?.attrs.worktreeId, worktreeId);
            assertEquals(await fsReadFile(join(projectRoot, planPath)), primaryBefore);
        } finally {
            hostedSession.dispose();
            await fsRm(projectRoot, { recursive: true });
            await fsRm(parent, { recursive: true });
        }
    });
});

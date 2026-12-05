import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { plans } from "@runwield/plans";
import { projects } from "@runwield/projects";
import { openHostProjectWorkflows } from "@runwield/workflow/project-host";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { makeValidationCheckpoint } from "@runwield/workflow/state";
import process from "node:process";
import { planFixtureJournalDirectory, seedPlan, seedPlanController } from "../testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../testing/retained-plan-fixture.ts";
import { writeRuntimeExecutableFixture } from "../../testing/runtime-executable-fixture.ts";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import {
    mkdir as fsMkdir,
    rename as fsRename,
    symlink as fsSymlink,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { rmSync as fsRmSync, writeFileSync as fsWriteFileSync } from "node:fs";
import { assertEquals, assertRejects, assertStringIncludes, assertExists } from "../../testing/assertions.ts";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../cmd/testing/runtime-command-fixture.ts";
import { createWorktreeGitArtifacts, settleWorktreeAttempt } from "../testing/legacy-worktree.ts";
import { extractAssistantOutput } from "@runwield/session-runtime/transcript";
import { readLatestPlanOutcome, runPlanningAgent } from "./workflow.ts";
import { HostedSession, type SessionRuntimeEventSink } from "@runwield/session-runtime/host";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { checkoutExecutionDocuments } from "@runwield/plans/checkout-execution-documents";

import { createExecutionStartPorts, startActiveExecutionWorkflow } from "./execution-start.ts";
import { defineCommittedGitFixture, git } from "../git-test-fixture.ts";
import { withProcessGlobalTestLock } from "../../testing/process-global-lock.ts";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { getCwd } from "../../constants.ts";
import {
    findById as findWorktreeRegistryEntryById,
    listEntries as listWorktreeRegistryEntries,
    updateEntry as updateWorktreeRegistryEntry,
} from "@runwield/project-runtime/test-fixtures";
import {
    getPlanRevisionForText,
    injectFrontMatter,
    mergeFrontMatterText,
    type PlanFrontMatterInput,
} from "@runwield/plans/format";

/**
 * @param {string} [id]
 * @param {string} [cwd]
 */
function makeHostedSession(id: string = "workflow-test", cwd: string = getCwd()) {
    return new HostedSession({ id, cwd, sessionManager: null });
}

/**
 * @param {string} id @param {string} cwd
 * @param {string} cwd
 */
function makeAgentHostedSession(id: string, cwd: string) {
    const sessionManager = SessionManager.inMemory(cwd);
    const hostedSession = new HostedSession({ id, cwd });
    hostedSession.setRootSessionManager(sessionManager);
    return { hostedSession, sessionManager };
}

/** @type {string[]} */
const projectsToRemove: string[] = [];

let projectCleanupRegistered = false;

function registerProjectCleanup() {
    if (projectCleanupRegistered) return;
    projectCleanupRegistered = true;
    globalThis.addEventListener("unload", () => {
        for (const path of projectsToRemove) {
            try {
                fsRmSync(path, { recursive: true });
            } catch {
                // Best effort; a leftover temp directory must not fail a passing run.
            }
        }
    });
}

const workflowRepo = defineCommittedGitFixture();

/** The durable Plan identity shared by the fixture Plan and the `triageMeta` naming it. */
const PLAN_UNDER_TEST = "plan-under-test";

interface WorkflowFixturePlan extends Pick<PlanFrontMatterInput, "status" | "classification"> {
    name: string;
    attrs?: PlanFrontMatterInput;
}

type RuntimeEventDraft = Parameters<SessionRuntimeEventSink["emit"]>[0];

type ExecutionContext = import("@runwield/workflow/state").ActiveExecutionWorkflow;

/**
 * A real project: a real Git repository holding real Plans.
 *
 * The Plan Lifecycle *and* the worktree registry are RunWield's own machinery, not
 * external boundaries, so these tests run them for real against a temp project rather
 * than injecting stand-ins. A faked lifecycle returns whatever the fake says and hides
 * what the transition actually wrote — which is how a workflow assertion once passed
 * against state that only existed because the lifecycle was not running.
 *
 * The repository is real for the same reason: `startActiveExecutionWorkflow` proves its
 * own work by stat-ing the worktree and re-reading the registry entry it settled, and
 * those proofs mean nothing against a directory Git never made.
 *
 * @param {Array<string | { name: string, status?: string, classification?: string, attrs?: Record<string, unknown> }>} plans
 * @returns {Promise<string>} the project root
 */
async function makeWorkflowProject(plans: (string | WorkflowFixturePlan)[], nonGit = false) {
    const cwd = nonGit
        ? await fsMkdtemp(join(tmpdir(), "runwield-non-git-"))
        : await workflowRepo.checkout({ prefix: "runwield-workflow-" });
    return await withRetainedPlanFixture(cwd, async () => {
        projectsToRemove.push(cwd);
        registerProjectCleanup();
        for (const [index, entry] of plans.entries()) {
            const plan = typeof entry === "string" ? { name: entry } : entry;
            await seedPlan(cwd, plan.name, `# ${plan.name}`, {
                classification: plan.classification || "PLANNED_CHANGE",
                status: plan.status || "ready_for_work",
                summary: plan.name,
                affectedPaths: [],
                // A Plan that reached execution already has its durable identity. Without
                // it, ensurePlanIdentity backfills one mid-transaction and the execution
                // preparation transaction correctly rejects its own snapshot as stale.
                //
                // The first Plan gets PLAN_UNDER_TEST because it is the one callers name
                // in `triageMeta.planId`, and those two identities have to agree: the
                // preparation transaction re-reads the Plan it materialized into the
                // worktree and rejects a copy whose id is not the one it prepared. They
                // silently disagreed while that check was gated off for injected deps.
                planId: index === 0 ? PLAN_UNDER_TEST : `plan-${plan.name.replace(/[^a-z0-9]+/gi, "-")}`,
                ...(plan.attrs || {}),
            });
        }
        return cwd;
    });
}

test("startActiveExecutionWorkflow continues an existing in-progress worktree", async () => {
    const projectRoot = await makeWorkflowProject([
        {
            name: "continued-plan",
            status: "in_progress",
            attrs: {},
        },
    ]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("continued-workflow", projectRoot);
        const recorded = await settleWorktreeAttempt(
            projectRoot,
            await createWorktreeGitArtifacts({ projectRoot, planName: "continued-plan", planId: PLAN_UNDER_TEST }),
        );
        await seedPlan(recorded.path, "continued-plan", "# continued-plan", {
            planId: PLAN_UNDER_TEST,
            status: "in_progress",
        });
        await fsWriteFile(`${recorded.path}/continued-implementation.ts`, "export const continued = true;\n");
        await git(recorded.path, ["add", "continued-implementation.ts"]);
        await git(recorded.path, ["commit", "-m", "complete continued implementation"]);

        const workflow = await startActiveExecutionWorkflow({
            planName: "continued-plan",
            triageMeta: { planId: PLAN_UNDER_TEST, worktreeId: recorded.id },
            currentStatus: "in_progress",
            hostedSession,
            ports: createExecutionStartPorts(),
        });

        assertEquals(workflow.worktreeId, recorded.id);
        assertEquals(workflow.executionCwd, recorded.path);
        assertEquals(workflow.baselineTree, recorded.baseTree);
        const plan = await checkoutPlanDocuments.open(recorded.path).load("continued-plan");
        assertEquals(plan?.attrs.status, "in_progress");
        assertEquals(hostedSession.getActiveExecutionWorkflow()?.planName, "continued-plan");
    });
});

test("startActiveExecutionWorkflow indexes a newly created execution worktree", async () => {
    await withProcessGlobalTestLock(async () => {
        const projectRoot = await makeWorkflowProject([{ name: "indexed-plan", status: "ready_for_work" }]);
        return await withRetainedPlanFixture(projectRoot, async () => {
            const hostedSession = makeHostedSession("indexed-workflow", projectRoot);
            const events: RuntimeEventDraft[] = [];
            hostedSession.setEventSink((event: RuntimeEventDraft) => events.push(event));
            const binDir = await fsMkdtemp(join(tmpdir(), "runwield-fake-cymbal-bin-"));
            const markerPath = `${binDir}/cymbal-marker.txt`;
            const cymbalPath = `${binDir}/cymbal`;
            const previousPath = process.env["PATH"] || "";
            const previousMarker = process.env["RUNWIELD_CYMBAL_MARKER"];
            const cymbalSource = join(binDir, "cymbal.mjs");
            await fsWriteFile(
                cymbalSource,
                `
import { writeFileSync, realpathSync } from "node:fs";
writeFileSync(process.env.RUNWIELD_CYMBAL_MARKER, realpathSync(process.cwd()) + "\\n" + process.argv.slice(2).join(" ") + "\\n");
`,
            );
            await writeRuntimeExecutableFixture(cymbalPath, cymbalSource);
            process.env["PATH"] = `${binDir}${delimiter}${previousPath}`;
            process.env["RUNWIELD_CYMBAL_MARKER"] = markerPath;
            try {
                const result = await startActiveExecutionWorkflow({
                    planName: "indexed-plan",
                    triageMeta: { planId: PLAN_UNDER_TEST, classification: "PLANNED_CHANGE" },
                    currentStatus: "ready_for_work",
                    hostedSession,
                    ports: createExecutionStartPorts(),
                });

                const marker = (await fsReadFile(markerPath, "utf8")).trim().split("\n");
                assertExists(result.executionCwd);
                assertEquals(marker, [await fsRealpath(result.executionCwd), "index ."]);
                assertEquals(
                    events.some(
                        (event) => "message" in event && event.message === "Indexing the worktree for code search...",
                    ),
                    true,
                );
            } finally {
                process.env["PATH"] = previousPath;
                if (previousMarker === undefined) {
                    delete process.env["RUNWIELD_CYMBAL_MARKER"];
                } else {
                    process.env["RUNWIELD_CYMBAL_MARKER"] = previousMarker;
                }
                await fsRm(binDir, { recursive: true }).catch(() => {});
            }
        });
    });
});

test("startActiveExecutionWorkflow bases the execution worktree on the requested target branch", async () => {
    const projectRoot = await makeWorkflowProject([
        {
            name: "targeted-plan",
            status: "ready_for_work",
            attrs: { targetBranch: " feature-base " },
        },
    ]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        await setCustomSetting("plans", { autoMergeIntoTargetBranch: true }, "project", projectRoot);
        const hostedSession = makeHostedSession("targeted-workflow", projectRoot);
        await fsWriteFile(`${projectRoot}/current-only-marker`, "present only in the current checkout\n");

        const result = await startActiveExecutionWorkflow({
            // Padded on purpose: the target branch arrives from Front Matter a user edited.
            planName: "targeted-plan",
            triageMeta: { planId: "plan-under-test", targetBranch: " feature-base " },
            currentStatus: "ready_for_work",
            hostedSession,
            ports: createExecutionStartPorts(),
        });

        // Asserted through Git rather than through the arguments handed to a fake: the
        // question is what the worktree was actually branched from, and only the repository
        // can answer that.
        assertEquals(result.worktreeBaseBranch, "feature-base");
        assertExists(result.worktreeId);
        const entry = await findWorktreeRegistryEntryById(projectRoot, result.worktreeId);
        assertEquals(entry?.baseRef, "refs/heads/feature-base");
        assertEquals(entry?.baseBranch, "feature-base");
        const targetCommit = await git(projectRoot, ["rev-parse", "refs/heads/feature-base"]);
        const preparationCommit = await git(projectRoot, ["rev-parse", `${result.worktreeBranch}^{commit}`]);
        assertEquals(
            await git(projectRoot, ["rev-parse", `${preparationCommit}^`]),
            targetCommit,
            "the RunWield preparation commit is based directly on the selected target",
        );
        assertEquals(preparationCommit === targetCommit, false);
        assertStringIncludes(
            await git(projectRoot, ["show", "-s", "--format=%s", preparationCommit]),
            "Prepare targeted-plan execution",
        );
        assertStringIncludes(
            await git(projectRoot, ["ls-tree", "-r", "--name-only", preparationCommit]),
            "docs/plans/targeted-plan.md",
        );
        assertExists(result.executionCwd);
        assertEquals(await git(result.executionCwd, ["status", "--porcelain"]), "");
        const plan = await checkoutPlanDocuments.open(result.executionCwd).load("targeted-plan");
        assertEquals(plan?.attrs.status, "in_progress");
    });
});

test("startActiveExecutionWorkflow uses the latest uncommitted Plan revision instead of the target branch copy", async () => {
    const projectRoot = await makeWorkflowProject([
        {
            name: "revised-before-execution",
            status: "ready_for_work",
            attrs: {},
        },
    ]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        await git(projectRoot, ["add", "."]);
        await git(projectRoot, ["commit", "-m", "commit old Plan revision"]);
        const committedPlan = await checkoutPlanDocuments.open(projectRoot).load("revised-before-execution");
        if (!committedPlan) throw new Error("committed Plan fixture disappeared");
        await seedPlan(
            projectRoot,
            "revised-before-execution",
            "# Latest approved Plan\n\n## Context\n\nlatest approved Plan",
            {
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
                summary: "latest approved Plan",
                affectedPaths: [],
                planId: PLAN_UNDER_TEST,
            },
            { expectedRevision: committedPlan.revision },
        );
        const hostedSession = makeHostedSession("revised-before-execution", projectRoot);
        let executionCwd;
        try {
            const result = await startActiveExecutionWorkflow({
                planName: "revised-before-execution",
                triageMeta: { planId: PLAN_UNDER_TEST, classification: "PLANNED_CHANGE" },
                currentStatus: "ready_for_work",
                hostedSession,
                ports: createExecutionStartPorts(),
            });
            executionCwd = result.executionCwd;
            assertExists(executionCwd);
            const executionPlan = await checkoutPlanDocuments.open(executionCwd).load("revised-before-execution");
            assertEquals(executionPlan?.body.trim(), "# Latest approved Plan\n\n## Context\n\nlatest approved Plan");
            assertEquals(executionPlan?.attrs.summary, "latest approved Plan");
        } finally {
            hostedSession.dispose();
            if (executionCwd) {
                await git(projectRoot, ["worktree", "remove", "--force", executionCwd]).catch(() => "");
            }
        }
    });
});

test("startActiveExecutionWorkflow captures baseline after first Plan materialization", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "p", status: "ready_for_work" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("baseline-after-plan-restore", projectRoot);
        // The target commit has no Plan: initial materialization must use the approved
        // source and capture the baseline afterwards. A stale Session is not authority.
        hostedSession.setActiveExecutionWorkflow({
            planName: "p",
            triageMeta: { planId: PLAN_UNDER_TEST },
            executionAgent: "engineer",
            executionMode: "worktree",
            baselineTree: "stale-tree-without-plan",
            projectRoot: hostedSession.cwd,
            executionCwd: "/not-a-registered-attempt",
            worktreeId: "retired",
            worktreeBranch: "worktree/retired",
            worktreeBaseBranch: "main",
        });

        const result = await startActiveExecutionWorkflow({
            planName: "p",
            triageMeta: { planId: PLAN_UNDER_TEST },
            currentStatus: "ready_for_work",
            hostedSession,
            ports: createExecutionStartPorts(),
        });

        // The ordering used to be asserted by spying on the Plan restore and the baseline
        // capture. It did not need to be: a baseline that contains the restored Plan can
        // only have been captured after the restore, and a stale baseline recorded on the
        // session proves it was recomputed. The evidence below says both, without making
        // either step replaceable.
        assertEquals(result.baselineTree !== "stale-tree-without-plan", true);
        assertExists(result.executionCwd);
        assertExists(result.baselineTree);
        const baselineFiles = await git(result.executionCwd, ["ls-tree", "-r", "--name-only", result.baselineTree]);
        assertStringIncludes(baselineFiles, "docs/plans/p.md");
    });
});

test("startActiveExecutionWorkflow rejects an unsafe canonical source before worktree selection or creation", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "p", status: "ready_for_work" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("canonical-source-before-worktree", projectRoot);
        await fsRename(join(projectRoot, "docs/plans"), join(projectRoot, "docs/saved-plans"));
        await fsSymlink("saved-plans", join(projectRoot, "docs/plans"));

        await assertRejects(
            () =>
                startActiveExecutionWorkflow({
                    planName: "p",
                    triageMeta: { planId: PLAN_UNDER_TEST, worktreeId: "wt-recorded" },
                    currentStatus: "ready_for_work",
                    hostedSession,
                    ports: createExecutionStartPorts(),
                }),
            Error,
            "docs/plans/p.md",
        );

        // "Before creation" is a claim about the repository and the registry, so ask them
        // rather than a fake that was told to refuse.
        assertEquals(await listWorktreeRegistryEntries(projectRoot), []);
        assertStringIncludes(
            await git(projectRoot, ["worktree", "list", "--porcelain"]),
            projectRoot.replaceAll("\\", "/"),
        );
        assertEquals(
            (await git(projectRoot, ["worktree", "list", "--porcelain"])).includes("refs/heads/worktree/"),
            false,
        );
    });
});

test("startActiveExecutionWorkflow preserves a malformed derived Plan and blocks", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "p", status: "ready_for_work" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("reused-plan-block", projectRoot);
        const reused = await settleWorktreeAttempt(
            projectRoot,
            await createWorktreeGitArtifacts({ projectRoot, planName: "p", planId: PLAN_UNDER_TEST }),
        );
        // Really malformed, rather than a stand-in reporting that it would have been:
        // preparation has to parse this file and refuse on what it finds. The worktree
        // carries no Plan of its own — restoring one is the step being blocked here.
        await fsMkdir(`${reused.path}/docs/plans`, { recursive: true });
        await fsWriteFile(`${reused.path}/docs/plans/p.md`, "---\nnot: [valid\n---\n\n# broken\n");

        try {
            await assertRejects(
                () =>
                    startActiveExecutionWorkflow({
                        planName: "p",
                        triageMeta: { planId: PLAN_UNDER_TEST, worktreeId: reused.id },
                        currentStatus: "ready_for_work",
                        hostedSession,
                        ports: createExecutionStartPorts(),
                    }),
                Error,
                "could not be parsed",
            );

            assertEquals((await fsStat(reused.path)).isDirectory(), true);
            assertEquals((await findWorktreeRegistryEntryById(projectRoot, reused.id))?.status, "active");
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("p"))?.attrs.status, "ready_for_work");
            assertStringIncludes(await fsReadFile(`${reused.path}/docs/plans/p.md`, "utf8"), "not: [valid");
        } finally {
            await fsRm(planFixtureJournalDirectory(hostedSession.cwd), { recursive: true }).catch(() => {});
        }
    });
});

test("startActiveExecutionWorkflow rolls back a worktree that fails before execution begins", async () => {
    const projectRoot = await makeWorkflowProject([
        {
            name: "p",
            status: "ready_for_work",
            attrs: { targetBranch: "docs-as-file" },
        },
    ]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("fresh-cleanup-failure", projectRoot);
        // A branch whose tree has `docs` as a *file*, built with plumbing so the working
        // tree is untouched. A worktree checked out from it cannot hold docs/plans/p.md, so the
        // real Plan restore fails on the real filesystem — after the worktree exists, which
        // is what gives the rollback below something to preserve. Faking the restore's
        // return value would have skipped both the checkout and the failure.
        const branchRoot = await fsMkdtemp(join(tmpdir(), "runwield-docs-as-file-"));
        await git(projectRoot, ["worktree", "add", "--detach", branchRoot]);
        await fsWriteFile(`${branchRoot}/docs`, "not a directory\n");
        await git(branchRoot, ["add", "docs"]);
        await git(branchRoot, [
            "-c",
            "user.email=tests@example.com",
            "-c",
            "user.name=RunWield Tests",
            "commit",
            "-m",
            "docs as a file",
        ]);
        await git(branchRoot, ["branch", "docs-as-file"]);
        await git(projectRoot, ["worktree", "remove", "--force", branchRoot]);
        try {
            await assertRejects(
                () =>
                    startActiveExecutionWorkflow({
                        planName: "p",
                        triageMeta: { planId: PLAN_UNDER_TEST, targetBranch: "docs-as-file" },
                        currentStatus: "ready_for_work",
                        hostedSession,
                        ports: createExecutionStartPorts(),
                    }),
                Error,
                "no Agent work began",
            );

            const entries = await listWorktreeRegistryEntries(projectRoot);
            assertEquals(entries.length, 0);
        } finally {
            await fsRm(planFixtureJournalDirectory(hostedSession.cwd), { recursive: true }).catch(() => {});
        }
    });
});

test("startActiveExecutionWorkflow bases untargeted plans on the repository default branch", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "untargeted-plan", status: "ready_for_work" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        await setCustomSetting("plans", { autoMergeIntoTargetBranch: true }, "project", projectRoot);
        const hostedSession = makeHostedSession("untargeted-workflow", projectRoot);
        const result = await startActiveExecutionWorkflow({
            planName: "untargeted-plan",
            triageMeta: { planId: PLAN_UNDER_TEST, worktreeStatus: "completed" },
            currentStatus: "ready_for_work",
            hostedSession,
            ports: createExecutionStartPorts(),
        });

        assertExists(result.worktreeId);
        const entry = await findWorktreeRegistryEntryById(projectRoot, result.worktreeId);
        // No declared target means the current branch is the target. Naming its ref
        // explicitly lets repositories with an upstream prefer the fetched remote ref
        // without ever moving the user's checkout.
        assertEquals(entry?.baseRef, "refs/heads/main");
        assertEquals(result.worktreeBaseBranch, "main");
        const targetCommit = await git(projectRoot, ["rev-parse", "HEAD"]);
        const preparationCommit = await git(projectRoot, ["rev-parse", `${result.worktreeBranch}^{commit}`]);
        assertEquals(await git(projectRoot, ["rev-parse", `${preparationCommit}^`]), targetCommit);
        assertEquals(preparationCommit === targetCommit, false);
    });
});

test("startActiveExecutionWorkflow resolves implicit current branch before reusing a recorded worktree", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "untargeted-plan", status: "ready_for_work" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("implicit-target-reuse-workflow", projectRoot);
        const recorded = await settleWorktreeAttempt(
            projectRoot,
            await createWorktreeGitArtifacts({ projectRoot, planName: "untargeted-plan", planId: PLAN_UNDER_TEST }),
        );
        await seedPlan(recorded.path, "untargeted-plan", "# untargeted-plan", {
            status: "ready_for_work",
            planId: PLAN_UNDER_TEST,
        });
        const result = await startActiveExecutionWorkflow({
            planName: "untargeted-plan",
            triageMeta: { planId: PLAN_UNDER_TEST, worktreeId: recorded.id },
            currentStatus: "ready_for_work",
            hostedSession,
            ports: createExecutionStartPorts(),
        });

        // Reused, not recreated: same attempt, and the Plan never targeted a branch, so the
        // recorded target is the checkout's own branch resolved at reuse time.
        assertEquals(result.worktreeId, recorded.id);
        assertEquals(result.executionCwd, recorded.path);
        assertEquals(result.worktreeBaseBranch, "main");
        const entry = await findWorktreeRegistryEntryById(projectRoot, recorded.id);
        assertEquals(entry?.status, "active");
        assertEquals(entry?.executionBaselineTree, result.baselineTree);
    });
});

test("startActiveExecutionWorkflow rejects reusable worktree target mismatches", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "targeted-plan", status: "ready_for_work" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("mismatched-workflow", projectRoot);
        const recorded = await settleWorktreeAttempt(
            projectRoot,
            await createWorktreeGitArtifacts({ projectRoot, planName: "targeted-plan", planId: PLAN_UNDER_TEST }),
        );
        await seedPlan(recorded.path, "targeted-plan", "# targeted-plan", {
            planId: PLAN_UNDER_TEST,
            status: "ready_for_work",
            targetBranch: "feature-base",
        });
        const entriesBefore = await listWorktreeRegistryEntries(projectRoot);
        const selected = await checkoutPlanDocuments.open(recorded.path).load("targeted-plan");
        assertExists(selected);
        await assertRejects(
            () =>
                startActiveExecutionWorkflow({
                    planName: "targeted-plan",
                    triageMeta: selected.attrs,
                    currentStatus: "ready_for_work",
                    hostedSession,
                    ports: createExecutionStartPorts(),
                }),
            Error,
            "Existing execution worktree targets main, but plan targets feature-base",
        );
        // Refused before anything durable happened.
        assertEquals(await listWorktreeRegistryEntries(projectRoot), entriesBefore);
    });
});

test("startActiveExecutionWorkflow matches explicit remote target to recorded local reusable target", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "targeted-plan", status: "ready_for_work" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("remote-reusable-workflow", projectRoot);
        await git(projectRoot, ["branch", "feature-base"]);
        await git(projectRoot, ["update-ref", "refs/remotes/origin/feature-base", "refs/heads/feature-base"]);
        const recorded = await settleWorktreeAttempt(
            projectRoot,
            await createWorktreeGitArtifacts({
                projectRoot,
                planName: "targeted-plan",
                planId: PLAN_UNDER_TEST,
                baseBranch: "feature-base",
            }),
        );
        await seedPlan(recorded.path, "targeted-plan", "# targeted-plan", {
            planId: PLAN_UNDER_TEST,
            status: "ready_for_work",
            targetBranch: "origin/feature-base",
        });
        const result = await startActiveExecutionWorkflow({
            planName: "targeted-plan",
            triageMeta: { planId: PLAN_UNDER_TEST, worktreeId: recorded.id, targetBranch: "origin/feature-base" },
            currentStatus: "ready_for_work",
            hostedSession,
            ports: createExecutionStartPorts(),
        });

        // `origin/feature-base` and the recorded local `feature-base` are the same target, so
        // the existing worktree is reused rather than rejected as a mismatch.
        assertEquals(result.worktreeId, recorded.id);
        assertEquals(result.worktreeBaseBranch, "feature-base");
    });
});

test("startActiveExecutionWorkflow ignores an unregistered cached attempt and uses the saved target", async () => {
    const projectRoot = await makeWorkflowProject([
        {
            name: "targeted-plan",
            status: "ready_for_work",
            attrs: { targetBranch: "feature-base" },
        },
    ]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        await setCustomSetting("plans", { autoMergeIntoTargetBranch: true }, "project", projectRoot);
        const hostedSession = makeHostedSession("unknown-active-target-workflow", projectRoot);
        hostedSession.setActiveExecutionWorkflow({
            planName: "targeted-plan",
            triageMeta: { planId: "plan-under-test" },
            executionAgent: "engineer",
            baselineTree: "tree4",
            projectRoot: "/repo",
            executionCwd: "/tmp/wt4",
            worktreeId: "wt4",
            worktreeBranch: "runwield/worktree/targeted-plan-wt4",
        });
        const started = await startActiveExecutionWorkflow({
            planName: "targeted-plan",
            triageMeta: { planId: PLAN_UNDER_TEST, targetBranch: "stale-target" },
            currentStatus: "ready_for_work",
            hostedSession,
            ports: createExecutionStartPorts(),
        });
        assertEquals(started.worktreeId === "wt4", false);
        assertEquals(started.worktreeBaseBranch, "feature-base");
        assertExists(started.worktreeId);
        assertEquals(
            (await findWorktreeRegistryEntryById(projectRoot, started.worktreeId))?.baseBranch,
            "feature-base",
        );
    });
});

test("startActiveExecutionWorkflow prompts once and uses CWD for non-Git in-place execution", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "non-git-plan", status: "ready_for_work" }], true);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("non-git-feature-workflow", projectRoot);
        hostedSession.setInteractionAdapter({
            requestInteraction: () => {
                prompts.push("consent");
                return Promise.resolve({ outcome: "selected", value: "proceed" });
            },
        });
        const prompts: string[] = [];
        const result = await startActiveExecutionWorkflow({
            planName: "non-git-plan",
            triageMeta: { planId: "plan-under-test", classification: "PLANNED_CHANGE" },
            currentStatus: "ready_for_work",
            hostedSession,
            ports: createExecutionStartPorts(),
        });

        assertEquals(prompts, ["consent"]);
        assertEquals(result.executionCwd, projectRoot);
        assertEquals(result.nonGitInPlace, true);
        assertEquals(result.worktreeId, undefined);
        assertEquals(hostedSession.getActiveExecutionWorkflow()?.nonGitInPlace, true);
        assertEquals(hostedSession.getActiveExecutionWorkflow()?.executionStarted, true);
        // The non-Git decision is durable Plan state, not just an event payload.
        const started = await checkoutPlanDocuments.open(projectRoot).load("non-git-plan");
        assertEquals(started?.attrs.status, "in_progress");
        assertEquals(started?.attrs.executionMode, "non_git_in_place");
    });
});

test("startActiveExecutionWorkflow cancels non-Git execution without consent", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "non-git-plan", status: "ready_for_work" }], true);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("non-git-feature-cancel-workflow", projectRoot);
        hostedSession.setInteractionAdapter({
            requestInteraction: () => {
                return Promise.resolve({ outcome: "selected", value: "cancel" });
            },
        });
        await assertRejects(
            () =>
                startActiveExecutionWorkflow({
                    planName: "non-git-plan",
                    triageMeta: { planId: PLAN_UNDER_TEST, classification: "PLANNED_CHANGE" },
                    currentStatus: "ready_for_work",
                    hostedSession,
                    ports: createExecutionStartPorts(),
                }),
            Error,
            "in-place execution was not approved",
        );
        assertEquals(hostedSession.getActiveExecutionWorkflow(), null);
        // Refusing consent leaves the Plan exactly where it was.
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("non-git-plan"))?.attrs.status,
            "ready_for_work",
        );
    });
});

test("startActiveExecutionWorkflow does not activate Frontend Engineer before non-Git consent commits", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "visual-plan", status: "ready_for_work" }], true);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("frontend-non-git-cancel-workflow", projectRoot);
        hostedSession.setInteractionAdapter({
            requestInteraction: () => {
                return Promise.resolve({ outcome: "selected", value: "cancel" });
            },
        });
        await assertRejects(
            () =>
                startActiveExecutionWorkflow({
                    planName: "visual-plan",
                    triageMeta: {
                        planId: PLAN_UNDER_TEST,
                        classification: "PLANNED_CHANGE",
                        executionAgent: "frontend-engineer",
                    },
                    currentStatus: "ready_for_work",
                    hostedSession,
                    ports: createExecutionStartPorts(),
                }),
            Error,
            "in-place execution was not approved",
        );

        assertEquals(hostedSession.getActiveExecutionWorkflow(), null);
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("visual-plan"))?.attrs.status,
            "ready_for_work",
        );
    });
});

test("readLatestPlanOutcome returns the latest plan_written outcome", () => {
    const messages: Parameters<typeof readLatestPlanOutcome>[0] = [
        {
            role: "toolResult",
            toolName: "plan_written",
            details: { planName: "first", outcome: "feedback" },
        },
        {
            role: "toolResult",
            toolName: "plan_written",
            content: [
                { type: "text", text: "approved" },
                { type: "image", data: "YXBwcm92ZWQ=", mimeType: "image/png" },
            ],
            details: {
                planName: "first",
                outcome: "approved_execute",
                triageMeta: { classification: "PLANNED_CHANGE" },
                feedback: "Keep the selected command.",
            },
        },
    ];
    assertEquals(readLatestPlanOutcome(messages), {
        outcome: "approved_execute",
        planName: "first",
        triageMeta: { classification: "PLANNED_CHANGE" },
        feedback: "Keep the selected command.",
        images: [{ base64: "YXBwcm92ZWQ=", mimeType: "image/png" }],
    });
});

test("extractAssistantOutput falls back to task_completed message details", () => {
    const messages: Parameters<typeof extractAssistantOutput>[0] = [
        {
            role: "assistant",
            content: [
                {
                    type: "tool_use",
                    name: "task_completed",
                    input: { message: "Implemented isolated worktree setup." },
                },
            ],
        },
        {
            role: "toolResult",
            toolName: "task_completed",
            details: {
                outcome: "task_completed",
                message: "Implemented isolated worktree setup.",
            },
        },
    ];

    assertEquals(extractAssistantOutput(messages), "Implemented isolated worktree setup.");
});

test("extractAssistantOutput handles legacy assistant text shapes", () => {
    assertEquals(
        extractAssistantOutput([{ role: "assistant", content: "Plain legacy summary." }]),
        "Plain legacy summary.",
    );
    assertEquals(
        extractAssistantOutput([{ role: "assistant", content: [{ contentText: "Content text summary." }] }]),
        "Content text summary.",
    );
});

test("finalizePlanImplementation checkpoints worktree changes before lifecycle completion", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "feature-plan", status: "in_progress" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        // A real worktree on a real branch. The checkpoint is RunWield's own policy — it
        // commits the Agent's work and refuses to return while the tree is still dirty —
        // so a stand-in returning a plausible SHA replaces the behaviour under test with
        // an assertion that the test itself wrote the answer.
        const worktree = await settleWorktreeAttempt(
            projectRoot,
            await createWorktreeGitArtifacts({ projectRoot, planName: "feature-plan", planId: PLAN_UNDER_TEST }),
        );
        await seedPlan(worktree.path, "feature-plan", "# feature-plan", {
            planId: PLAN_UNDER_TEST,
            status: "in_progress",
        });
        const branchHeadBefore = await git(projectRoot, ["rev-parse", `${worktree.branch}^{commit}`]);
        await fsWriteFile(`${worktree.path}/implemented.txt`, "the Agent's work\n");

        const executionContext: ExecutionContext = {
            planName: "feature-plan",
            triageMeta: { classification: "PLANNED_CHANGE" },
            executionAgent: "engineer",
            executionMode: "worktree",
            projectRoot,
            executionCwd: worktree.path,
            baselineTree: "attempt-tree",
            worktreeId: worktree.id,
            worktreeBranch: worktree.branch,
        };

        const result = await (
            await (
                await openCheckoutWorkflow({ cwd: projectRoot, planName: "feature-plan" })
            ).resumeAttempt({
                attemptId: executionContext?.packageAttemptId || executionContext?.worktreeId,
            })
        ).acceptCompletion({ executionReport: "- Implemented." });

        const branchHeadAfter = await git(projectRoot, ["rev-parse", `${worktree.branch}^{commit}`]);
        assertEquals(result, { implementationCommit: branchHeadAfter });
        assertEquals(branchHeadAfter === branchHeadBefore, false, "the Agent's work must be committed to the branch");
        // The checkpoint's own contract: nothing left behind in the worktree.
        assertEquals(await git(worktree.path, ["status", "--porcelain"]), "");
        const finalized = await checkoutPlanDocuments.open(worktree.path).load("feature-plan");
        assertEquals(finalized?.attrs.status, "implemented");
        assertEquals(finalized?.attrs.executionReport, "- Implemented.");
        assertEquals(finalized?.attrs.worktreeId, worktree.id);
        assertEquals(
            finalized?.attrs.executionBaselineTree,
            worktree.baseTree,
            "registry baseline wins over stale caller data",
        );
        assertEquals((await findWorktreeRegistryEntryById(projectRoot, worktree.id))?.status, "completed");
    });
});

test("finalizePlanImplementation restores missing execution_started before lifecycle completion", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "feature-plan", status: "ready_for_work" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const worktree = await settleWorktreeAttempt(
            projectRoot,
            await createWorktreeGitArtifacts({ projectRoot, planName: "feature-plan", planId: PLAN_UNDER_TEST }),
        );
        await seedPlan(worktree.path, "feature-plan", "# feature-plan", { status: "ready_for_work" });
        await fsWriteFile(`${worktree.path}/recovered.txt`, "work done before the marker was lost\n");

        const executionContext: ExecutionContext = {
            planName: "feature-plan",
            triageMeta: { classification: "PLANNED_CHANGE" },
            executionAgent: "engineer",
            executionMode: "worktree",
            projectRoot,
            executionCwd: worktree.path,
            baselineTree: "attempt-tree",
            worktreeId: worktree.id,
            worktreeBranch: worktree.branch,
        };

        await (
            await (
                await openCheckoutWorkflow({ cwd: projectRoot, planName: "feature-plan" })
            ).resumeAttempt({
                attemptId: executionContext?.packageAttemptId || executionContext?.worktreeId,
            })
        ).acceptCompletion({ executionReport: "- Implemented after marker recovery." });

        assertEquals(await git(worktree.path, ["status", "--porcelain"]), "");
        const finalized = await checkoutPlanDocuments.open(worktree.path).load("feature-plan");
        assertEquals(
            finalized?.attrs.status,
            "implemented",
            "implemented is unreachable from ready_for_work unless execution_started was restored first",
        );
        assertEquals((await findWorktreeRegistryEntryById(projectRoot, worktree.id))?.status, "completed");
    });
});

test("finalizePlanImplementation restores a Plan deleted and committed by the Engineer", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "deleted-plan", status: "ready_for_work" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("deleted-execution-plan", projectRoot);
        const executionContext = await startActiveExecutionWorkflow({
            planName: "deleted-plan",
            triageMeta: {
                classification: "PLANNED_CHANGE",
                planId: PLAN_UNDER_TEST,
                summary: "Keep the execution Plan durable.",
            },
            currentStatus: "ready_for_work",
            hostedSession,
            ports: createExecutionStartPorts(),
        });
        const worktreePath = executionContext.executionCwd;
        assertExists(worktreePath);
        const planPath = `${worktreePath}/docs/plans/deleted-plan.md`;
        const preparationCommit = await git(worktreePath, ["rev-parse", "HEAD"]);
        assertStringIncludes(await git(worktreePath, ["ls-files"]), "docs/plans/deleted-plan.md");
        const baseline = await checkoutPlanDocuments.open(worktreePath).load("deleted-plan");
        assertExists(baseline);
        const issuedMarkdown = mergeFrontMatterText(baseline.markdown, { summary: "Later owner metadata" });
        await fsWriteFile(planPath, issuedMarkdown);
        const issued = await checkoutPlanDocuments.open(worktreePath).load("deleted-plan");
        assertExists(issued);
        assertEquals(issued.revision === baseline.revision, false);

        await fsWriteFile(`${worktreePath}/implemented.txt`, "implementation survives\n");
        await fsRm(planPath);
        await git(worktreePath, ["add", "-A"]);
        await git(worktreePath, ["commit", "-m", "Engineer accidentally deletes Plan"]);
        assertEquals(await checkoutPlanDocuments.open(worktreePath).load("deleted-plan"), null);

        const expectedPlanBodyRevision = await getPlanRevisionForText(issued.body);
        const result = await (
            await (
                await openCheckoutWorkflow({ cwd: projectRoot, planName: "deleted-plan" })
            ).resumeAttempt({
                attemptId: executionContext?.packageAttemptId || executionContext?.worktreeId,
            })
        ).acceptCompletion({
            executionReport: "- Implemented without deleting lifecycle evidence.",
            expectedPlanRevision: issued.revision,
            expectedPlanBodyRevision,
        });

        assertEquals(typeof result.implementationCommit, "string");
        assertEquals(await git(worktreePath, ["status", "--porcelain"]), "");
        const finalized = await checkoutPlanDocuments.open(worktreePath).load("deleted-plan");
        assertEquals(finalized?.attrs.status, "implemented");
        assertEquals(finalized?.attrs.planId, PLAN_UNDER_TEST);
        assertEquals(finalized?.attrs.executionBaselineTree, executionContext.baselineTree);
        assertEquals(await git(worktreePath, ["merge-base", "--is-ancestor", preparationCommit, "HEAD"]), "");
    });
});

for (const status of ["in_progress", "ready_for_work"] as const) {
    test(`implementation restores a legacy Plan without an ID only when the registry proves a ready Plan (${status})`, async () => {
        const planName = "legacy-baseline";
        const projectRoot = await makeWorkflowProject([{ name: planName, status: "ready_for_work" }]);
        await withRetainedPlanFixture(projectRoot, async () => {
            const worktree = await settleWorktreeAttempt(
                projectRoot,
                await createWorktreeGitArtifacts({ projectRoot, planName, planId: PLAN_UNDER_TEST }),
            );
            const relativePath = "docs/plans/legacy-baseline.md";
            const planPath = join(worktree.path, relativePath);
            await fsMkdir(join(worktree.path, "docs", "plans"), { recursive: true });
            await fsWriteFile(planPath, injectFrontMatter("# Historical Plan body", { status }));
            await git(worktree.path, ["add", relativePath]);
            const baselineTree = await git(worktree.path, ["write-tree"]);
            await updateWorktreeRegistryEntry(projectRoot, worktree.id, { executionBaselineTree: baselineTree });
            await fsRm(planPath);
            const attempt = await (
                await openCheckoutWorkflow({ cwd: projectRoot, planName })
            ).resumeAttempt({
                attemptId: worktree.id,
            });
            if (status === "in_progress") {
                await assertRejects(
                    () => attempt.acceptCompletion({}),
                    Error,
                    "Execution baseline does not establish the selected Plan identity.",
                );
                assertEquals(await fsStat(planPath).catch((error) => error.code), "ENOENT");
                assertEquals((await findWorktreeRegistryEntryById(projectRoot, worktree.id))?.status, worktree.status);
                return;
            }
            const wrong = await settleWorktreeAttempt(
                projectRoot,
                await createWorktreeGitArtifacts({
                    projectRoot,
                    planName: "different-plan",
                    planId: "different-plan-id",
                }),
            );
            const restoreRequest = {
                executionCwd: worktree.path,
                planName,
                baselineTree,
                expectedPlanId: PLAN_UNDER_TEST,
            };
            const wrongLocator = await checkoutExecutionDocuments.restore({
                ...restoreRequest,
                attempt: { projectRoot, worktreeId: wrong.id },
            });
            assertEquals(wrongLocator.kind, "restore_failed");
            assertEquals(wrongLocator.reason, "Execution baseline does not establish the selected Plan identity.");
            assertEquals(await fsStat(planPath).catch((error) => error.code), "ENOENT");
            assertEquals((await findWorktreeRegistryEntryById(projectRoot, wrong.id))?.status, wrong.status);

            const otherTree = await git(wrong.path, ["rev-parse", "HEAD^{tree}"]);
            assertEquals(otherTree === baselineTree, false);
            await updateWorktreeRegistryEntry(projectRoot, worktree.id, { executionBaselineTree: otherTree });
            const wrongPinnedTree = await checkoutExecutionDocuments.restore({
                ...restoreRequest,
                attempt: { projectRoot, worktreeId: worktree.id },
            });
            assertEquals(wrongPinnedTree.kind, "restore_failed");
            assertEquals(wrongPinnedTree.reason, "Execution baseline does not establish the selected Plan identity.");
            assertEquals(await fsStat(planPath).catch((error) => error.code), "ENOENT");
            await updateWorktreeRegistryEntry(projectRoot, worktree.id, { executionBaselineTree: baselineTree });

            await attempt.acceptCompletion({});
            const settled = await checkoutPlanDocuments.open(worktree.path).load(planName);
            assertEquals(settled?.attrs.planId, PLAN_UNDER_TEST);
            assertEquals(settled?.attrs.status, "implemented");
            assertStringIncludes(settled?.body || "", "# Historical Plan body");
        });
    });
}

test("implementation completion refuses a concurrent metadata edit while restoring a missing Plan", async () => {
    await withProcessGlobalTestLock(async () => {
        const planName = "concurrent-plan";
        const projectRoot = await makeWorkflowProject([{ name: planName, status: "ready_for_work" }]);
        await withRetainedPlanFixture(projectRoot, async () => {
            const execution = await startActiveExecutionWorkflow({
                planName,
                triageMeta: { classification: "PLANNED_CHANGE", planId: PLAN_UNDER_TEST },
                currentStatus: "ready_for_work",
                hostedSession: makeHostedSession("concurrent-execution-plan", projectRoot),
                ports: createExecutionStartPorts(),
            });
            assertExists(execution.executionCwd);
            assertExists(execution.worktreeId);
            const worktree = execution.executionCwd;
            const plan = await checkoutPlanDocuments.open(worktree).load(planName);
            assertExists(plan?.revision);
            const relativePath = "docs/plans/concurrent-plan.md";
            const planPath = join(worktree, relativePath);
            const competingMarkdown = mergeFrontMatterText(plan.markdown, {
                summary: "Concurrent owner edit",
                targetBranch: "concurrent-owner-branch",
            });
            const attempt = await (
                await openCheckoutWorkflow({ cwd: projectRoot, planName })
            ).resumeAttempt({
                attemptId: execution.worktreeId,
            });
            const expectedPlanBodyRevision = await getPlanRevisionForText(plan.body);
            const head = await git(worktree, ["rev-parse", "HEAD"]);
            const priorAttempt = await findWorktreeRegistryEntryById(projectRoot, execution.worktreeId);
            await fsRm(planPath);
            const gitExecutable = Bun.which("git");
            assertExists(gitExecutable);
            const bin = await fsMkdtemp(join(tmpdir(), "runwield-plan-restore-git-"));
            const source = join(bin, "git-wrapper.mjs");
            await fsWriteFile(
                source,
                `import { writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
if (args[0] === "show" && args[1]?.endsWith(${JSON.stringify(":" + relativePath)})) {
    writeFileSync(${JSON.stringify(planPath)}, ${JSON.stringify(competingMarkdown)}, { flag: "wx" });
}
const result = spawnSync(${JSON.stringify(gitExecutable)}, args, { stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
`,
            );
            await writeRuntimeExecutableFixture(join(bin, "git"), source);
            const previousPath = process.env.PATH;
            process.env.PATH = [bin, previousPath].join(delimiter);
            try {
                await assertRejects(
                    () =>
                        attempt.acceptCompletion({
                            expectedPlanRevision: plan.revision,
                            expectedPlanBodyRevision,
                        }),
                    Error,
                    "The execution Plan changed since the implementation action was issued.",
                );
            } finally {
                if (previousPath === undefined) delete process.env.PATH;
                else process.env.PATH = previousPath;
                await fsRm(bin, { recursive: true, force: true });
            }
            assertEquals(await fsReadFile(planPath, "utf8"), competingMarkdown);
            assertEquals(await git(worktree, ["rev-parse", "HEAD"]), head);
            assertEquals(await findWorktreeRegistryEntryById(projectRoot, execution.worktreeId), priorAttempt);
        });
    });
});

test("finalizePlanImplementation fails closed without durable execution context", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "feature-plan", status: "ready_for_work" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        await assertRejects(
            async () =>
                (
                    await (await openCheckoutWorkflow({ cwd: projectRoot, planName: "feature-plan" })).resumeAttempt()
                ).acceptCompletion({}),
            Error,
            "durable execution context is missing",
        );
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("feature-plan"))?.attrs.status,
            "ready_for_work",
        );
    });
});

test("delivery confirmation requires a receipt for the current verified target", async () => {
    const planName = "previously-shared-target";
    const projectRoot = await makeWorkflowProject([
        { name: planName, status: "verified", attrs: { targetBranch: "release" } },
    ]);
    await withRetainedPlanFixture(projectRoot, async () => {
        const publishedCommit = await git(projectRoot, ["rev-parse", "HEAD"]);
        const targetBranch = await git(projectRoot, ["branch", "--show-current"]);
        const plan = await checkoutPlanDocuments.open(projectRoot).load(planName);
        assertExists(plan?.attrs.planId);
        await seedPlanController(
            projectRoot,
            { planName, planId: plan.attrs.planId },
            {
                publicationReceipt: { validatedCommit: publishedCommit, publishedCommit, targetBranch },
            },
        );
        const workflow = await openCheckoutWorkflow({ cwd: projectRoot, planName, planId: plan.attrs.planId });
        const progress = await workflow.readProgress({ confirmDelivery: true });
        assertExists(progress);
        assertEquals(progress.confirmedDelivery, undefined);
    });
});

test("a bound Workflow attempt cannot complete a replacement", async () => {
    const planName = "feature-plan";
    const projectRoot = await makeWorkflowProject([{ name: planName, status: "ready_for_work" }]);
    await withRetainedPlanFixture(projectRoot, async () => {
        const workflow = await openCheckoutWorkflow({ cwd: projectRoot, planName, planId: PLAN_UNDER_TEST });
        const first = await workflow.startOrResume({ executionCheckout: projectRoot });
        const firstId = first.state.worktreeId;
        assertExists(firstId);
        assertEquals((await first.readProgress()).attemptId, firstId);
        await updateWorktreeRegistryEntry(projectRoot, firstId, { status: "abandoned" });
        const replacement = await settleWorktreeAttempt(
            projectRoot,
            await createWorktreeGitArtifacts({
                projectRoot,
                planName,
                planId: PLAN_UNDER_TEST,
            }),
        );
        await seedPlan(replacement.path, planName, "# Replacement", {
            planId: PLAN_UNDER_TEST,
            status: "implemented",
        });

        await seedPlanController(
            replacement.path,
            { planName, planId: PLAN_UNDER_TEST },
            {
                validationCheckpoint: makeValidationCheckpoint({
                    attemptId: firstId,
                    generation: "old-attempt",
                    status: "implemented",
                    phase: "mechanical",
                    state: "paused",
                    pendingHostDecision: {
                        kind: "decision",
                        identity: { attemptId: firstId, generation: "old-attempt", kind: "decision", key: "retry:1" },
                        interaction: {
                            type: "select",
                            prompt: "Retry validation?",
                            options: [{ value: "retry", label: "Retry" }],
                        },
                    },
                }),
            },
        );

        await assertRejects(
            () => first.acceptCompletion({ executionReport: "Stale completion" }),
            Error,
            "recorded execution attempt changed",
        );
        const progress = await workflow.readProgress();
        assertEquals(progress?.attemptId, replacement.id);
        assertEquals(progress?.validation, undefined);
        assertEquals(progress?.pendingAction, undefined);
        assertEquals(
            progress?.facts.some((fact) => fact.kind === "validation_checkpoint"),
            false,
        );
        await assertRejects(() => first.readProgress(), Error, "recorded execution attempt changed");
        await assertRejects(
            () => workflow.readProgress({ attemptId: firstId }),
            Error,
            "recorded execution attempt changed",
        );
        const missingPlan = await openCheckoutWorkflow({ cwd: projectRoot, planName, planId: "different-plan" });
        assertEquals(await missingPlan.readProgress(), undefined);
        await assertRejects(() => missingPlan.resumeAttempt({ attemptId: replacement.id }), Error, "Plan not found");
        assertEquals((await checkoutPlanDocuments.open(replacement.path).load(planName))?.attrs.status, "implemented");
        assertEquals(
            (await checkoutPlanDocuments.open(replacement.path).load(planName))?.attrs.executionReport,
            undefined,
        );
    });
});

test("startActiveExecutionWorkflow records attempt timestamp only after execution starts", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "clock-plan", status: "ready_for_work" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("attempt-clock-workflow", projectRoot);
        const result = await startActiveExecutionWorkflow({
            planName: "clock-plan",
            triageMeta: { planId: "plan-under-test", classification: "PLANNED_CHANGE" },
            currentStatus: "ready_for_work",
            hostedSession,
            ports: { ...createExecutionStartPorts(), now: () => 4242 },
        });

        assertEquals(result.executionStarted, true);
        assertEquals(result.executionAttemptStartedAtMs, 4242);
        assertEquals(hostedSession.getActiveExecutionWorkflow()?.executionAttemptStartedAtMs, 4242);
    });
});

test("execution preparation ignores Plan body edits the user owns", async () => {
    const projectRoot = await makeWorkflowProject([
        { name: "body-plan", status: "ready_for_work", classification: "PLANNED_CHANGE" },
    ]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const stored = await checkoutPlanDocuments.open(projectRoot).load("body-plan");
        assertExists(stored);
        const hostedSession = makeHostedSession("exec-body", projectRoot);
        hostedSession.setEventSink((event: RuntimeEventDraft) => {
            if (event.type === "system_status" && event.message === "Preparing the implementation target...") {
                fsWriteFileSync(stored.path, `${stored.markdown}\n\nEdited in another editor.\n`);
            }
        });

        const result = await startActiveExecutionWorkflow({
            planName: "body-plan",
            triageMeta: { planId: PLAN_UNDER_TEST, classification: "PLANNED_CHANGE" },
            currentStatus: "ready_for_work",
            hostedSession,
            ports: createExecutionStartPorts(),
        });

        assertEquals(result.planName, "body-plan");
        // The body edit reached the execution copy rather than being reverted or rejected.
        assertExists(result.executionCwd);
        const executionPlan = await checkoutPlanDocuments.open(result.executionCwd).load("body-plan");
        assertStringIncludes(String(executionPlan?.markdown), "Edited in another editor.");
    });
});

test("execution preparation still refuses when lifecycle front matter drifts", async () => {
    const projectRoot = await workflowRepo.checkout({ prefix: "runwield-exec-fm-" });
    return await withRetainedPlanFixture(projectRoot, async () => {
        try {
            await seedPlan(projectRoot, "fm-plan", "# FM Plan\n", {
                planId: "plan-fm",
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
                summary: "s",
                affectedPaths: [],
            });
            const stored = await checkoutPlanDocuments.open(projectRoot).load("fm-plan");
            assertExists(stored);
            const hostedSession = makeHostedSession("exec-fm", projectRoot);

            await assertRejects(
                () =>
                    startActiveExecutionWorkflow({
                        planName: "fm-plan",
                        triageMeta: { planId: "plan-fm", classification: "PLANNED_CHANGE" },
                        currentStatus: "ready_for_work",
                        hostedSession,
                        ports: {
                            ...createExecutionStartPorts(),
                            probeGitRepository: () => Promise.resolve({ ok: true, state: "work_tree", cwd: "" }),
                            resolveCurrentCheckoutBranch: () => Promise.resolve("main"),
                            findReusableWorktree: () => Promise.resolve(null),
                            // Front matter drifted on disk between the locked read and the
                            // read that materializes the Plan. Drift it in the markdown, the
                            // way a real edit would: attrs are derived from those bytes, so a
                            // fixture that changes attrs alone cannot happen in practice.
                            loadCanonicalExecutionPlanSource: () =>
                                Promise.resolve(
                                    /** @type {any} */ {
                                        kind: "loaded",
                                        path: stored?.path,
                                        relativePath: "docs/plans/fm-plan.md",
                                        markdown: String(stored?.markdown).replace(
                                            'status: "ready_for_work"',
                                            'status: "on_hold"',
                                        ),
                                        attrs: { ...stored?.attrs, status: "on_hold" },
                                    },
                                ),
                        },
                    }),
                Error,
                "front matter change",
            );
        } finally {
            await fsRm(projectRoot, { recursive: true }).catch(() => {});
        }
    });
});

test("runPlanningAgent records a known Plan name before the planning turn starts", async () => {
    await withRuntimeCommandFixture("workflow-planning-plan-name-", async ({ setModelResponseFactory }) => {
        const projectRoot = await makeWorkflowProject([{ name: "resumed-plan", status: "draft" }]);
        return await withRetainedPlanFixture(projectRoot, async () => {
            const { hostedSession, sessionManager } = makeAgentHostedSession(
                "workflow-planning-plan-name",
                projectRoot,
            );
            let planNameDuringTurn: string | null = null;
            setModelResponseFactory(() => {
                planNameDuringTurn = hostedSession.getWorkflowContext()?.planName ?? null;
                return fauxAssistantMessage(fauxText("Acknowledged; nothing to finalize yet."));
            });

            try {
                const result = await runPlanningAgent({
                    agentName: "planner",
                    initialRequest: "Resume the draft Plan.",
                    triageMeta: {},
                    hostedSession,
                    sessionManager,
                    planName: "resumed-plan",
                });

                assertEquals(result.outcome, "no_call");
                // The pointer has to exist *before* the turn: compaction fires mid-turn, and
                // one recorded only on the way out is exactly the one that goes missing.
                assertEquals(planNameDuringTurn, "resumed-plan");
                assertEquals(hostedSession.getWorkflowContext()?.planName, "resumed-plan");
            } finally {
                hostedSession.dispose();
            }
        });
    });
});

test("runPlanningAgent leaves workflow Plan context alone when no Plan name is known", async () => {
    await withRuntimeCommandFixture("workflow-planning-no-plan-name-", async ({ setModelResponseFactory }) => {
        const projectRoot = await makeWorkflowProject([{ name: "unrelated-plan", status: "draft" }]);
        return await withRetainedPlanFixture(projectRoot, async () => {
            const { hostedSession, sessionManager } = makeAgentHostedSession(
                "workflow-planning-no-plan-name",
                projectRoot,
            );
            setModelResponseFactory(() => fauxAssistantMessage(fauxText("Still gathering context.")));

            try {
                await runPlanningAgent({
                    agentName: "planner",
                    initialRequest: "Plan something new.",
                    triageMeta: {},
                    hostedSession,
                    sessionManager,
                });

                assertEquals(hostedSession.getWorkflowContext()?.planName, undefined);
            } finally {
                hostedSession.dispose();
            }
        });
    });
});

test("startActiveExecutionWorkflow captures baseline after first Plan materialization and records metric", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "p", status: "ready_for_work" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("baseline-after-plan-restore", projectRoot);
        // The target commit has no Plan: initial materialization must use the approved
        // source and capture the baseline afterwards. A stale Session is not authority.
        hostedSession.setActiveExecutionWorkflow({
            planName: "p",
            triageMeta: { planId: PLAN_UNDER_TEST },
            executionAgent: "engineer",
            executionMode: "worktree",
            baselineTree: "stale-tree-without-plan",
            projectRoot: hostedSession.cwd,
            executionCwd: "/not-a-registered-attempt",
            worktreeId: "retired",
            worktreeBranch: "worktree/retired",
            worktreeBaseBranch: "main",
        });
        /** @type {string[]} */
        const order: string[] = [];
        /** @type {any[]} */
        let planFileMaterialized: boolean | undefined;

        const result = await startActiveExecutionWorkflow({
            planName: "p",
            triageMeta: { planId: PLAN_UNDER_TEST },
            currentStatus: "ready_for_work",
            hostedSession,
            ports: {
                ...createExecutionStartPorts(),
                loadCanonicalExecutionPlanSource: (root, name) => {
                    // Observe the ordering, then read the real Plan: a synthetic source
                    // disagrees with the file on disk and trips the front-matter guard.
                    order.push("load-source");
                    return checkoutExecutionDocuments.inspect(root, name);
                },
                recordWorkflowMetric: async (metric, cwd) => {
                    const saved = await createExecutionStartPorts().recordWorkflowMetric(metric, cwd);
                    const details = saved.details;
                    planFileMaterialized = Boolean(
                        details &&
                        typeof details === "object" &&
                        !Array.isArray(details) &&
                        details.planFileMaterialized === true,
                    );
                    return saved;
                },
            },
        });

        assertEquals(order, ["load-source", "load-source", "load-source"]);
        assertEquals(planFileMaterialized, true);
        // The ordering used to be asserted by spying on the Plan restore and the baseline
        // capture. It did not need to be: a baseline that contains the restored Plan can
        // only have been captured after the restore, and a stale baseline recorded on the
        // session proves it was recomputed. The evidence below says both, without making
        // either step replaceable.
        assertEquals(result.baselineTree !== "stale-tree-without-plan", true);
        assertExists(result.executionCwd);
        assertExists(result.baselineTree);
        const baselineFiles = await git(result.executionCwd, [
            "ls-tree",
            "-r",
            "--name-only",
            /** @type {string} */ result.baselineTree,
        ]);
        assertStringIncludes(baselineFiles, "docs/plans/p.md");
    });
});

test("retained Workflow finds the exact Sequence child behind a prefixed checkout alias", async () => {
    const childId = plans.identity.parse("sequence-child");
    assertExists(childId);
    const parentId = "sequence-parent";
    const root = await makeWorkflowProject([
        { name: "alias", attrs: { planId: `01-${childId}`, status: "verified" } },
        { name: "sequence", classification: "PROJECT", attrs: { planId: parentId, type: "sequence" } },
    ]);
    await withRetainedPlanFixture(root, async () => {
        const parent = await settleWorktreeAttempt(
            root,
            await createWorktreeGitArtifacts({ projectRoot: root, planName: "sequence", planId: parentId }),
        );
        await seedPlan(parent.path, "sequence", "# Sequence", {
            planId: parentId,
            classification: "PROJECT",
            type: "sequence",
        });
        await seedPlan(parent.path, "sequence/01-child", "# Exact child", {
            planId: childId,
            classification: "PLANNED_CHANGE",
            parentPlan: "sequence",
            status: "draft",
        });
        const checkout = projects.checkout.inspect(root);
        if (checkout.kind !== "existing") throw new Error("Retained fixture requires an admitted Project.");
        const progress = await openHostProjectWorkflows(checkout.identity.projectId, { admitted: checkout.identity })
            .forPlan(childId)
            .readProgress();
        assertEquals(progress?.planId, childId);
        assertEquals(progress?.status, "draft");
    });
});

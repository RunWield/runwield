import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import process from "node:process";
import {
    planFixtureJournalDirectory,
    seedPlan,
    seedPlanState,
} from "../../../src/shared/testing/plan-state-fixture.ts";
import { savePlanWithReadiness } from "../../../src/shared/testing/ready-plan-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { HostedSession } from "@runwield/session-runtime/host";
import { defineCommittedGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import {
    checkpointExecutionPreparation,
    hasExecutionChangesSince,
    removeWorktreeGitArtifacts,
} from "@runwield/project-runtime/test-fixtures";
import { createWorktreeGitArtifacts, settleWorktreeAttempt } from "../../../src/shared/testing/legacy-worktree.ts";
import { updateEntry as updateWorktreeRegistryEntry } from "@runwield/project-runtime/test-fixtures";
import { executePlan } from "@runwield/session-runtime/host/interactive-workflow";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { captureWorktreeTree } from "@runwield/project-runtime/git-snapshot";
import { runInitCommand } from "../../../apps/cli/cmd/init/index.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { recordTutorialContext } from "@runwield/session-runtime/transcript";
import { createInitialTutorialContext } from "../../../apps/tui/onboarding-content.ts";
import { publishExecutionWorktreeIsolated } from "@runwield/workflow/isolated-publication";
import { RUNWIELD_GITIGNORE_BLOCK } from "@runwield/project-runtime/owned-paths";
import { type PlanFrontMatter, parsePlanFrontMatter } from "@runwield/plans/format";
import { seedPlan as savePlan } from "../../../src/shared/testing/plan-state-fixture.ts";

interface RuntimeStatusEvent {
    type?: string;
    message?: string;
}

interface TestPlanDescriptor {
    name: string;
    status?: PlanFrontMatter["status"];
    attrs?: Partial<PlanFrontMatter>;
}

const workflowRepo = defineCommittedGitFixture();

const PLAN_ID = "execution-progress-plan";

function messagesFrom(events: RuntimeStatusEvent[]): string[] {
    return events
        .map((event) => (typeof event.message === "string" ? event.message : ""))
        .filter((message) => message.length > 0);
}

function assertMessageOrder(messages: string[], expected: string[]): void {
    let cursor = -1;
    for (const expectedMessage of expected) {
        const nextIndex = messages.findIndex((message, index) => index > cursor && message.includes(expectedMessage));
        assert(
            nextIndex > cursor,
            `Expected message after index ${cursor}: ${expectedMessage}\n${messages.join("\n")}`,
        );
        cursor = nextIndex;
    }
}

async function makeWorkflowProject(plans: TestPlanDescriptor[]): Promise<string> {
    const cwd = await workflowRepo.checkout({ prefix: "runwield-execution-progress-" });
    return await withRetainedPlanFixture(cwd, async () => {
        for (const [index, plan] of plans.entries()) {
            await seedPlan(cwd, plan.name, `# ${plan.name}`, {
                classification: "PLANNED_CHANGE",
                status: plan.status || "ready_for_work",
                summary: plan.name,
                affectedPaths: [],
                planId: index === 0 ? PLAN_ID : `${PLAN_ID}-${index}`,
                ...plan.attrs,
            });
        }
        return cwd;
    });
}

function makeHostedSession(id: string, cwd: string, events: RuntimeStatusEvent[]): HostedSession {
    const hostedSession = new HostedSession({
        id,
        cwd,
        eventSink: (event) => {
            if ("message" in event && typeof event.message === "string") {
                events.push({ type: event.type, message: event.message });
            }
        },
    });
    const sessionManager = SessionManager.inMemory(cwd);
    hostedSession.setRootSessionManager(sessionManager);
    return hostedSession;
}

test("execution preparation progress reports fresh worktree setup before launching Engineer", async () => {
    await withRuntimeCommandFixture("execution-progress-fresh-", async ({ setModelMessages }) => {
        setModelMessages([fauxAssistantMessage(fauxText("Execution remains paused in the fixture."))]);
        const projectRoot = await makeWorkflowProject([
            {
                name: "fresh-progress",
            },
        ]);
        return await withRetainedPlanFixture(projectRoot, async () => {
            await fsWriteFile(join(projectRoot, ".gitignore"), ".wld/\n");
            const events: RuntimeStatusEvent[] = [];
            const hostedSession = makeHostedSession("fresh-progress", projectRoot, events);
            const originalWarn = console.warn;
            console.warn = () => {};
            let executionCwd = "";
            try {
                await executePlan({
                    planName: "fresh-progress",
                    triageMeta: { planId: PLAN_ID, classification: "PLANNED_CHANGE" },
                    hostedSession,
                });

                const workflow = hostedSession.getActiveExecutionWorkflow();
                assert(workflow);
                assert(typeof workflow.executionCwd === "string");
                assert(typeof workflow.worktreeBranch === "string");
                executionCwd = workflow.executionCwd;
                const messages = messagesFrom(events);
                assertMessageOrder(messages, [
                    "=== Executing Plan: fresh-progress ===",
                    "Preparing the implementation target...",
                    "Creating the worktree from base branch",
                    `Created worktree ${workflow.worktreeBranch} from base branch`,
                    "Copying the Plan into the worktree...",
                    "Copied the Plan into the worktree.",
                    "Marking the Plan as in progress...",
                    "Starting Plan Engineer...",
                ]);
                assert(
                    messages.some(
                        (message) => message.includes(".wld/settings.json") && message.includes(".wld/agents/"),
                    ),
                    `Expected execution preparation to report broad .wld/ ignore rule.\n${messages.join("\n")}`,
                );
                // An `engineer`-owned Plan runs under the workflow-only Plan Engineer.
                assertEquals(hostedSession.getRootAgentName(), "plan-engineer");
                const executionPlan = await checkoutPlanDocuments.open(executionCwd).load("fresh-progress");
                assertEquals(executionPlan?.attrs.status, "in_progress");
            } finally {
                console.warn = originalWarn;
                hostedSession.dispose();
                if (executionCwd) {
                    await removeWorktreeGitArtifacts({ projectRoot, path: executionCwd, force: true }).catch(
                        () => undefined,
                    );
                }
                await fsRm(projectRoot, { recursive: true }).catch(() => undefined);
            }
        });
    });
});

test("execution from a linked worktree checkpoints the selected Plan even when Git excludes it", async () => {
    const projectRoot = await makeWorkflowProject([]);
    const planName = "excluded-plan";
    const planPath = `docs/plans/${planName}.md`;
    const sourceCwd = join(projectRoot, ".worktrees", "planning");
    const hostedSession = makeHostedSession(planName, sourceCwd, []);
    let executionCwd = "";
    try {
        await git(projectRoot, ["worktree", "add", "-b", "planning", sourceCwd]);
        await withRetainedPlanFixture(sourceCwd, async () => {
            await fsWriteFile(join(projectRoot, ".git", "info", "exclude"), `/${planPath}\n`);
            await savePlan(sourceCwd, planName, "# Excluded Plan", {
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
                summary: "Excluded Plan",
                planId: PLAN_ID,
            });
            assertEquals(await git(sourceCwd, ["check-ignore", planPath]), planPath);

            const workflow = await startActiveExecutionWorkflow({
                planName,
                triageMeta: { planId: PLAN_ID, classification: "PLANNED_CHANGE" },
                currentStatus: "ready_for_work",
                host: sessionExecutionPreparationHost(hostedSession),
            });
            assert(workflow.executionCwd);
            executionCwd = workflow.executionCwd;
            assertEquals((await checkoutPlanDocuments.open(executionCwd).load(planName))?.attrs.status, "in_progress");
            assertEquals(
                parsePlanFrontMatter(await git(executionCwd, ["show", `HEAD:${planPath}`])).attrs.status,
                "in_progress",
            );
            assertEquals(
                parsePlanFrontMatter(await git(executionCwd, ["show", `${workflow.baselineTree}:${planPath}`])).attrs
                    .status,
                "ready_for_work",
            );
            assertEquals(await git(sourceCwd, ["check-ignore", planPath]), planPath);
            assertEquals(await git(sourceCwd, ["ls-files", "--", planPath]), "");
        });
    } finally {
        hostedSession.dispose();
        if (executionCwd) await removeWorktreeGitArtifacts({ projectRoot, path: executionCwd, force: true });
        await fsRm(projectRoot, { recursive: true, force: true });
    }
});

test("execution preparation progress reports reused worktree without claiming creation", async () => {
    const projectRoot = await makeWorkflowProject([
        {
            name: "reuse-progress",
        },
    ]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const events: RuntimeStatusEvent[] = [];
        const hostedSession = makeHostedSession("reuse-progress", projectRoot, events);
        let executionCwd = "";
        try {
            const firstWorkflow = await startActiveExecutionWorkflow({
                planName: "reuse-progress",
                triageMeta: { planId: PLAN_ID, classification: "PLANNED_CHANGE" },
                currentStatus: "ready_for_work",
                host: sessionExecutionPreparationHost(hostedSession),
            });
            executionCwd = firstWorkflow.executionCwd || "";
            const inProgressPlan = await checkoutPlanDocuments.open(projectRoot).load("reuse-progress");
            assert(inProgressPlan);
            await seedPlanState(
                projectRoot,
                "reuse-progress",
                {
                    status: "ready_for_work",
                },
                {},
                {
                    expectedRevision: inProgressPlan.revision,
                },
            );
            events.length = 0;

            await startActiveExecutionWorkflow({
                planName: "reuse-progress",
                triageMeta: { planId: PLAN_ID, classification: "PLANNED_CHANGE" },
                currentStatus: "ready_for_work",
                host: sessionExecutionPreparationHost(hostedSession),
            });

            const messages = messagesFrom(events);
            assertStringIncludes(messages.join("\n"), `Reusing worktree ${firstWorkflow.worktreeBranch}`);
            assertEquals(
                messages.some((message) => message.includes("Creating the worktree")),
                false,
            );
        } finally {
            if (executionCwd) {
                await removeWorktreeGitArtifacts({ projectRoot, path: executionCwd, force: true }).catch(
                    () => undefined,
                );
            }
            await fsRm(projectRoot, { recursive: true }).catch(() => undefined);
        }
    });
});

test("restart resumes a dirty ready-for-work worktree without repeating preparation", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "restart-progress" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const events: RuntimeStatusEvent[] = [];
        const hostedSession = makeHostedSession("restart-progress", projectRoot, events);
        let resumedSession: HostedSession | undefined;
        let executionCwd = "";
        try {
            const worktree = await settleWorktreeAttempt(
                projectRoot,
                await createWorktreeGitArtifacts({
                    projectRoot,
                    planName: "restart-progress",
                    planId: PLAN_ID,
                }),
            );
            executionCwd = worktree.path;
            await seedPlan(worktree.path, "restart-progress", "# restart-progress", {
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
                summary: "restart-progress",
                affectedPaths: ["implemented.txt"],
                planId: PLAN_ID,
            });
            await fsWriteFile(`${worktree.path}/implemented.txt`, "Agent work survived the restart.\n");
            const poisonedBaseline = await captureWorktreeTree(worktree.path);
            await updateWorktreeRegistryEntry(projectRoot, worktree.id, {
                status: "active",
                executionBaselineTree: poisonedBaseline,
            });
            const headBefore = await git(worktree.path, ["rev-parse", "HEAD"]);

            const workflow = await startActiveExecutionWorkflow({
                planName: "restart-progress",
                triageMeta: {
                    planId: PLAN_ID,
                    classification: "PLANNED_CHANGE",
                    worktreeId: worktree.id,
                    worktreePath: worktree.path,
                    worktreeBranch: worktree.branch,
                    worktreeBaseBranch: worktree.baseBranch,
                    worktreeStatus: "active",
                },
                currentStatus: "ready_for_work",
                host: sessionExecutionPreparationHost(hostedSession),
            });

            const executionPlan = await checkoutPlanDocuments.open(worktree.path).load("restart-progress");
            assertEquals(executionPlan?.attrs.status, "in_progress");
            assertEquals(
                await fsReadFile(`${worktree.path}/implemented.txt`, "utf8"),
                "Agent work survived the restart.\n",
            );
            assertEquals(
                workflow.baselineTree,
                worktree.baseTree,
                "the dirty recovery snapshot cannot become the baseline",
            );
            const headAfter = await git(worktree.path, ["rev-parse", "HEAD"]);
            assertEquals(headAfter, headBefore, "resume must not checkpoint unreviewed Agent files as setup");
            const messages = messagesFrom(events);
            assertStringIncludes(messages.join("\n"), `Reusing worktree ${worktree.branch}`);

            // Mirror the durable residue left by the old failure: the Plan Event landed,
            // the registry contains a tree captured after the Agent edits, and the
            // execution-worktree journal still says recovery is needed.
            await updateWorktreeRegistryEntry(projectRoot, worktree.id, {
                status: "active",
                executionBaselineTree: poisonedBaseline,
            });
            const recoveryDirectory = planFixtureJournalDirectory(worktree.path);
            const recoveryPath = `${recoveryDirectory}/interrupted-restart.json`;
            await fsMkdir(recoveryDirectory, { recursive: true });
            await fsWriteFile(
                recoveryPath,
                JSON.stringify({
                    version: 1,
                    transitionId: "interrupted-restart",
                    operation: "execution_preparation",
                    planName: "restart-progress",
                    state: "needs_recovery",
                    resources: [
                        { kind: "plan", id: "restart-progress" },
                        { kind: "attempt", id: worktree.id },
                    ],
                    completedEffects: [
                        {
                            effect: "git_worktree_reused",
                            proof: { worktreeId: worktree.id, path: worktree.path, branch: worktree.branch },
                        },
                        {
                            effect: "worktree_registry_updated",
                            proof: { worktreeId: worktree.id, status: "active" },
                        },
                        { effect: "plan_event_recorded", proof: { planName: "restart-progress" } },
                    ],
                }),
            );
            resumedSession = makeHostedSession("restart-progress-after-failure", projectRoot, []);
            const resumedWorkflow = await startActiveExecutionWorkflow({
                planName: "restart-progress",
                triageMeta: {
                    planId: PLAN_ID,
                    classification: "PLANNED_CHANGE",
                    worktreeId: worktree.id,
                    worktreePath: worktree.path,
                    worktreeBranch: worktree.branch,
                    worktreeBaseBranch: worktree.baseBranch,
                    worktreeStatus: "active",
                },
                currentStatus: "in_progress",
                host: sessionExecutionPreparationHost(resumedSession),
            });
            assertEquals(resumedWorkflow.baselineTree, worktree.baseTree);
            assertEquals(
                await fsStat(recoveryPath)
                    .then(() => true)
                    .catch(() => false),
                false,
            );
        } finally {
            resumedSession?.dispose();
            hostedSession.dispose();
            if (executionCwd) {
                await removeWorktreeGitArtifacts({ projectRoot, path: executionCwd, force: true }).catch(
                    () => undefined,
                );
            }
            await fsRm(projectRoot, { recursive: true }).catch(() => undefined);
        }
    });
});

test("restart accepts an existing Plan-only preparation commit", async () => {
    const projectRoot = await makeWorkflowProject([{ name: "prepared-restart" }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("prepared-restart", projectRoot, []);
        let executionCwd = "";
        try {
            const worktree = await settleWorktreeAttempt(
                projectRoot,
                await createWorktreeGitArtifacts({
                    projectRoot,
                    planName: "prepared-restart",
                    planId: PLAN_ID,
                }),
            );
            executionCwd = worktree.path;
            await seedPlan(worktree.path, "prepared-restart", "# prepared-restart", {
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
                summary: "prepared-restart",
                affectedPaths: ["implemented.txt"],
                planId: PLAN_ID,
            });
            const firstPreparation = await checkpointExecutionPreparation({
                worktreePath: worktree.path,
                branch: worktree.branch,
                baseCommit: worktree.baseCommit,
                planName: "prepared-restart",
                planRelativePath: "docs/plans/prepared-restart.md",
            });
            await updateWorktreeRegistryEntry(projectRoot, worktree.id, {
                status: "active",
                executionBaselineTree: worktree.baseTree,
            });

            const workflow = await startActiveExecutionWorkflow({
                planName: "prepared-restart",
                triageMeta: {
                    planId: PLAN_ID,
                    classification: "PLANNED_CHANGE",
                    worktreeId: worktree.id,
                    worktreePath: worktree.path,
                    worktreeBranch: worktree.branch,
                    worktreeBaseBranch: worktree.baseBranch,
                    worktreeStatus: "active",
                },
                currentStatus: "ready_for_work",
                host: sessionExecutionPreparationHost(hostedSession),
            });

            assertEquals(
                (await checkoutPlanDocuments.open(worktree.path).load("prepared-restart"))?.attrs.status,
                "in_progress",
            );
            assertEquals(workflow.baselineTree, worktree.baseTree);
            assertEquals(
                await git(worktree.path, ["merge-base", "--is-ancestor", firstPreparation.preparationCommit, "HEAD"]),
                "",
            );
            assertEquals(
                await git(worktree.path, ["diff", "--name-only", `${worktree.baseCommit}..HEAD`]),
                ".gitignore\ndocs/plans/prepared-restart.md",
            );
            assertEquals(await git(worktree.path, ["status", "--porcelain"]), "");
        } finally {
            hostedSession.dispose();
            if (executionCwd) {
                await removeWorktreeGitArtifacts({ projectRoot, path: executionCwd, force: true }).catch(
                    () => undefined,
                );
            }
            await fsRm(projectRoot, { recursive: true }).catch(() => undefined);
        }
    });
});

for (const checkpointed of [false, true]) {
    test(`child preparation preserves parent edits in a reused ${checkpointed ? "prepared" : "planning"} worktree`, async () => {
        const parentName = "usage";
        const planName = "usage/01-recording";
        const parentPath = "docs/plans/usage.md";
        const childPath = `docs/plans/${planName}.md`;
        const projectRoot = await makeWorkflowProject([
            { name: planName, attrs: { parentPlan: parentName } },
            { name: parentName, attrs: { classification: "PROJECT" } },
        ]);
        return await withRetainedPlanFixture(projectRoot, async () => {
            const hostedSession = makeHostedSession(`parent-edit-${checkpointed}`, projectRoot, []);
            let executionCwd = "";
            try {
                await git(projectRoot, ["add", "docs/plans"]);
                await git(projectRoot, ["commit", "-m", "Approved Plan family"]);
                const worktree = await settleWorktreeAttempt(
                    projectRoot,
                    await createWorktreeGitArtifacts({ projectRoot, planName, planId: PLAN_ID }),
                );
                executionCwd = worktree.path;
                const parent = await checkoutPlanDocuments.open(worktree.path).load(parentName);
                assert(parent);
                const revisedParent = `${parent.markdown}\nRecording remains opt-in, as requested by the owner.\n`;
                await fsWriteFile(parent.path, revisedParent);
                if (checkpointed) {
                    await checkpointExecutionPreparation({
                        worktreePath: worktree.path,
                        branch: worktree.branch,
                        baseCommit: worktree.baseCommit,
                        planName,
                        planRelativePath: childPath,
                        relatedPlanPaths: [parentPath],
                    });
                    // A subsequent planning edit must survive restarting preparation too.
                    await fsWriteFile(parent.path, `${revisedParent}\nMetrics must never block delivery.\n`);
                }
                const expectedParent = await fsReadFile(parent.path, "utf8");
                await updateWorktreeRegistryEntry(projectRoot, worktree.id, {
                    status: checkpointed ? "active" : "planning",
                });

                const workflow = await startActiveExecutionWorkflow({
                    planName,
                    triageMeta: { planId: PLAN_ID, classification: "PLANNED_CHANGE", parentPlan: parentName },
                    currentStatus: "ready_for_work",
                    host: sessionExecutionPreparationHost(hostedSession),
                });

                assertEquals(workflow.executionCwd, worktree.path);
                assertEquals(workflow.executionStarted, true);
                assertEquals(
                    (await checkoutPlanDocuments.open(worktree.path).load(planName))?.attrs.status,
                    "in_progress",
                );
                assertEquals(await fsReadFile(parent.path, "utf8"), expectedParent);
                assertEquals(await git(worktree.path, ["show", `HEAD:${parentPath}`]), expectedParent.trim());
                assertEquals(await git(worktree.path, ["status", "--porcelain"]), "");
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load(parentName))?.markdown,
                    parent.markdown,
                );
            } finally {
                hostedSession.dispose();
                if (executionCwd) {
                    await removeWorktreeGitArtifacts({ projectRoot, path: executionCwd, force: true }).catch(
                        () => undefined,
                    );
                }
                await fsRm(projectRoot, { recursive: true }).catch(() => undefined);
            }
        });
    });
}

test("reused child preparation does not require a local copy of its parent", async () => {
    const planName = "epic/01-child";
    const projectRoot = await makeWorkflowProject([{ name: planName, attrs: { parentPlan: "epic" } }]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("child-only-planning", projectRoot, []);
        let executionCwd = "";
        try {
            await git(projectRoot, ["add", "docs/plans"]);
            await git(projectRoot, ["commit", "-m", "Child Plan"]);
            const worktree = await settleWorktreeAttempt(
                projectRoot,
                await createWorktreeGitArtifacts({ projectRoot, planName, planId: PLAN_ID }),
            );
            executionCwd = worktree.path;
            await updateWorktreeRegistryEntry(projectRoot, worktree.id, { status: "planning" });

            const workflow = await startActiveExecutionWorkflow({
                planName,
                triageMeta: { planId: PLAN_ID, classification: "PLANNED_CHANGE", parentPlan: "epic" },
                currentStatus: "ready_for_work",
                host: sessionExecutionPreparationHost(hostedSession),
            });

            assertEquals(workflow.executionStarted, true);
            assertEquals(workflow.executionCwd, worktree.path);
            assertEquals(await git(worktree.path, ["status", "--porcelain"]), "");
            assertEquals(await checkoutPlanDocuments.open(worktree.path).load("epic"), null);
        } finally {
            hostedSession.dispose();
            if (executionCwd) {
                await removeWorktreeGitArtifacts({ projectRoot, path: executionCwd, force: true }).catch(
                    () => undefined,
                );
            }
            await fsRm(projectRoot, { recursive: true }).catch(() => undefined);
        }
    });
});

test("execution starts with registered sibling scope moves and leftover planning documents", async () => {
    const planName = "remote/03-writer";
    const siblingName = "remote/04-history";
    const projectRoot = await makeWorkflowProject([
        { name: planName, attrs: { parentPlan: "remote" } },
        { name: siblingName, status: "draft", attrs: { parentPlan: "remote" } },
        { name: "legacy-plan" },
    ]);
    return await withRetainedPlanFixture(projectRoot, async () => {
        const hostedSession = makeHostedSession("planning-document-recovery", projectRoot, []);
        const worktrees: string[] = [];
        try {
            await git(projectRoot, ["add", "docs/plans"]);
            await git(projectRoot, ["commit", "-m", "Planning baseline"]);
            const siblingWorktree = await settleWorktreeAttempt(
                projectRoot,
                await createWorktreeGitArtifacts({
                    projectRoot,
                    planName: siblingName,
                    planId: `${PLAN_ID}-1`,
                }),
            );
            worktrees.push(siblingWorktree.path);
            await updateWorktreeRegistryEntry(projectRoot, siblingWorktree.id, { status: "planning" });
            const worktree = await settleWorktreeAttempt(
                projectRoot,
                await createWorktreeGitArtifacts({
                    projectRoot,
                    planName,
                    planId: PLAN_ID,
                }),
            );
            worktrees.push(worktree.path);
            await updateWorktreeRegistryEntry(projectRoot, worktree.id, { status: "planning" });
            const sibling = await checkoutPlanDocuments.open(worktree.path).load(siblingName);
            assert(sibling);
            await fsWriteFile(sibling.path, `${sibling.markdown}\nUse the laptop-owned save bridge from child 03.\n`);
            const legacy = await checkoutPlanDocuments.open(worktree.path).load("legacy-plan");
            assert(legacy);
            await seedPlanState(
                worktree.path,
                "legacy-plan",
                { status: "draft" },
                {},
                {
                    expectedRevision: legacy.revision,
                },
            );
            await seedPlan(worktree.path, "save-proof", "# Earlier planning proof\n", {
                status: "ready_for_work",
                planId: "earlier-proof",
            });
            // The reported attempt included both staged and unstaged Plan edits.
            await git(worktree.path, ["add", `docs/plans/${siblingName}.md`]);

            const workflow = await startActiveExecutionWorkflow({
                planName,
                triageMeta: { planId: PLAN_ID, classification: "PLANNED_CHANGE", parentPlan: "remote" },
                currentStatus: "ready_for_work",
                host: sessionExecutionPreparationHost(hostedSession),
            });

            assertEquals(workflow.executionStarted, true);
            assertEquals(workflow.executionCwd, worktree.path);
            assertEquals((await checkoutPlanDocuments.open(worktree.path).load(planName))?.attrs.status, "in_progress");
            assertStringIncludes(
                (await checkoutPlanDocuments.open(siblingWorktree.path).load(siblingName))!.body,
                "laptop-owned save bridge",
            );
            assertEquals(
                (await checkoutPlanDocuments.open(siblingWorktree.path).load(siblingName))?.attrs.status,
                "draft",
            );
            assertEquals((await checkoutPlanDocuments.open(worktree.path).load("legacy-plan"))?.attrs.status, "draft");
            assertStringIncludes(
                await git(worktree.path, ["show", "HEAD:docs/plans/save-proof.md"]),
                "Earlier planning proof",
            );
            assertEquals(await git(worktree.path, ["status", "--porcelain"]), "");
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("legacy-plan"))?.attrs.status,
                "ready_for_work",
            );
        } finally {
            hostedSession.dispose();
            for (const path of worktrees) {
                await removeWorktreeGitArtifacts({ projectRoot, path, force: true }).catch(() => undefined);
            }
            await fsRm(projectRoot, { recursive: true }).catch(() => undefined);
        }
    });
});

test("execution preparation progress reports non-Git in-place preparation without worktree creation", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-non-git-progress-"));
    const events: RuntimeStatusEvent[] = [];
    const hostedSession = makeHostedSession("non-git-progress", projectRoot, events);
    try {
        await fsMkdir(join(projectRoot, "docs", "plans"), { recursive: true });
        await savePlanWithReadiness(projectRoot, "non-git-progress", "# non-git-progress", {
            classification: "PLANNED_CHANGE",
            status: "ready_for_work",
            summary: "non-git-progress",
            affectedPaths: [],
            planId: PLAN_ID,
        });

        workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
        await startActiveExecutionWorkflow({
            planName: "non-git-progress",
            triageMeta: { planId: PLAN_ID, classification: "PLANNED_CHANGE" },
            currentStatus: "ready_for_work",
            host: sessionExecutionPreparationHost(hostedSession),
        });

        const messages = messagesFrom(events);
        assertMessageOrder(messages, [
            "Preparing the implementation target...",
            "Preparing in-place work because Git is unavailable...",
            "Marking the Plan as in progress...",
        ]);
        assertEquals(
            messages.some((message) => message.includes("worktree")),
            false,
        );
    } finally {
        await fsRm(projectRoot, { recursive: true }).catch(() => undefined);
    }
});

for (const tutorial of [false, true]) {
    test(`${tutorial ? "Tutorial" : "Plan"} execution carries uncommitted Init files and preserves them on resume`, async () => {
        await withRuntimeCommandFixture("init-context-execution-", async ({ setModelMessages }) => {
            const projectRoot = await makeWorkflowProject([{ name: "init-context" }]);
            return await withRetainedPlanFixture(projectRoot, async () => {
                process.chdir(projectRoot);
                const initialHead = await git(projectRoot, ["rev-parse", "HEAD"]);
                const glossary = "# Domain Language\n\n## Fixture\n\nCurrent fixture terminology.\n";
                setModelMessages([
                    fauxAssistantMessage(
                        fauxToolCall("init_save_verification_command", {
                            command: "printf init-verified",
                            setupCommand: "",
                        }),
                    ),
                    fauxAssistantMessage(fauxToolCall("write", { path: "docs/domain-language.md", content: glossary })),
                    fauxAssistantMessage(fauxText("Init complete.")),
                    fauxAssistantMessage(fauxText("Execution remains paused in the fixture.")),
                ]);
                const runtime = createSessionRuntime();
                const created = await runtime.createSession({ cwd: projectRoot });
                runtime.setInteractionAdapter(created.sessionId, {
                    supportsInteraction: () => true,
                    requestInteraction: () => ({ outcome: "selected", value: "yes" }),
                });
                const events: RuntimeStatusEvent[] = [];
                const hostedSession = makeHostedSession("init-context", projectRoot, events);
                if (tutorial) {
                    const manager = SessionManager.inMemory(projectRoot);
                    recordTutorialContext(manager, createInitialTutorialContext());
                    hostedSession.setRootSessionManager(manager);
                    assertEquals(hostedSession.getTutorialContext()?.guidanceEnabled, true);
                }
                let executionCwd = "";
                try {
                    await runInitCommand([], {
                        projectRoot,
                        sessionRuntime: runtime,
                        sessionId: created.sessionId,
                        sessionPort: {
                            startInteractiveSession: () => Promise.reject(new Error("Unexpected model setup")),
                        },
                        uiAPI: { appendSystemMessage: (_message, error) => assert(!error) },
                    });
                    await fsWriteFile(join(projectRoot, "unrelated.txt"), "Keep in the original checkout.\n");
                    const status = await git(projectRoot, ["status", "--porcelain"]);
                    const settings = await fsReadFile(join(projectRoot, ".wld/settings.json"), "utf8");
                    await executePlan({
                        planName: "init-context",
                        triageMeta: { planId: PLAN_ID, classification: "PLANNED_CHANGE" },
                        hostedSession,
                    });
                    const workflow = hostedSession.getActiveExecutionWorkflow();
                    assert(workflow?.executionCwd, messagesFrom(events).join("\n"));
                    executionCwd = workflow.executionCwd;
                    assertEquals(await fsReadFile(join(executionCwd, "docs/domain-language.md"), "utf8"), glossary);
                    assertEquals(await fsReadFile(join(executionCwd, ".wld/settings.json"), "utf8"), settings);
                    assertStringIncludes(
                        await fsReadFile(join(executionCwd, ".gitignore"), "utf8"),
                        RUNWIELD_GITIGNORE_BLOCK,
                    );
                    const preparationFiles = await git(executionCwd, ["diff", "--name-only", `${initialHead}..HEAD`]);
                    for (const path of [".wld/settings.json", "docs/domain-language.md", ".gitignore"]) {
                        assertStringIncludes(preparationFiles, path);
                    }
                    assertEquals(await git(projectRoot, ["rev-parse", "HEAD"]), initialHead);
                    assertEquals(await git(projectRoot, ["status", "--porcelain"]), status);
                    assertEquals(await fsStat(join(executionCwd, "unrelated.txt")).catch(() => null), null);
                    await fsWriteFile(join(executionCwd, "docs/domain-language.md"), "Repaired glossary\n");
                    await fsWriteFile(
                        join(executionCwd, ".wld/settings.json"),
                        '{"verification_command":"printf repaired"}\n',
                    );
                    assertEquals(
                        await hasExecutionChangesSince({
                            worktreePath: executionCwd,
                            baseRef: initialHead,
                            includeWorkingTree: true,
                        }),
                        true,
                    );
                    const plan = await checkoutPlanDocuments.open(executionCwd).load("init-context");
                    assert(plan);
                    await startActiveExecutionWorkflow({
                        planName: "init-context",
                        triageMeta: plan.attrs,
                        currentStatus: "in_progress",
                        host: sessionExecutionPreparationHost(hostedSession),
                    });
                    assertEquals(
                        await fsReadFile(join(executionCwd, "docs/domain-language.md"), "utf8"),
                        "Repaired glossary\n",
                    );
                    assertStringIncludes(
                        await fsReadFile(join(executionCwd, ".wld/settings.json"), "utf8"),
                        "printf repaired",
                    );
                    assertEquals(await fsReadFile(join(projectRoot, ".wld/settings.json"), "utf8"), settings);
                    const resumed = await checkoutPlanDocuments.open(executionCwd).load("init-context");
                    assert(resumed);
                    await seedPlanState(
                        executionCwd,
                        "init-context",
                        { status: "reviewed" },
                        {},
                        {
                            expectedRevision: resumed.revision,
                        },
                    );
                    await git(executionCwd, ["add", "."]);
                    await git(executionCwd, ["commit", "-m", "Reviewed context update"]);
                    await publishExecutionWorktreeIsolated({
                        projectRoot,
                        executionCwd,
                        executionBranch: workflow.worktreeBranch!,
                        targetBranch: "main",
                        planName: "init-context",
                        sealedExecutionCommit: await git(executionCwd, ["rev-parse", "HEAD"]),
                        allowedPlanPaths: ["docs/plans/init-context.md"],
                    });
                    assertEquals(
                        await fsReadFile(join(projectRoot, "docs/domain-language.md"), "utf8"),
                        "Repaired glossary\n",
                    );
                    assertStringIncludes(
                        await fsReadFile(join(projectRoot, ".wld/settings.json"), "utf8"),
                        "printf repaired",
                    );
                    assertEquals(
                        await fsReadFile(join(projectRoot, "unrelated.txt"), "utf8"),
                        "Keep in the original checkout.\n",
                    );
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                    hostedSession.dispose();
                    if (executionCwd)
                        await removeWorktreeGitArtifacts({ projectRoot, path: executionCwd, force: true });
                    process.chdir(projectRoot + "/..");
                    await fsRm(projectRoot, { recursive: true });
                }
            });
        });
    });
}

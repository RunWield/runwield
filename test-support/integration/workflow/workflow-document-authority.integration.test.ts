import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { recordPlanEvent, seedPlanState, seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { assertEquals } from "../../assertions.ts";
import { mkdtemp as fsMkdtemp, realpath as fsRealpath, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { join } from "node:path";

import { defineCommittedGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { HostedSession } from "@runwield/session-runtime/host";
import { addEntry } from "@runwield/project-runtime/test-fixtures";

import { continueWorkflowValidation } from "@runwield/session-runtime/host/validation";
import { attachRecorder, makeUi } from "./validation-test-helpers.ts";

const fixture = defineCommittedGitFixture({ ".gitignore": ".wld/\n", "app.ts": "// app\n" });

async function register(root: string, path: string, id: string, planName: string, retired = false) {
    await addEntry(root, {
        id,
        planId: planName,
        planName,
        path,
        branch: `worktree/${id}`,
        baseBranch: "main",
        baseRef: "refs/heads/main",
        baseCommit: await git(path, ["rev-parse", "HEAD"]),
        baseTree: await git(path, ["rev-parse", "HEAD^{tree}"]),
        executionBaselineTree: await git(path, ["rev-parse", "HEAD^{tree}"]),
        status: retired ? "abandoned" : "completed",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    });
}

for (const event of ["manual_user_verified", "validation_passed"] as const) {
    test(`${event} reads independently added siblings from their own worktrees`, async () => {
        const root = await fixture.checkout();
        const temp = await fsMkdtemp(join(tmpdir(), "rw-sibling-authority-"));
        const a = join(temp, "a");
        const b = join(temp, "b");
        try {
            await withRetainedPlanFixture(root, async () => {
                await seedPlan(root, "epic", "# Epic\n", {
                    planId: "epic",
                    classification: "PROJECT",
                    status: "ready_for_work",
                });
                await seedPlan(root, "epic/a", "# A\n", {
                    planId: "epic/a",
                    classification: "PLANNED_CHANGE",
                    parentPlan: "epic",
                    status: event === "validation_passed" ? "reviewed" : "implemented",
                });
                await git(root, ["add", "."]);
                await git(root, ["commit", "-m", "first child"]);
                await git(root, ["worktree", "add", "-b", "worktree/a", a]);
                await seedPlan(root, "epic/b", "# B\n", {
                    planId: "epic/b",
                    classification: "PLANNED_CHANGE",
                    parentPlan: "epic",
                    status: "implemented",
                });
                await git(root, ["add", "."]);
                await git(root, ["commit", "-m", "second child"]);
                await git(root, ["worktree", "add", "-b", "worktree/b", b]);
                await register(root, a, "a", "epic/a");
                await register(root, b, "b", "epic/b");
                const sibling = await checkoutPlanDocuments.open(b).load("epic/b");
                assert(sibling);
                await seedPlanState(
                    b,
                    "epic/b",
                    { status: "user_verified" },
                    {},
                    {
                        expectedRevision: sibling.revision,
                    },
                );
                const primary = await checkoutPlanDocuments.open(root).load("epic");
                assert(primary);
                assertEquals((await checkoutPlanDocuments.open(a).children("epic")).map((plan) => plan.name).sort(), [
                    "epic/a",
                    "epic/b",
                ]);
                const child = await checkoutPlanDocuments.open(a).load("epic/a");
                assert(child);
                await recordPlanEvent({
                    cwd: root,
                    planName: "epic/a",
                    event,
                    currentStatus: child.attrs.status,
                    details: {
                        userVerificationNote: "Checked independently.",
                        deliveryEvidence: {
                            version: 1,
                            mode: "worktree_merge",
                            executionCommit: await git(a, ["rev-parse", "HEAD"]),
                            targetBranch: "main",
                            targetHeadBeforeMerge: await git(root, ["rev-parse", "HEAD"]),
                        },
                    },
                });
                assertEquals(
                    (await checkoutPlanDocuments.open(a).load("epic/a"))?.attrs.status,
                    event === "validation_passed" ? "verified" : "user_verified",
                );
                assertEquals((await checkoutPlanDocuments.open(a).load("epic"))?.attrs.status, "verified");
                assertEquals((await checkoutPlanDocuments.open(root).load("epic"))?.markdown, primary.markdown);
            });
        } finally {
            for (const tree of [a, b]) await git(root, ["worktree", "remove", "--force", tree]).catch(() => {});
            await fsRm(root, { recursive: true });
            await fsRm(temp, { recursive: true });
        }
    });
}

for (const surface of ["primary", "execution"]) {
    test(`validation from ${surface} ignores a retired Session directory and runs CI in the registered successor`, async () => {
        const root = await fixture.checkout();
        const temp = await fsMkdtemp(join(tmpdir(), "rw-validation-authority-"));
        const retired = join(temp, "retired");
        const current = join(temp, "current");
        const session = attachRecorder(
            new HostedSession({ id: "stale-session", cwd: surface === "primary" ? root : retired }),
            makeUi(),
        );
        try {
            await withRetainedPlanFixture(root, async () => {
                await seedPlan(root, "demo", "# Demo\n", {
                    planId: "demo",
                    classification: "PLANNED_CHANGE",
                    status: "ready_for_work",
                    targetBranch: "main",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                });
                await git(root, ["add", "."]);
                await git(root, ["commit", "-m", "Plan"]);
                await git(root, ["worktree", "add", "-b", "worktree/retired", retired]);
                await git(root, ["worktree", "add", "-b", "worktree/current", current]);
                await register(root, retired, "retired", "demo", true);
                await register(root, current, "current", "demo");
                const plan = await checkoutPlanDocuments.open(current).load("demo");
                assert(plan);
                await seedPlanState(
                    current,
                    "demo",
                    { status: "implemented" },
                    {},
                    {
                        expectedRevision: plan.revision,
                    },
                );
                await fsWriteFile(join(current, "app.ts"), "// implemented\n");
                const implemented = await checkoutPlanDocuments.open(current).load("demo");
                assert(implemented);
                session.setActiveExecutionWorkflow({
                    planName: "demo",
                    triageMeta: plan.attrs,
                    executionAgent: "engineer",
                    executionMode: "worktree",
                    projectRoot: root,
                    executionCwd: retired,
                    worktreeId: "retired",
                    worktreeBranch: "worktree/retired",
                });
                let ciRuns = 0;
                await continueWorkflowValidation({
                    hostedSession: session,
                    planName: "demo",
                    planContent: implemented.markdown,
                    triageMeta: implemented.attrs,
                    git: createGitPort(),
                    localCI: {
                        run: async ({ cwd }) => {
                            assertEquals(cwd, await fsRealpath(current));
                            ciRuns++;
                            return { kind: "completed", exitCode: 0, output: "ok" };
                        },
                    },
                    semanticReviewPort: {
                        runIsolatedAgentSession: () => Promise.reject(new Error("stop after CI proof")),
                    },
                    workRecordMnemotecaPort: { run: () => Promise.reject(new Error("publication is not expected")) },
                });
                assertEquals(ciRuns, 1);
                const afterCi = await checkoutPlanDocuments.open(current).load("demo");
                assertEquals(afterCi?.attrs.status, "implemented");
                assertEquals(afterCi?.attrs.validationPhase, "semantic");
                assertEquals((await checkoutPlanDocuments.open(retired).load("demo"))?.attrs.status, "ready_for_work");
            });
        } finally {
            session.dispose();
            for (const tree of [retired, current]) {
                await git(root, ["worktree", "remove", "--force", tree]).catch(() => {});
            }
            await fsRm(root, { recursive: true });
            await fsRm(temp, { recursive: true });
        }
    });
}

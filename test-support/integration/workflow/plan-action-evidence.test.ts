import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan, seedPlanController } from "../plans/testing/plan-state-fixture.ts";
import {
    enterProjectRuntime,
    inspectProjectRuntimeReadAccess,
    ProjectRuntimeReadPendingError,
} from "@runwield/project-runtime/layout";
import { withRetainedPlanFixture } from "../plans/testing/retained-plan-fixture.ts";
import { assertEquals } from "../../assertions.ts";
import { deepEqual, notEqual, rejects } from "node:assert/strict";
import {
    mkdir as fsMkdir,
    readFile as fsReadFile,
    rm as fsRm,
    symlink as fsSymlink,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { dirname } from "node:path";

import { getWorktreeRegistryPath } from "@runwield/project-runtime/test-fixtures";
import { getRunWieldRuntimeDir } from "@runwield/project-runtime/legacy-paths";
import { readPlanActionWorktreeEvidence } from "@runwield/project-runtime/retained-registry";
import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";
import { executePlanAction } from "@runwield/workflow/plan-actions";
import { loadPlanActionEvidence, readPlanActionCandidate } from "@runwield/plans/workflow-observations";
import { PlanFrontMatterParseError } from "@runwield/plans/format";
import {
    PlanNotFoundError,
    RegisteredPlanDocumentUnavailableError,
    RetainedPlanSearchUnavailableError,
    TargetBranchSnapshotUnavailableError,
} from "@runwield/plans/store-errors";
import { create, packageFixture, tree } from "../plans/testing/plan-package-fixture.ts";

const fixture = defineCommittedGitFixture();

async function makeProject(existingRoot?: string): Promise<{ root: string; revision: string }> {
    const root = existingRoot || (await fixture.checkout());
    await seedPlan(root, "demo", "# Demo\n\nBody\n", {
        planId: "plan-demo",
        status: "draft",
        classification: "PLANNED_CHANGE",
    });
    const plan = await checkoutPlanDocuments.open(root).load("demo");
    if (!plan?.revision) throw new Error("fixture Plan was not saved");
    return { root, revision: plan.revision };
}

async function withRetainedProject(run: (project: { root: string; revision: string }) => Promise<void>) {
    const root = await fixture.checkout();
    await withRetainedPlanFixture(root, async () => run(await makeProject(root)));
}

async function writeRegistry(root: string, entries: Array<Record<string, string>>): Promise<void> {
    const registryPath = getWorktreeRegistryPath(root);
    await fsMkdir(dirname(registryPath), { recursive: true });
    await fsWriteFile(registryPath, JSON.stringify({ version: 2, entries }));
}

test("readPlanActionCandidate reports absent retained Plans and preserves unverifiable sources", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const runtime = await enterProjectRuntime(root);
            await makeProject(root);
            await writeRegistry(root, []);
            const plans = join(root, "docs/plans");
            const missingId = "plan-missing";
            const before = [await tree(plans), await tree(runtime.primary.internalRoot)];
            await rejects(checkoutPlanDocuments.open(root).actionSourceById(missingId), PlanNotFoundError);
            deepEqual(await readPlanActionCandidate(root, missingId), {
                kind: "invalid_action",
                message: "Plan not found.",
            });
            deepEqual([await tree(plans), await tree(runtime.primary.internalRoot)], before);

            const document = join(plans, "demo.md");
            const malformed = "---\nstatus: [unterminated\n---\n# Broken\n";
            await fsWriteFile(document, malformed);
            await rejects(readPlanActionCandidate(root, missingId), PlanFrontMatterParseError);
            deepEqual(await fsReadFile(document, "utf8"), malformed);

            const epic =
                "---\nplanId: plan-epic\nclassification: PROJECT\nstatus: draft\ntargetBranch: missing-epic\n---\n# Epic\n";
            await fsWriteFile(document, epic);
            await rejects(readPlanActionCandidate(root, missingId), TargetBranchSnapshotUnavailableError);
            await rejects(
                checkoutPlanDocuments.open(root).actionSourceById(missingId),
                TargetBranchSnapshotUnavailableError,
            );
            deepEqual(await fsReadFile(document, "utf8"), epic);
        });
    } finally {
        await fsRm(root, { recursive: true, force: true });
    }
});

test("a retained reopened Plan keeps its selected attempt when that document is unavailable", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const runtime = await enterProjectRuntime(root);
            await makeProject(root);
            const executionRoot = await attachExecutionWorktree(root, "rw/reopened");
            const planningRoot = await attachExecutionWorktree(root, "rw/planning-other");
            const attemptId = "selected-reopened-attempt";
            const baseCommit = await git(root, ["rev-parse", "HEAD"]);
            await writeRegistry(root, [
                {
                    id: attemptId,
                    planName: "demo",
                    planId: "plan-demo",
                    baseBranch: "main",
                    baseRef: "main",
                    baseCommit,
                    branch: "rw/reopened",
                    path: executionRoot,
                    status: "abandoned",
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                },
                {
                    id: "current-planning-attempt",
                    planName: "other",
                    planId: "plan-other",
                    baseBranch: "main",
                    baseRef: "main",
                    baseCommit,
                    branch: "rw/planning-other",
                    path: planningRoot,
                    status: "planning",
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                },
            ]);
            await seedPlanController(
                root,
                { planName: "demo", planId: "plan-demo" },
                { documentWorktreeId: attemptId },
            );
            const snapshot = () =>
                Promise.all([
                    tree(join(root, "docs")),
                    tree(join(executionRoot, "docs")),
                    tree(join(planningRoot, "docs")),
                    tree(runtime.primary.internalRoot),
                ]);
            const before = await snapshot();
            const documents = checkoutPlanDocuments.open(root);
            deepEqual(
                (await documents.list()).map(({ name }) => name),
                [],
            );
            await rejects(documents.actionSourceById("plan-demo"), (error: Error) => {
                if (!(error instanceof RegisteredPlanDocumentUnavailableError)) return false;
                deepEqual(error.entryIds, [attemptId]);
                return true;
            });
            const evidence = {
                kind: "recovery_required",
                message:
                    "The registered Plan could not be read. Restore its file from Git history or a backup, then try again. Your files are unchanged.",
                entryIds: [attemptId],
            };
            deepEqual(await readPlanActionCandidate(root, "plan-demo"), evidence);
            deepEqual(await loadPlanActionEvidence(root, "plan-demo"), evidence);
            await rejects(documents.actionSourceById("plan-unrelated"), RetainedPlanSearchUnavailableError);
            deepEqual(await loadPlanActionEvidence(root, "plan-unrelated"), {
                kind: "recovery_required",
                message: "RunWield could not confirm the saved Plan. Your work is unchanged.",
                entryIds: [],
            });
            deepEqual(await loadPlanActionEvidence(root, "plan-other"), {
                ...evidence,
                entryIds: ["current-planning-attempt"],
            });
            deepEqual(await snapshot(), before);
        });
    } finally {
        await fsRm(root, { recursive: true, force: true });
    }
});

for (const [path, blocksAbsence] of [
    ["docs/plans/epic/child.md", true],
    ["docs/plans/epic/nested", true],
    ["docs/plans/epic/manual-qa", true],
    ["docs/plans/epic/manual-qa.md", false],
] as const) {
    test(`the active search checks Git symlink ${path} according to its Plan role`, async () => {
        const root = await fixture.checkout();
        try {
            await withRetainedPlanFixture(root, async () => {
                const runtime = await enterProjectRuntime(root);
                const branch = "epic/target";
                await seedPlan(root, "epic", "# Epic\n", {
                    planId: "plan-epic",
                    classification: "PROJECT",
                    status: "draft",
                    targetBranch: branch,
                });
                const target = await attachExecutionWorktree(root, branch);
                const siblingPath = "docs/plans/epic/sibling.md";
                await fsMkdir(dirname(join(target, siblingPath)), { recursive: true });
                await fsWriteFile(
                    join(target, siblingPath),
                    "---\nplanId: plan-sibling\nparentPlan: epic\n---\n# Sibling\n",
                );
                await fsSymlink("never-follow", join(target, path));
                await git(target, ["add", path, siblingPath]);
                await git(target, ["commit", "-m", "Save Epic target with an unavailable child source"]);
                await git(root, ["worktree", "remove", "--force", target]);
                const snapshot = () =>
                    Promise.all([
                        tree(join(root, "docs")),
                        tree(runtime.primary.internalRoot),
                        git(root, ["for-each-ref", "--format=%(refname) %(objectname)"]),
                    ]);
                const before = await snapshot();
                const documents = checkoutPlanDocuments.open(root);
                deepEqual(
                    (await documents.list()).map(({ name }) => name),
                    ["epic", "epic/sibling"],
                );
                if (blocksAbsence) {
                    await rejects(documents.actionSourceById("plan-child"), TargetBranchSnapshotUnavailableError);
                    await rejects(readPlanActionCandidate(root, "plan-child"), TargetBranchSnapshotUnavailableError);
                } else {
                    await rejects(documents.actionSourceById("plan-child"), PlanNotFoundError);
                    deepEqual(await readPlanActionCandidate(root, "plan-child"), {
                        kind: "invalid_action",
                        message: "Plan not found.",
                    });
                }
                deepEqual(await snapshot(), before);
            });
        } finally {
            await fsRm(root, { recursive: true, force: true });
        }
    });
}

test("a pending registry cannot declare a retained child on a local target snapshot missing", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const runtime = await enterProjectRuntime(root);
            await seedPlan(root, "epic", "# Epic\n", {
                planId: "plan-epic",
                classification: "PROJECT",
                status: "draft",
                targetBranch: "epic/target",
            });
            const targetRoot = await attachExecutionWorktree(root, "epic/target");
            const childPath = "docs/plans/epic/child.md";
            await fsMkdir(dirname(join(targetRoot, childPath)), { recursive: true });
            await fsWriteFile(
                join(targetRoot, childPath),
                "---\nplanId: plan-child\nparentPlan: epic\nclassification: PLANNED_CHANGE\nstatus: draft\n---\n# Child\n",
            );
            await git(targetRoot, ["add", childPath]);
            await git(targetRoot, ["commit", "-m", "Save target-only child"]);
            await git(root, ["worktree", "remove", "--force", targetRoot]);

            const documents = checkoutPlanDocuments.open(root);
            const child = await documents.actionSourceById("plan-child");
            assertEquals("plan" in child ? child.plan.planId : undefined, "plan-child");

            const pendingRoot = join(root, "pending-worktree");
            await git(root, ["worktree", "add", "-b", "pending-registry", pendingRoot]);
            const legacyRegistry = join(getRunWieldRuntimeDir(pendingRoot), "worktrees.json");
            await fsMkdir(dirname(legacyRegistry), { recursive: true });
            await fsWriteFile(legacyRegistry, JSON.stringify({ version: 2, entries: [] }));
            assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "pending");
            const snapshot = () =>
                Promise.all([
                    tree(join(root, "docs")),
                    tree(getRunWieldRuntimeDir(pendingRoot)),
                    tree(runtime.primary.internalRoot),
                    git(root, ["for-each-ref", "--format=%(refname) %(objectname)"]),
                ]);
            const before = await snapshot();
            deepEqual(
                (await documents.list()).map(({ name }) => name),
                ["epic"],
            );
            await rejects(documents.actionSourceById("plan-child"), ProjectRuntimeReadPendingError);
            await rejects(documents.actionSourceById("plan-missing"), ProjectRuntimeReadPendingError);
            const candidate = await readPlanActionCandidate(root, "plan-child");
            assertEquals(candidate.kind, "recovery_required");
            deepEqual(await snapshot(), before);
        });
    } finally {
        await fsRm(root, { recursive: true, force: true });
    }
});

for (const type of ["sequence", "epic"]) {
    test(`retained action lookup checks children named by the registered ${type} document`, async () => {
        const root = await fixture.checkout();
        try {
            await withRetainedPlanFixture(root, async () => {
                const runtime = await enterProjectRuntime(root);
                const parentRoot = await attachExecutionWorktree(root, "rw/parent");
                const branch = "epic/published-parent";
                const childRoot = type === "epic" ? await attachExecutionWorktree(root, branch) : parentRoot;
                await seedPlan(parentRoot, "parent", "# Parent\n", {
                    planId: "plan-parent",
                    classification: "PROJECT",
                    type,
                    ...(type === "epic" ? { targetBranch: branch } : {}),
                    status: "draft",
                });
                const childName = type === "epic" ? "chíld with spaces" : "child";
                const childPath = `docs/plans/parent/${childName}.md`;
                await fsMkdir(dirname(join(childRoot, childPath)), { recursive: true });
                await fsWriteFile(
                    join(childRoot, childPath),
                    "---\nplanId: plan-child\nparentPlan: parent\nclassification: PLANNED_CHANGE\nstatus: draft\n---\n# Child\n",
                );
                if (type === "epic") {
                    await git(childRoot, ["add", childPath]);
                    await git(childRoot, ["commit", "-m", "Save published child"]);
                    await git(root, ["worktree", "remove", "--force", childRoot]);
                }
                await writeRegistry(root, [
                    {
                        id: "parent-attempt",
                        planName: "parent",
                        planId: "plan-parent",
                        baseBranch: "main",
                        baseRef: "main",
                        baseCommit: await git(root, ["rev-parse", "HEAD"]),
                        branch: "rw/parent",
                        path: parentRoot,
                        status: "planning",
                        createdAt: "2026-01-01T00:00:00.000Z",
                        updatedAt: "2026-01-01T00:00:00.000Z",
                    },
                ]);
                const snapshot = () =>
                    Promise.all([tree(join(parentRoot, "docs")), tree(runtime.primary.internalRoot)]);
                const before = await snapshot();
                const documents = checkoutPlanDocuments.open(root);
                const child = await documents.actionSourceById("plan-child");
                assertEquals("plan" in child ? child.plan.planId : undefined, "plan-child");
                assertEquals("plan" in child ? child.plan.name : undefined, `parent/${childName}`);
                await rejects(documents.actionSourceById("plan-missing"), PlanNotFoundError);
                deepEqual(await snapshot(), before);
            });
        } finally {
            await fsRm(root, { recursive: true, force: true });
        }
    });
}

for (const path of ["docs", "docs/plans"]) {
    test(`dangling retained ${path} symlink cannot prove Plan absence`, async () => {
        const root = await fixture.checkout();
        try {
            await withRetainedPlanFixture(root, async () => {
                const runtime = await enterProjectRuntime(root);
                await fsMkdir(dirname(join(root, path)), { recursive: true });
                await fsSymlink(join(root, "missing-link-target"), join(root, path));
                const snapshot = () => Promise.all([tree(root), tree(runtime.primary.internalRoot)]);
                const before = await snapshot();
                await rejects(
                    checkoutPlanDocuments.open(root).actionSourceById("plan-missing"),
                    /directory is unavailable/,
                );
                await rejects(readPlanActionCandidate(root, "plan-missing"), /directory is unavailable/);
                deepEqual(await snapshot(), before);
            });
        } finally {
            await fsRm(root, { recursive: true, force: true });
        }
    });
}

test("canonical action lookup proves absence only with a readable package catalog", async () => {
    const fixture = await packageFixture();
    try {
        const plan = await create(fixture.identity);
        await create(fixture.identity, { name: "healthy", planId: "plan-healthy" });
        const documents = checkoutPlanDocuments.open(fixture.root);
        await rejects(documents.actionSourceById("plan-missing"), PlanNotFoundError);
        const metadata = join(plan.path, "plan.wld.json");
        await fsWriteFile(metadata, "{invalid");
        await rejects(documents.actionSourceById("plan-missing"), { kind: "malformed_metadata" });
        await fsRm(metadata);

        const before = await tree(dirname(plan.path));
        await rejects(documents.actionSourceById(plan.metadata.planId), { kind: "unavailable" });
        await rejects(documents.actionSourceById("plan-missing"), { kind: "unavailable" });
        const catalog = await documents.catalog();
        deepEqual(
            catalog.resources.map(({ planId }) => planId),
            ["plan-healthy"],
        );
        deepEqual(
            catalog.diagnostics.map(({ message }) => message),
            ["Saved Plan documents have no package metadata."],
        );
        deepEqual(await tree(dirname(plan.path)), before);
    } finally {
        await fixture.cleanup();
    }
});

test("a missing canonical Plan with a planning attempt requires recovery", async () => {
    const { root, cleanup } = await packageFixture();
    try {
        const runtime = await enterProjectRuntime(root);
        const checkout = await attachExecutionWorktree(root, "rw/planning");
        const planId = "plan-planning";
        await writeRegistry(root, [
            {
                id: "pending-planning-attempt",
                planName: "planning",
                planId,
                baseBranch: "main",
                baseRef: "main",
                baseCommit: await git(root, ["rev-parse", "HEAD"]),
                branch: "rw/planning",
                path: checkout,
                status: "planning",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            },
        ]);
        const before = await tree(runtime.primary.internalRoot);
        await rejects(checkoutPlanDocuments.open(root).actionSourceById(planId), PlanNotFoundError);
        const candidate = await readPlanActionCandidate(root, planId);
        if (candidate.kind !== "recovery_required") throw new Error(`Unexpected result ${candidate.kind}`);
        deepEqual(candidate.entryIds, ["pending-planning-attempt"]);
        deepEqual(await loadPlanActionEvidence(root, planId), candidate);
        deepEqual(await readPlanActionCandidate(root, "plan-absent"), {
            kind: "invalid_action",
            message: "Plan not found.",
        });
        deepEqual(await tree(runtime.primary.internalRoot), before);
    } finally {
        await cleanup();
    }
});

test("a retained Sequence's linked child directory leaves a missing child unconfirmed", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const runtime = await enterProjectRuntime(root);
            await seedPlan(root, "parent", "# Parent\n", {
                planId: "plan-parent",
                classification: "PROJECT",
                type: "sequence",
                status: "draft",
            });
            const documents = checkoutPlanDocuments.open(root);
            await rejects(documents.actionSourceById("plan-child"), PlanNotFoundError);
            const sequenceDirectory = join(root, "docs/plans/parent");
            await fsSymlink(join(root, "unavailable-children"), sequenceDirectory);
            const snapshot = () => Promise.all([tree(join(root, "docs")), tree(runtime.primary.internalRoot)]);
            const before = await snapshot();
            await rejects(documents.actionSourceById("plan-child"), /directory uses a symbolic link/);
            await rejects(readPlanActionCandidate(root, "plan-child"), /directory uses a symbolic link/);
            deepEqual(
                (await documents.listSaved()).map(({ name }) => name),
                ["parent"],
            );
            assertEquals("plan" in (await documents.actionSourceById("plan-parent")), true);
            deepEqual(await snapshot(), before);
        });
    } finally {
        await fsRm(root, { recursive: true, force: true });
    }
});

test("rejects stale Plan revision before lifecycle mutation", async () => {
    const { root, revision } = await makeProject();
    await seedPlan(
        root,
        "demo",
        "# Demo\n\nBody changed\n",
        {
            planId: "plan-demo",
            status: "draft",
            classification: "PLANNED_CHANGE",
        },
        { expectedRevision: revision },
    );

    const result = await executePlanAction(root, {
        planId: "plan-demo",
        expectedRevision: revision,
        expectedStatus: "draft",
        expectedWorktree: { kind: "none" },
        action: "put_on_hold",
    });

    assertEquals(result.kind, "refresh_required");
    const current = await checkoutPlanDocuments.open(root).load("demo");
    assertEquals(current?.attrs.status, "draft");
});

test("rejects replaced worktree evidence before lifecycle mutation", async () => {
    await withRetainedProject(async ({ root, revision }) => {
        await seedPlan(
            root,
            "demo",
            "# Demo\n\nBody\n",
            {
                planId: "plan-demo",
                status: "on_hold",
                heldFromStatus: "in_progress",
                classification: "PLANNED_CHANGE",
            },
            { expectedRevision: revision },
        );
        const executionRoot = await attachExecutionWorktree(root, "rw/demo-2");
        await seedPlan(executionRoot, "demo", "# Demo\n\nBody\n", {
            planId: "plan-demo",
            status: "on_hold",
            heldFromStatus: "in_progress",
            classification: "PLANNED_CHANGE",
            executionMode: "worktree",
            worktreeId: "attempt-two",
        });
        const loaded = await checkoutPlanDocuments.open(executionRoot).load("demo");
        if (!loaded?.revision) throw new Error("fixture Plan was not reloaded");
        await writeRegistry(root, [
            {
                id: "attempt-two",
                planName: "demo",
                planId: "plan-demo",
                baseBranch: "main",
                baseRef: "main",
                baseCommit: await git(root, ["rev-parse", "HEAD"]),
                branch: "rw/demo-2",
                path: executionRoot,
                status: "active",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            },
        ]);

        const result = await executePlanAction(root, {
            planId: "plan-demo",
            expectedRevision: loaded.revision,
            expectedStatus: "on_hold",
            expectedWorktree: {
                kind: "attempt",
                id: "attempt-one",
                planId: "plan-demo",
                status: "active",
                branch: "rw/demo-1",
                baseBranch: "main",
                baseRef: "main",
                baseCommit: await git(root, ["rev-parse", "HEAD"]),
            },
            action: "resume_from_hold",
        });

        assertEquals(result.kind, "recovery_required");
        const current = await checkoutPlanDocuments.open(root).load("demo");
        assertEquals(current?.attrs.status, "on_hold");
    });
});

test("applies a valid lifecycle action and returns new evidence", async () => {
    const { root } = await makeProject();
    const evidence = await loadPlanActionEvidence(root, "plan-demo");
    if (evidence.kind !== "success") throw new Error(evidence.message);

    const result = await executePlanAction(root, {
        planId: "plan-demo",
        expectedRevision: evidence.evidence.revision,
        expectedStatus: evidence.evidence.status,
        expectedWorktree: evidence.evidence.worktree,
        action: "put_on_hold",
        holdReason: "pause",
    });

    if (result.kind !== "success") throw new Error(result.message);
    const refreshed = await loadPlanActionEvidence(root, "plan-demo");
    if (refreshed.kind !== "success") throw new Error(refreshed.message);
    deepEqual(result.evidence, refreshed.evidence);
    notEqual(result.evidence.revision, evidence.evidence.revision);
    const current = await checkoutPlanDocuments.open(root).load("demo");
    assertEquals(current?.attrs.status, "on_hold");
});

test("requires recovery when the registered execution Plan is missing", async () => {
    const root = await fixture.checkout();
    await withRetainedPlanFixture(root, async () => {
        await seedPlan(root, "demo", "# Demo\n\nBody\n", {
            planId: "plan-demo",
            status: "draft",
            classification: "PLANNED_CHANGE",
        });
        const revision = (await checkoutPlanDocuments.open(root).load("demo"))!.revision;
        const executionRoot = await attachExecutionWorktree(root, "rw/demo-1");
        await seedPlan(
            root,
            "demo",
            "# Demo\n\nBody\n",
            {
                planId: "plan-demo",
                status: "in_progress",
                classification: "PLANNED_CHANGE",
                worktreeId: "attempt-one",
                worktreeStatus: "active",
                worktreeBranch: "rw/demo-1",
                worktreeBaseBranch: "main",
            },
            { expectedRevision: revision },
        );
        await writeRegistry(root, [
            {
                id: "attempt-one",
                planName: "demo",
                planId: "plan-demo",
                baseBranch: "main",
                baseRef: "main",
                baseCommit: await git(root, ["rev-parse", "HEAD"]),
                branch: "rw/demo-1",
                path: executionRoot,
                status: "completed",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            },
        ]);

        const candidate = await readPlanActionCandidate(root, "plan-demo");
        assertEquals(candidate.kind, "recovery_required");
        if (candidate.kind === "recovery_required") assertEquals(candidate.entryIds, ["attempt-one"]);

        const evidence = await loadPlanActionEvidence(root, "plan-demo");
        assertEquals(evidence.kind, "recovery_required");
    });
});

test("registry owns mutable worktree facts while Plan validation state owns lifecycle", async () => {
    await withRetainedProject(async ({ root, revision }) => {
        const executionRoot = await attachExecutionWorktree(root, "rw/demo-1");
        await seedPlan(
            root,
            "demo",
            "# Demo\n\nPrimary copy\n",
            {
                planId: "plan-demo",
                status: "ready_for_work",
                classification: "PLANNED_CHANGE",
            },
            { expectedRevision: revision },
        );
        await seedPlan(executionRoot, "demo", "# Demo\n\nImplemented\n", {
            planId: "plan-demo",
            status: "implemented",
            classification: "PLANNED_CHANGE",
            executionMode: "worktree",
            worktreeId: "attempt-one",
            worktreePath: "/stale/path",
            worktreeBranch: "stale/branch",
            worktreeBaseBranch: "stale-base",
            worktreeStatus: "validation_failed",
            validationCheckpoint: {
                version: 1,
                attemptId: "attempt-one",
                generation: "generation-one",
                expectedStatus: "implemented",
                nextPhase: "mechanical",
                state: "awaiting_repair",
                repairKind: "semantic",
                repairGeneration: "repair-one",
                updatedAt: "2026-01-01T00:00:00.000Z",
            },
        });
        await writeRegistry(root, [
            {
                id: "attempt-one",
                planName: "demo",
                planId: "plan-demo",
                baseBranch: "main",
                baseRef: "refs/heads/main",
                baseCommit: await git(root, ["rev-parse", "HEAD"]),
                branch: "rw/demo-1",
                path: executionRoot,
                status: "completed",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            },
        ]);

        const evidence = await loadPlanActionEvidence(root, "plan-demo");

        assertEquals(evidence.kind, "success");
        if (evidence.kind === "success") {
            assertEquals(evidence.evidence.status, "implemented");
            assertEquals(evidence.evidence.worktree, {
                kind: "attempt",
                id: "attempt-one",
                planId: "plan-demo",
                status: "completed",
                branch: "rw/demo-1",
                baseBranch: "main",
                baseRef: "refs/heads/main",
                baseCommit: await git(root, ["rev-parse", "HEAD"]),
            });
        }
    });
});

test("live execution Plan owns action evidence when the primary copy is stale", async () => {
    await withRetainedProject(async ({ root }) => {
        const executionRoot = await attachExecutionWorktree(root, "rw/demo-1");
        await seedPlan(executionRoot, "demo", "# Demo\n\nImplemented\n", {
            planId: "plan-demo",
            status: "implemented",
            classification: "PLANNED_CHANGE",
            executionMode: "worktree",
            worktreeId: "attempt-one",
            worktreePath: executionRoot,
            worktreeBranch: "rw/demo-1",
            worktreeBaseBranch: "main",
            worktreeStatus: "completed",
        });
        await writeRegistry(root, [
            {
                id: "attempt-one",
                planName: "demo",
                planId: "plan-demo",
                baseBranch: "main",
                baseRef: "refs/heads/main",
                baseCommit: await git(root, ["rev-parse", "HEAD"]),
                branch: "rw/demo-1",
                path: executionRoot,
                status: "completed",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            },
        ]);

        const evidence = await loadPlanActionEvidence(root, "plan-demo");

        assertEquals(evidence.kind, "success");
        if (evidence.kind === "success") {
            assertEquals(evidence.evidence.status, "implemented");
            assertEquals(evidence.evidence.worktree.kind, "attempt");
            const action = await executePlanAction(root, {
                planId: "plan-demo",
                expectedRevision: evidence.evidence.revision,
                expectedStatus: evidence.evidence.status,
                expectedWorktree: evidence.evidence.worktree,
                action: "put_on_hold",
                holdReason: "pause the execution attempt",
            });
            assertEquals(action.kind, "success");
            assertEquals((await checkoutPlanDocuments.open(executionRoot).load("demo"))?.attrs.status, "on_hold");
            assertEquals((await checkoutPlanDocuments.open(root).load("demo"))?.attrs.status, "draft");
        }
    });
});

test("rejects an attempt path from another repository even if it contains the same Plan ID", async () => {
    const unrelatedRoot = await fixture.checkout();
    try {
        await withRetainedPlanFixture(unrelatedRoot, async () => {
            await seedPlan(unrelatedRoot, "demo", "# Same ID in another checkout\n", {
                planId: "plan-demo",
                status: "ready_for_work",
                classification: "PLANNED_CHANGE",
            });
        });
        await withRetainedProject(async ({ root }) => {
            await writeRegistry(root, [
                {
                    id: "attempt-foreign",
                    planName: "demo",
                    planId: "plan-demo",
                    baseBranch: "main",
                    baseRef: "main",
                    baseCommit: await git(root, ["rev-parse", "HEAD"]),
                    branch: "rw/foreign",
                    path: unrelatedRoot,
                    status: "active",
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                },
            ]);
            const path = getWorktreeRegistryPath(root);
            const before = await fsReadFile(path, "utf8");
            const observed = await loadPlanActionEvidence(root, "plan-demo");
            assertEquals(observed.kind, "recovery_required");
            if (observed.kind === "recovery_required") assertEquals(observed.entryIds, ["attempt-foreign"]);
            assertEquals(await fsReadFile(path, "utf8"), before);
        });
    } finally {
        await fsRm(unrelatedRoot, { recursive: true, force: true });
    }
});

test("rejects ambiguous registry integrity issues before lifecycle mutation", async () => {
    const { root } = await makeProject();
    const evidence = await loadPlanActionEvidence(root, "plan-demo");
    if (evidence.kind !== "success") throw new Error(evidence.message);
    const executionRoot = await attachExecutionWorktree(root, "rw/demo-1");
    const otherRoot = await attachExecutionWorktree(root, "rw/other");
    await writeRegistry(root, [
        {
            id: "duplicate",
            planName: "demo",
            planId: "plan-demo",
            baseBranch: "main",
            baseRef: "main",
            baseCommit: await git(root, ["rev-parse", "HEAD"]),
            branch: "rw/demo-1",
            path: executionRoot,
            status: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
            id: "duplicate",
            planName: "other",
            planId: "plan-other",
            baseBranch: "main",
            baseRef: "main",
            baseCommit: await git(root, ["rev-parse", "HEAD"]),
            branch: "rw/other",
            path: otherRoot,
            status: "planning",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        },
    ]);

    const registryBefore = await fsReadFile(getWorktreeRegistryPath(root), "utf8");
    for (const planId of ["plan-demo", "plan-other", "plan-unknown"]) {
        deepEqual(await readPlanActionWorktreeEvidence(root, planId), {
            kind: "ambiguous",
            message: "Worktree registry evidence needs recovery before this Plan can continue.",
            entryIds: [],
        });
    }
    const result = await executePlanAction(root, {
        planId: "plan-demo",
        expectedRevision: evidence.evidence.revision,
        expectedStatus: evidence.evidence.status,
        expectedWorktree: evidence.evidence.worktree,
        action: "put_on_hold",
    });

    assertEquals(result.kind, "recovery_required");
    if (result.kind === "recovery_required") assertEquals(result.entryIds, []);
    assertEquals(await fsReadFile(getWorktreeRegistryPath(root), "utf8"), registryBefore);
    assertEquals((await loadPlanActionEvidence(root, "plan-demo")).kind, "recovery_required");
    const current = await checkoutPlanDocuments.open(root).load("demo");
    assertEquals(current?.attrs.status, "draft");
});

test("damaged registry evidence keeps recovery IDs scoped to the requested Plan", async () => {
    const { root, cleanup } = await packageFixture();
    try {
        const runtime = await enterProjectRuntime(root);
        const baseCommit = await git(root, ["rev-parse", "HEAD"]);
        const entry = {
            baseBranch: "main",
            baseRef: "main",
            baseCommit,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        };
        const duplicateEntries = [
            {
                ...entry,
                id: "a-first",
                planName: "a",
                planId: "plan-a",
                branch: "rw/a-first",
                path: join(root, "a-first"),
                status: "active",
            },
            {
                ...entry,
                id: "a-second",
                planName: "a",
                planId: "plan-a",
                branch: "rw/a-second",
                path: join(root, "a-second"),
                status: "active",
            },
            {
                ...entry,
                id: "b-planning",
                planName: "b",
                planId: "plan-b",
                branch: "rw/b",
                path: join(root, "b"),
                status: "planning",
            },
        ];
        for (const entries of [
            duplicateEntries,
            [{ ...entry, id: "c-damaged", planName: "c", planId: "plan-c", status: "active" }, ...duplicateEntries],
        ]) {
            await writeRegistry(root, entries);
            const before = await tree(runtime.primary.internalRoot);
            const message = "Worktree registry evidence needs recovery before this Plan can continue.";
            for (const [planId, entryIds] of [
                ["plan-b", ["b-planning"]],
                ["plan-unknown", []],
            ] as const) {
                deepEqual(await readPlanActionWorktreeEvidence(root, planId), { kind: "ambiguous", message, entryIds });
                deepEqual(await loadPlanActionEvidence(root, planId), { kind: "recovery_required", message, entryIds });
            }
            const a = await readPlanActionWorktreeEvidence(root, "plan-a");
            if (a.kind !== "ambiguous") throw new Error(`Unexpected registry result ${a.kind}`);
            deepEqual(a.entryIds, ["a-first", "a-second"]);
            deepEqual(await tree(runtime.primary.internalRoot), before);
        }
    } finally {
        await cleanup();
    }
});

async function attachExecutionWorktree(root: string, branch: string): Promise<string> {
    const path = join(root, branch.replaceAll("/", "-"));
    await git(root, ["worktree", "add", "-b", branch, path]);
    await enterProjectRuntime(path);
    return path;
}

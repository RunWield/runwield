import { ensurePlanIdentity } from "@runwield/plans/checkout-plan-identity";
import { checkoutExecutionBindings } from "@runwield/plans/checkout-execution";
import { StalePlanWriteError } from "@runwield/plans/store";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { openHostCheckoutWorktrees, requireWorktreePlanId } from "@runwield/project-runtime/retained-worktrees";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { create, packageFixture } from "../../../src/shared/testing/plan-package-fixture.ts";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { dirname } from "node:path";
import { parsePlanFrontMatter } from "@runwield/plans/format";

import { addEntry, findById, getWorktreeRegistryPath, pruneEntry } from "@runwield/project-runtime/test-fixtures";
import { workflowValidationContext } from "@runwield/workflow/validation-execution-context";
import { defineCommittedGitFixture, git } from "../../../src/shared/git-test-fixture.ts";

// One base repository for the module, copied per test. Building it per test cost
// more than every Git query these tests run against it.
const baseRepo = defineCommittedGitFixture({ "file.txt": "base\n" });

test("resolveValidationExecutionContext blocks FEATURE validation without durable mode or worktree identity", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    return await withRetainedPlanFixture(cwd, async () => {
        try {
            await seedPlan(cwd, "p", "# Plan", { classification: "PLANNED_CHANGE", status: "implemented" });
            const result = await workflowValidationContext.resolve({ projectRoot: cwd, planName: "p", triageMeta: {} });
            assertEquals(result.kind, "blocked");
            if (result.kind === "blocked") assertEquals(result.reason, "unknown_execution_mode");
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("resolveValidationExecutionContext accepts explicit non-Git mode", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    return await withRetainedPlanFixture(cwd, async () => {
        try {
            await seedPlan(cwd, "p", "# Plan", {
                classification: "PLANNED_CHANGE",
                status: "implemented",
                executionMode: "non_git_in_place",
            });
            const result = await workflowValidationContext.resolve({ projectRoot: cwd, planName: "p", triageMeta: {} });
            assertEquals(result.kind, "ok");
            if (result.kind === "ok") assertEquals(result.context.executionMode, "non_git_in_place");
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("resolveValidationExecutionContext preserves active QUICK_FIX non-Git execution", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    return await withRetainedPlanFixture(cwd, async () => {
        try {
            await seedPlan(cwd, "p", "# Plan", { classification: "QUICK_FIX", status: "implemented" });
            const result = await workflowValidationContext.resolve({
                projectRoot: cwd,
                planName: "p",
                triageMeta: { classification: "QUICK_FIX" },
                activeWorkflow: {
                    planName: "p",
                    executionCwd: cwd,
                    nonGitInPlace: true,
                },
            });
            assertEquals(result.kind, "ok");
            if (result.kind === "ok") {
                assertEquals(result.context.executionMode, "non_git_in_place");
                assertEquals(result.context.executionCwd, cwd);
            }
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("non-Git execution binding requires the observed Plan revision", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "non-git-binding-"));
    try {
        await withRetainedPlanFixture(projectRoot, async () => {
            await seedPlan(projectRoot, "p", "# Plan", {
                classification: "QUICK_FIX",
                status: "implemented",
                validatedCommit: "previous-commit",
                deliveryEvidence: { version: 1, mode: "non_git_in_place" },
            });
            const documents = checkoutPlanDocuments.open(projectRoot);
            const plan = await documents.load("p");
            if (!plan) throw new Error("Expected the saved Plan");
            const request = { projectRoot, planName: "p", expectedRevision: plan.revision };
            await fsWriteFile(plan.path, plan.markdown.replace("# Plan", "# Changed Plan"));
            const changed = await documents.load("p");
            if (!changed) throw new Error("Expected the edited Plan");
            assertEquals(changed.attrs.validatedCommit, "previous-commit");
            assertEquals(changed.attrs.deliveryEvidence, { version: 1, mode: "non_git_in_place" });

            await assertRejects(() => checkoutExecutionBindings.restoreNonGit(request), StalePlanWriteError);
            assertEquals(await documents.load("p"), changed);

            await checkoutExecutionBindings.restoreNonGit({
                ...request,
                expectedRevision: changed.revision,
            });
            const saved = await documents.load("p");
            assertEquals(saved?.body.trim(), "# Changed Plan");
            assertEquals(saved?.attrs.executionMode, "non_git_in_place");
            assertEquals(saved?.attrs.validatedCommit ?? undefined, undefined);
            assertEquals(saved?.attrs.deliveryEvidence ?? undefined, undefined);
        });
    } finally {
        await fsRm(projectRoot, { recursive: true });
    }
});

test("worktree binding leaves a validated Plan's missing attempt ID alone", async () => {
    const { root, identity, cleanup } = await packageFixture();
    try {
        const plan = await create(identity, { definition: { classification: "PLANNED_CHANGE", status: "validated" } });
        const planName = plan.metadata.name;
        const executionCwd = join(root, "retired-checkout");
        const branch = "runwield/worktree/retired";
        await git(root, ["worktree", "add", "-b", branch, executionCwd]);
        await addEntry(root, {
            id: "retired-attempt",
            planName,
            planId: plan.metadata.planId,
            baseBranch: "main",
            baseRef: "main",
            baseCommit: await git(root, ["rev-parse", "HEAD"]),
            branch,
            path: executionCwd,
            status: "validated",
            createdAt: "2026-01-01",
            updatedAt: "2026-01-01",
        });
        const documents = checkoutPlanDocuments.open(executionCwd);
        const before = await documents.load(planName);
        if (!before) throw new Error("Expected the canonical package Plan");
        assertEquals(before.attrs.status, "validated");
        assertEquals(before.attrs.worktreeId, undefined);

        const repair = await checkoutExecutionBindings.reconcileWorktree({
            executionCwd,
            planName,
            worktreeId: "retired-attempt",
        });
        assertEquals(repair, { identityRepaired: false, legacyExecutionMode: true });
        assertEquals(await documents.load(planName), before);
    } finally {
        await cleanup();
    }
});

test("resolveValidationExecutionContext preserves an explicit QUICK_FIX worktree", async () => {
    const cwd = await baseRepo.checkout();
    const parent = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    const worktreePath = join(parent, "execution");
    await git(cwd, ["worktree", "add", "-b", "worktree/p", worktreePath, "HEAD"]);
    const baselineTree = await git(worktreePath, ["rev-parse", "HEAD^{tree}"]);
    return await withRetainedPlanFixture(cwd, async () => {
        try {
            await seedPlan(cwd, "p", "# Plan", { classification: "QUICK_FIX", status: "validated_ci" });
            const result = await workflowValidationContext.resolve({
                projectRoot: cwd,
                planName: "p",
                triageMeta: { classification: "QUICK_FIX" },
                explicitContext: {
                    planName: "p",
                    executionMode: "worktree",
                    executionCwd: worktreePath,
                    baselineTree: baselineTree,
                    worktreeId: "wt-p",
                    worktreeBranch: "worktree/p",
                    worktreeBaseBranch: "main",
                },
            });
            assertEquals(result.kind, "ok");
            if (result.kind === "ok") assertEquals(result.context.executionMode, "worktree");
            if (result.kind === "ok" && result.context.executionMode === "worktree") {
                assertEquals(result.context.executionCwd, worktreePath);
                assertEquals(result.context.baselineTree, baselineTree);
                assertEquals(result.context.worktreeId, "wt-p");
            }
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("validation rejects replacement checkout text before it can select quick fix mode", async () => {
    const root = await baseRepo.checkout();
    const parent = await fsMkdtemp(join(tmpdir(), "validation-replacement-"));
    try {
        await withRetainedPlanFixture(root, async () => {
            await seedPlan(root, "p", "# Original Plan", {
                planId: "stable-p",
                classification: "PLANNED_CHANGE",
                status: "implemented",
            });
            const runtime = await openHostCheckoutWorktrees(root);
            const attempt = runtime.forAttempt("original-checkout");
            const reservation = await attempt.prepare({
                planId: requireWorktreePlanId("stable-p"),
                planName: "p",
                purpose: "execution",
                targetBranch: "main",
                worktreeRoot: parent,
            });
            await git(root, ["worktree", "remove", "--force", reservation.path]);
            await git(root, ["worktree", "add", reservation.path, reservation.branch]);
            const path = join(reservation.path, "docs/plans/p.md");
            await fsMkdir(dirname(path), { recursive: true });
            const text =
                "---\nclassification: QUICK_FIX\nstatus: implemented\nplanId: stable-p\n---\n# Replacement checkout\n";
            await fsWriteFile(path, text);
            const before = await git(reservation.path, ["status", "--porcelain"]);
            const result = await workflowValidationContext.resolve({ projectRoot: root, planName: "p" });
            assertEquals(result.kind, "blocked");
            if (result.kind === "blocked") assertEquals(result.reason, "worktree_recovery_blocked");
            assertEquals(await fsReadFile(path, "utf8"), text);
            assertEquals(await git(reservation.path, ["status", "--porcelain"]), before);
        });
    } finally {
        await fsRm(parent, { recursive: true, force: true });
        await fsRm(root, { recursive: true, force: true });
    }
});

test("validation preserves a moved worktree whose Plan does not prove the recorded attempt", async () => {
    const projectRoot = await baseRepo.checkout();
    const parent = await fsMkdtemp(join(tmpdir(), "unproven-worktree-move-"));
    const original = join(parent, "original");
    const moved = join(parent, "moved");
    const branch = "worktree/unproven";
    try {
        await withRetainedPlanFixture(projectRoot, async () => {
            await seedPlan(projectRoot, "p", "# Implemented Plan\n", {
                planId: "stable-p",
                classification: "PLANNED_CHANGE",
                status: "implemented",
            });
            await git(projectRoot, ["worktree", "add", "-b", branch, original, "HEAD"]);
            const baseCommit = await git(original, ["rev-parse", "HEAD"]);
            const baseTree = await git(original, ["rev-parse", "HEAD^{tree}"]);
            const timestamp = new Date().toISOString();
            await addEntry(projectRoot, {
                id: "saved-attempt",
                planId: "stable-p",
                planName: "p",
                baseBranch: "main",
                baseRef: "refs/heads/main",
                baseCommit,
                baseTree,
                branch,
                path: original,
                status: "completed",
                createdAt: timestamp,
                updatedAt: timestamp,
            });
            await git(projectRoot, ["worktree", "move", original, moved]);
            const movedPlan = join(moved, "docs/plans/p.md");
            await fsMkdir(dirname(movedPlan), { recursive: true });
            await fsWriteFile(movedPlan, "---\nplanId: stable-p\nworktreeId: another-attempt\n---\n# Preserved\n");

            const result = await workflowValidationContext.resolve({ projectRoot, planName: "p" });

            assertEquals(result.kind, "blocked");
            if (result.kind === "blocked") assertEquals(result.reason, "worktree_recovery_blocked");
            assertEquals((await findById(projectRoot, "saved-attempt"))?.path, original);
            assertStringIncludes(await fsReadFile(movedPlan, "utf8"), "another-attempt");
        });
    } finally {
        await fsRm(parent, { recursive: true, force: true });
        await fsRm(projectRoot, { recursive: true, force: true });
    }
});

test("resolveValidationExecutionContext allows a legacy creation tree to differ from a retry baseline", async () => {
    const projectRoot = await baseRepo.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        const parent = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        try {
            const creationTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
            const worktreePath = `${parent}/wt`;
            await git(projectRoot, ["worktree", "add", "-b", "runwield/worktree/p-wt", worktreePath, "HEAD"]);
            await enterProjectRuntime(worktreePath);
            await fsWriteFile(`${worktreePath}/dependency.txt`, "integrated dependency\n");
            await git(worktreePath, ["add", "dependency.txt"]);
            await git(worktreePath, ["commit", "-m", "integrate dependency before retry"]);
            const baselineTree = await git(worktreePath, ["rev-parse", "HEAD^{tree}"]);
            await seedPlan(worktreePath, "p", "# Plan", { classification: "PLANNED_CHANGE", status: "implemented" });
            await seedPlan(projectRoot, "p", "# Plan", {
                classification: "PLANNED_CHANGE",
                status: "implemented",
                executionBaselineTree: baselineTree,
                worktreeId: "wt-1",
                worktreePath,
                worktreeBranch: "runwield/worktree/p-wt",
                worktreeBaseBranch: "main",
                worktreeStatus: "completed",
            });
            await addEntry(projectRoot, {
                id: "wt-1",
                planName: "p",
                planId: "plan-p",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                baseTree: creationTree,
                branch: "runwield/worktree/p-wt",
                path: worktreePath,
                status: "completed",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });

            const result = await workflowValidationContext.resolve({ projectRoot, planName: "p", triageMeta: {} });
            assertEquals(result.kind, "ok");
            if (result.kind === "ok") {
                assertEquals(result.context.executionMode, "worktree");
                assertEquals(result.persistedLegacyExecutionMode, false);
            }
        } finally {
            await fsRm(projectRoot, { recursive: true }).catch(() => {});
            await fsRm(parent, { recursive: true }).catch(() => {});
        }
    });
});

test("resolveValidationExecutionContext fixes a stale registry path from Git", async () => {
    const projectRoot = await baseRepo.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        const parent = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        try {
            const baselineTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
            const actualPath = `${parent}/actual`;
            const stalePath = `${parent}/gone`;
            const branch = "runwield/worktree/p-stale-path";
            await git(projectRoot, ["worktree", "add", "-b", branch, actualPath, "HEAD"]);
            await enterProjectRuntime(actualPath);
            await seedPlan(actualPath, "p", "# Plan", { classification: "PLANNED_CHANGE", status: "implemented" });
            await seedPlan(projectRoot, "p", "# Plan", {
                planId: "plan-p",
                classification: "PLANNED_CHANGE",
                status: "implemented",
                executionMode: "worktree",
                worktreeId: "wt-stale",
            });
            await addEntry(projectRoot, {
                id: "wt-stale",
                planName: "p",
                planId: "plan-p",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                baseTree: baselineTree,
                executionBaselineTree: baselineTree,
                branch,
                path: stalePath,
                status: "completed",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });

            const result = await workflowValidationContext.resolve({ projectRoot, planName: "p" });

            assertEquals(result.kind, "ok", result.kind === "blocked" ? result.message : undefined);
            if (result.kind === "ok") assertEquals(result.context.executionCwd, await fsRealpath(actualPath));
            const fixedPath = (await findById(projectRoot, "wt-stale"))?.path;
            assertEquals(fixedPath ? await fsRealpath(fixedPath) : null, await fsRealpath(actualPath));
        } finally {
            await fsRm(projectRoot, { recursive: true }).catch(() => {});
            await fsRm(parent, { recursive: true }).catch(() => {});
        }
    });
});

test("resolveValidationExecutionContext recovers missing worktree metadata from registry by plan name", async () => {
    const projectRoot = await baseRepo.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        const parent = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        try {
            const baselineTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
            const worktreePath = `${parent}/wt`;
            await git(projectRoot, ["worktree", "add", "-b", "runwield/worktree/p-wt", worktreePath, "HEAD"]);
            await enterProjectRuntime(worktreePath);
            await fsWriteFile(`${worktreePath}/file.txt`, "base\nimplemented\n");
            await git(worktreePath, ["add", "file.txt"]);
            await git(worktreePath, ["commit", "-m", "implement p"]);
            await seedPlan(projectRoot, "p", "# Plan", {
                classification: "PLANNED_CHANGE",
                status: "implemented",
                failureReason: "CI validation failed.",
            });
            const plan = await ensurePlanIdentity(projectRoot, "p");
            if (!plan?.planId) throw new Error("Expected Plan ID");
            await addEntry(projectRoot, {
                id: "wt-1",
                planName: "p",
                planId: plan.planId,
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                baseTree: baselineTree,
                executionBaselineTree: baselineTree,
                branch: "runwield/worktree/p-wt",
                path: worktreePath,
                status: "validation_failed",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });

            const result = await workflowValidationContext.resolve({ projectRoot, planName: "p", triageMeta: {} });
            assertEquals(result.kind, "ok");
            if (result.kind === "ok") {
                assertEquals(result.context.executionMode, "worktree");
                assertEquals(result.context.executionCwd, await fsRealpath(worktreePath));
                if (result.context.executionMode === "worktree") {
                    assertEquals(result.context.baselineTree, baselineTree);
                    assertEquals(result.context.worktreeId, "wt-1");
                    assertEquals(result.context.worktreeBranch, "runwield/worktree/p-wt");
                    assertEquals(result.context.worktreeBaseBranch, "main");
                }
                assertEquals(result.persistedLegacyExecutionMode, false);
            }
            const persistedPlan = await checkoutPlanDocuments.open(projectRoot).load("p");
            assertEquals(persistedPlan?.attrs.worktreeId, "wt-1", "loaded views join the registry");
            const document = parsePlanFrontMatter(persistedPlan?.markdown || "").attrs;
            assertEquals(document.worktreeId, undefined);
            assertEquals(document.executionMode, undefined);
            assertEquals(document.executionBaselineTree, undefined);
            assertEquals(document.worktreePath, undefined);
            assertEquals(document.worktreeBranch, undefined);
            assertEquals(document.worktreeBaseBranch, undefined);
        } finally {
            await fsRm(projectRoot, { recursive: true }).catch(() => {});
            await fsRm(parent, { recursive: true }).catch(() => {});
        }
    });
});

test("pre-registry recovery uses the saved checkout Plan baseline instead of the Session snapshot", async () => {
    const projectRoot = await baseRepo.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        const parent = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        try {
            const executionCwd = join(parent, "execution");
            const branch = "runwield/worktree/p-retained";
            const attemptId = "retained-p";
            const savedBaseline = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
            await git(projectRoot, ["worktree", "add", "-b", branch, executionCwd]);
            await enterProjectRuntime(executionCwd);
            const plans = join(executionCwd, "docs", "plans");
            await fsMkdir(plans, { recursive: true });
            const planPath = join(plans, "p.md");
            const planMarkdown = `---\nplanId: plan-p\nclassification: PLANNED_CHANGE\nworkKind: FEATURE\nstatus: implemented\nexecutionBaselineTree: ${savedBaseline}\n---\n# Plan\n`;
            await fsWriteFile(planPath, planMarkdown);
            await fsWriteFile(join(executionCwd, "file.txt"), "First part of implementation.\n");
            await git(executionCwd, ["add", "file.txt"]);
            await git(executionCwd, ["commit", "-m", "Partially implement"]);
            const staleSessionBaseline = await git(executionCwd, ["rev-parse", "HEAD^{tree}"]);
            await fsWriteFile(join(executionCwd, "second.txt"), "Second part of implementation.\n");
            const retainedPlan = await checkoutPlanDocuments.open(executionCwd).load("p");
            const saved = parsePlanFrontMatter(retainedPlan?.markdown || "").attrs;
            assertEquals(saved.worktreeId, undefined);
            assertEquals(saved.executionBaselineTree, savedBaseline);
            assertEquals(await findById(projectRoot, attemptId), null);

            const options = {
                projectRoot,
                planName: "p",
                explicitContext: {
                    planName: "p",
                    executionMode: "worktree" as const,
                    executionCwd,
                    worktreeId: attemptId,
                    worktreeBranch: branch,
                    worktreeBaseBranch: "main",
                    baselineTree: staleSessionBaseline,
                },
            };
            const conflictingMarkdown = planMarkdown.replace(
                "---\n",
                `---\nworktreePath: ${JSON.stringify(join(parent, "different-missing-checkout"))}\n`,
            );
            await fsWriteFile(planPath, conflictingMarkdown);
            const conflict = await workflowValidationContext.resolve(options);
            assertEquals(conflict.kind, "blocked");
            if (conflict.kind === "blocked") assertEquals(conflict.reason, "missing_registry_entry");
            assertEquals(await findById(projectRoot, attemptId), null);
            assertEquals(await fsReadFile(planPath, "utf8"), conflictingMarkdown);

            await fsWriteFile(planPath, planMarkdown);
            const result = await workflowValidationContext.resolve(options);

            assertEquals(result.kind, "ok", result.kind === "blocked" ? result.message : undefined);
            if (result.kind === "ok" && result.context.executionMode === "worktree") {
                assertEquals(result.context.baselineTree, savedBaseline);
                assertEquals(
                    result.selfHealNotices?.some(({ kind }) => kind === "worktree_record_rebuilt"),
                    true,
                );
            }
            assertEquals((await findById(projectRoot, attemptId))?.executionBaselineTree, savedBaseline);
        } finally {
            await fsRm(projectRoot, { recursive: true });
            await fsRm(parent, { recursive: true });
        }
    });
});

test("resolveValidationExecutionContext repairs a saved baseline that hides completed code", async () => {
    const projectRoot = await baseRepo.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        const parent = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        try {
            const creationTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
            const worktreePath = `${parent}/wt`;
            await git(projectRoot, ["worktree", "add", "-b", "runwield/worktree/p-wt", worktreePath, "HEAD"]);
            await enterProjectRuntime(worktreePath);
            await fsWriteFile(`${worktreePath}/dependency.txt`, "integrated dependency\n");
            await git(worktreePath, ["add", "dependency.txt"]);
            await git(worktreePath, ["commit", "-m", "establish execution baseline"]);
            const registryBaselineTree = await git(worktreePath, ["rev-parse", "HEAD^{tree}"]);
            await seedPlan(projectRoot, "p", "# Plan", {
                classification: "PLANNED_CHANGE",
                status: "implemented",
                executionMode: "worktree",
                executionBaselineTree: creationTree,
                worktreeId: "wt-1",
                worktreePath,
                worktreeBranch: "runwield/worktree/p-wt",
                worktreeBaseBranch: "main",
                worktreeStatus: "completed",
            });
            await addEntry(projectRoot, {
                id: "wt-1",
                planName: "p",
                planId: "plan-p",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                baseTree: creationTree,
                executionBaselineTree: registryBaselineTree,
                branch: "runwield/worktree/p-wt",
                path: worktreePath,
                status: "completed",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });

            const result = await workflowValidationContext.resolve({ projectRoot, planName: "p" });
            assertEquals(result.kind, "ok");
            if (result.kind === "ok" && result.context.executionMode === "worktree") {
                assertEquals(result.context.baselineTree, creationTree);
                assertEquals(result.selfHealNotices, [
                    { kind: "review_range_fixed", planName: "p" },
                    { kind: "execution_plan_fixed", planName: "p" },
                ]);
            }
            assertEquals((await findById(projectRoot, "wt-1"))?.executionBaselineTree, creationTree);
        } finally {
            await fsRm(projectRoot, { recursive: true }).catch(() => {});
            await fsRm(parent, { recursive: true }).catch(() => {});
        }
    });
});

test("resolveValidationExecutionContext ignores stale caller and session context", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    return await withRetainedPlanFixture(cwd, async () => {
        try {
            await seedPlan(cwd, "p", "# Plan", { classification: "PLANNED_CHANGE", status: "implemented" });
            const result = await workflowValidationContext.resolve({
                projectRoot: cwd,
                planName: "p",
                explicitContext: { planName: "p", executionMode: "worktree", executionCwd: "/worktree-a" },
                activeWorkflow: { planName: "p", executionMode: "worktree", executionCwd: "/worktree-b" },
            });
            assertEquals(result.kind, "blocked");
            if (result.kind === "blocked") assertEquals(result.reason, "incomplete_worktree_identity");
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("resolveValidationExecutionContext uses imported controller mode instead of stale caller mode", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    return await withRetainedPlanFixture(cwd, async () => {
        try {
            await seedPlan(cwd, "p", "# Plan", {
                classification: "PLANNED_CHANGE",
                status: "implemented",
                executionMode: "worktree",
                executionBaselineTree: "tree",
                worktreeId: "wt-1",
                worktreePath: "/tmp/wt",
                worktreeBranch: "runwield/worktree/p-wt",
                worktreeBaseBranch: "main",
            });
            const result = await workflowValidationContext.resolve({
                projectRoot: cwd,
                planName: "p",
                explicitContext: { planName: "p", nonGitInPlace: true },
            });
            assertEquals(result.kind, "blocked");
            if (result.kind === "blocked") assertEquals(result.reason, "worktree_inspection_failed");
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("resolveValidationExecutionContext recovers committed worktree baseline without a copied Plan file", async () => {
    const projectRoot = await baseRepo.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        const parent = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        try {
            const baselineTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
            const worktreePath = `${parent}/wt`;
            await git(projectRoot, ["worktree", "add", "-b", "runwield/worktree/p-wt", worktreePath, "HEAD"]);
            await enterProjectRuntime(worktreePath);
            await fsWriteFile(`${worktreePath}/file.txt`, "base\nimplemented\n");
            await git(worktreePath, ["add", "file.txt"]);
            await git(worktreePath, ["commit", "-m", "implement p"]);
            await seedPlan(projectRoot, "p", "# Plan", {
                classification: "PLANNED_CHANGE",
                status: "implemented",
                worktreeId: "wt-1",
                worktreePath,
                worktreeBranch: "runwield/worktree/p-wt",
                worktreeBaseBranch: "main",
                worktreeStatus: "completed",
            });
            const plan = await ensurePlanIdentity(projectRoot, "p");
            if (!plan?.planId) throw new Error("Expected Plan ID");
            await addEntry(projectRoot, {
                id: "wt-1",
                planName: "p",
                planId: plan.planId,
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                baseTree: baselineTree,
                branch: "runwield/worktree/p-wt",
                path: worktreePath,
                status: "completed",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });

            const canonicalMarkdownBeforeResolution = (await checkoutPlanDocuments.open(projectRoot).load("p"))
                ?.markdown;
            const result = await workflowValidationContext.resolve({
                projectRoot,
                planName: "p",
                triageMeta: {},
            });

            assertEquals(result.kind, "ok");
            if (result.kind === "ok") {
                assertEquals(result.context.executionMode, "worktree");
                if (result.context.executionMode === "worktree") {
                    assertEquals(result.context.executionCwd, await fsRealpath(worktreePath));
                    assertEquals(result.context.baselineTree, baselineTree);
                }
                assertEquals(result.persistedLegacyExecutionMode, false);
                assertEquals(result.restoredPlanFile, { relativePath: "docs/plans/p.md" });
            }
            assertEquals(
                await fsReadFile(`${worktreePath}/docs/plans/p.md`, "utf8"),
                canonicalMarkdownBeforeResolution,
            );
            const persistedPlan = await checkoutPlanDocuments.open(projectRoot).load("p");
            assertEquals(persistedPlan?.attrs.executionMode, "worktree");
            assertEquals(persistedPlan?.attrs.executionBaselineTree, baselineTree);
            assertEquals(parsePlanFrontMatter(persistedPlan?.markdown || "").attrs.executionMode, undefined);
        } finally {
            await fsRm(projectRoot, { recursive: true }).catch(() => {});
            await fsRm(parent, { recursive: true }).catch(() => {});
        }
    });
});

test("resolveValidationExecutionContext makes registry identity authoritative over stale Plan copies", async () => {
    const projectRoot = await baseRepo.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        const parent = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        try {
            const baselineTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
            const worktreePath = `${parent}/wt`;
            await git(projectRoot, ["worktree", "add", "-b", "runwield/worktree/p-wt", worktreePath, "HEAD"]);
            await enterProjectRuntime(worktreePath);
            await seedPlan(worktreePath, "p", "# Plan", {
                planId: "worktree-plan-id",
                classification: "PLANNED_CHANGE",
                status: "implemented",
            });
            await seedPlan(projectRoot, "p", "# Plan", {
                planId: "canonical-plan-id",
                classification: "PLANNED_CHANGE",
                status: "implemented",
                executionMode: "worktree",
                executionBaselineTree: baselineTree,
                worktreeId: "wt-1",
                worktreePath,
                worktreeBranch: "runwield/worktree/p-wt",
                worktreeBaseBranch: "main",
                worktreeStatus: "completed",
            });
            await addEntry(projectRoot, {
                id: "wt-1",
                planName: "p",
                planId: "plan-p",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                baseTree: baselineTree,
                branch: "runwield/worktree/p-wt",
                path: worktreePath,
                status: "completed",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });

            const documents = checkoutPlanDocuments.open(worktreePath);
            assertEquals(await documents.load("missing"), null);
            assertEquals(
                await checkoutExecutionBindings.reconcileWorktree({
                    executionCwd: worktreePath,
                    planName: "missing",
                    worktreeId: "wt-1",
                }),
                { identityRepaired: false, legacyExecutionMode: false },
            );

            await seedPlan(worktreePath, "other", "# Unrelated Plan", { planId: "unrelated-plan" });
            const unrelated = await documents.load("other");
            if (!unrelated) throw new Error("Expected the unrelated Plan");
            await assertRejects(
                () =>
                    checkoutExecutionBindings.reconcileWorktree({
                        executionCwd: worktreePath,
                        planName: "other",
                        worktreeId: "wt-1",
                    }),
                Error,
                "Recorded execution identity changed.",
            );
            assertEquals(await documents.load("other"), unrelated);

            // Three ids for one Plan: the primary-checkout file, the execution Plan,
            // and the registry entry. Once execution starts, the registry identifies
            // the attempt and the execution Plan is its authoritative Plan file. The
            // unrelated primary checkout is never rewritten.
            const result = await workflowValidationContext.resolve({ projectRoot, planName: "p", triageMeta: {} });
            assertEquals(result.kind, "ok");
            if (result.kind !== "ok") return;
            const notices = result.selfHealNotices || [];
            assertEquals(notices, [{ kind: "execution_plan_fixed", planName: "p" }]);

            // The execution Plan converges on the durable attempt id. The primary
            // checkout remains byte-for-byte outside the recovery transaction.
            const healed = await documents.load("p");
            if (!healed) throw new Error("Expected the repaired execution Plan");
            assertEquals(healed.attrs.planId, "plan-p");
            const entry = await findById(projectRoot, "wt-1");
            assertEquals(entry?.planId, "plan-p");
            const canonical = await checkoutPlanDocuments.open(projectRoot).load("p");
            assertEquals(
                canonical?.attrs.planId,
                "canonical-plan-id",
                "the canonical Plan is never rewritten from a copy",
            );

            await pruneEntry(projectRoot, "wt-1");
            assertEquals(await findById(projectRoot, "wt-1"), null);
            const afterPruning = await documents.load("p");
            if (!afterPruning) throw new Error("Expected the execution Plan after pruning");
            await assertRejects(
                () =>
                    checkoutExecutionBindings.reconcileWorktree({
                        executionCwd: worktreePath,
                        planName: "p",
                        worktreeId: "wt-1",
                    }),
                Error,
                "Recorded execution identity changed.",
            );
            assertEquals(await fsReadFile(healed.path, "utf8"), healed.markdown);
            assertEquals(await documents.load("p"), afterPruning);
        } finally {
            await fsRm(projectRoot, { recursive: true }).catch(() => {});
            await fsRm(parent, { recursive: true }).catch(() => {});
        }
    });
});

test("a damaged worktree registry blocks with commands instead of a stack trace", async () => {
    const projectRoot = await baseRepo.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        try {
            await seedPlan(projectRoot, "p", "# Plan", {
                planId: "plan-ambiguous",
                classification: "PLANNED_CHANGE",
                status: "implemented",
                executionMode: "worktree",
            });
            // addEntry refuses to create a second live attempt, which is the guard working.
            // The damage this covers arrives the other way: a hand-edited file or a branch
            // merge that concatenated two registries.
            const baseCommit = await git(projectRoot, ["rev-parse", "HEAD"]);
            const attempt = (id: string, status: string) => ({
                id,
                planName: "p",
                planId: "plan-ambiguous",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit,
                branch: `runwield/worktree/p-${id}`,
                path: `${projectRoot}/${id}`,
                status,
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            const registryPath = getWorktreeRegistryPath(projectRoot);
            await fsMkdir(dirname(registryPath), { recursive: true });
            await fsWriteFile(
                registryPath,
                JSON.stringify({ version: 2, entries: [attempt("wt-x", "active"), attempt("wt-y", "completed")] }),
            );

            const result = await workflowValidationContext.resolve({ projectRoot, planName: "p", triageMeta: {} });
            assertEquals(result.kind, "blocked");
            if (result.kind !== "blocked") return;
            assertEquals(result.reason, "worktree_registry_ambiguous");
            assertStringIncludes(result.message, "wt-x");
            assertStringIncludes(result.message, "wt-y");
            assertStringIncludes(result.message, "What you can do:");
            assertStringIncludes(result.message, "plans doctor");
            assertStringIncludes(result.message, "load-plan p");
        } finally {
            await fsRm(projectRoot, { recursive: true }).catch(() => {});
        }
    });
});

test("resolveValidationExecutionContext replaces a stale caller path with the saved worktree path", async () => {
    const projectRoot = await baseRepo.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        const parent = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        try {
            const baselineTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
            const worktreePath = `${parent}/wt`;
            const otherPath = `${parent}/other`;
            await git(projectRoot, ["worktree", "add", "-b", "runwield/worktree/p-wt", worktreePath, "HEAD"]);
            await enterProjectRuntime(worktreePath);
            await seedPlan(worktreePath, "p", "# Plan", { classification: "PLANNED_CHANGE", status: "implemented" });
            await fsMkdir(otherPath);
            await seedPlan(projectRoot, "p", "# Plan", {
                classification: "PLANNED_CHANGE",
                status: "implemented",
                executionMode: "worktree",
                executionBaselineTree: baselineTree,
                worktreeId: "wt-1",
                worktreePath,
                worktreeBranch: "runwield/worktree/p-wt",
                worktreeBaseBranch: "main",
                worktreeStatus: "completed",
            });
            await addEntry(projectRoot, {
                id: "wt-1",
                planName: "p",
                planId: "plan-p",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                baseTree: baselineTree,
                branch: "runwield/worktree/p-wt",
                path: worktreePath,
                status: "completed",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            const result = await workflowValidationContext.resolve({
                projectRoot,
                planName: "p",
                explicitContext: {
                    planName: "p",
                    executionMode: "worktree",
                    executionCwd: otherPath,
                    baselineTree,
                    worktreeId: "wt-1",
                    worktreeBranch: "runwield/worktree/p-wt",
                    worktreeBaseBranch: "main",
                },
            });
            assertEquals(result.kind, "ok");
            if (result.kind === "ok") assertEquals(result.context.executionCwd, await fsRealpath(worktreePath));
        } finally {
            await fsRm(projectRoot, { recursive: true }).catch(() => {});
            await fsRm(parent, { recursive: true }).catch(() => {});
        }
    });
});

for (const primaryBranch of [false, true]) {
    test(`validation rejects primary checkout before repair (branch in primary: ${primaryBranch})`, async () => {
        const projectRoot = await baseRepo.checkout();
        return await withRetainedPlanFixture(projectRoot, async () => {
            try {
                const branch = "worktree/primary-guard";
                const path = primaryBranch ? `${projectRoot}/missing-attempt` : projectRoot;
                if (primaryBranch) await git(projectRoot, ["switch", "-c", branch]);
                await seedPlan(projectRoot, "p", "# Plan", {
                    planId: "primary-guard-plan",
                    classification: "PLANNED_CHANGE",
                    status: "implemented",
                    executionMode: "worktree",
                    worktreeId: "primary-guard",
                    worktreePath: path,
                    worktreeBranch: branch,
                    worktreeBaseBranch: "main",
                });
                await addEntry(projectRoot, {
                    id: "primary-guard",
                    planName: "p",
                    planId: "primary-guard-plan",
                    path,
                    branch,
                    baseBranch: "main",
                    baseRef: "main",
                    baseCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                    status: "completed",
                    createdAt: "2026-09-08T00:00:00Z",
                    updatedAt: "2026-09-08T00:00:00Z",
                });
                await fsWriteFile(`${projectRoot}/file.txt`, "unsaved developer work\n");
                await fsWriteFile(`${projectRoot}/untracked.txt`, "keep me\n");
                const before = await findById(projectRoot, "primary-guard");
                const status = await git(projectRoot, ["status", "--porcelain"]);
                const head = await git(projectRoot, ["rev-parse", "HEAD"]);
                const result = await workflowValidationContext.resolve({ projectRoot, planName: "p" });
                assertEquals(result.kind, "blocked");
                if (result.kind === "blocked")
                    assertEquals(result.reason, "primary_checkout_is_not_execution_worktree");
                assertEquals(await git(projectRoot, ["branch", "--show-current"]), primaryBranch ? branch : "main");
                assertEquals(await git(projectRoot, ["rev-parse", "HEAD"]), head);
                assertEquals(await git(projectRoot, ["status", "--porcelain"]), status);
                assertEquals(await fsReadFile(`${projectRoot}/file.txt`, "utf8"), "unsaved developer work\n");
                assertEquals(await fsReadFile(`${projectRoot}/untracked.txt`, "utf8"), "keep me\n");
                assertEquals(await findById(projectRoot, "primary-guard"), before);
                if (!primaryBranch) assertEquals(await git(projectRoot, ["branch", "--list", branch]), "");
            } finally {
                await fsRm(projectRoot, { recursive: true });
            }
        });
    });
}

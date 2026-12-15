import { sessionExecutionPreparationHost } from "@runwield/session-runtime/execution-setup";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import {
    recordPlanEvent,
    holdPlanFixtureCatalogLock,
    holdPlanFixtureLock,
} from "../plans/testing/plan-state-fixture.ts";
import {
    seedPlanState,
    seedPlan,
    inspectPlanFixtureController,
    seedPlanController,
} from "../plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../plans/testing/retained-plan-fixture.ts";
import { enterProjectRuntime, resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { assertEquals, assertRejects } from "../../assertions.ts";
import { runtimeSourceArgs } from "../../runtime-source-args.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { getCwd } from "@runwield/resources/home";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { realpathSync as fsRealpathSync } from "node:fs";
import {
    lstat as fsLstat,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { fileURLToPath as fromFileUrl } from "node:url";
import { join } from "node:path";
import { getRunWieldRuntimeDir, PROJECT_INTERNAL_RUNTIME_DIR_NAME } from "@runwield/project-runtime/legacy-paths";

import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";
import { HostedSession } from "@runwield/session-runtime/host";

import { findById, getWorktreeRegistryPath, pruneEntry } from "@runwield/project-runtime/test-fixtures";
import { addEntry } from "@runwield/project-runtime/test-fixtures";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";

import { checkoutPlanning } from "@runwield/plans/checkout-planning";
import { workflowValidationContext } from "@runwield/workflow/validation-execution-context";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { preparePlanReviewVersion } from "@runwield/plans/retained-plan-review";
import { executePlanAction } from "@runwield/workflow/plan-actions";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";

const fixture = defineCommittedGitFixture({ ".gitignore": ".wld/\n", "app.ts": "// application\n" });

async function pathExists(path: string): Promise<boolean> {
    return await fsStat(path)
        .then(() => true)
        .catch(() => false);
}

function selectedInternalLockPath(root: string, name: string): string {
    return join(resolveProjectRuntimeLayout(root).selected.planLocksDir, name);
}

test("Plan locks stay in the linked checkout while primary locks remain independent", async () => {
    const root = await fixture.checkout({ prefix: "rw-selected-lock-primary-" });
    return await withRetainedPlanFixture(root, async () => {
        const container = await fsMkdtemp(join(tmpdir(), "rw-selected-lock-tree-"));
        const selected = join(container, "selected");
        try {
            await git(root, ["worktree", "add", "-b", "worktree/selected-locks", selected, "HEAD"]);
            await enterProjectRuntime(selected);
            const selectedLock = selectedInternalLockPath(selected, "demo.lock");
            const selectedCatalog = selectedInternalLockPath(selected, "catalog.lock");
            const primaryLock = selectedInternalLockPath(root, "demo.lock");
            const primaryCatalog = selectedInternalLockPath(root, "catalog.lock");
            const legacySelectedLock = join(getRunWieldRuntimeDir(fsRealpathSync(selected)), "plan-locks", "demo.lock");
            const legacySelectedCatalog = join(
                getRunWieldRuntimeDir(fsRealpathSync(selected)),
                "plan-locks",
                "catalog.lock",
            );
            const primaryRegistryPath = getWorktreeRegistryPath(root);
            const selectedRegistryPath = join(
                getRunWieldRuntimeDir(fsRealpathSync(selected)),
                PROJECT_INTERNAL_RUNTIME_DIR_NAME,
                "worktrees.json",
            );
            const baseCommit = await git(root, ["rev-parse", "HEAD"]);
            await addEntry(selected, {
                id: "selected-entry",
                planName: "demo",
                planId: "plan-demo",
                baseBranch: "main",
                baseRef: "main",
                baseCommit,
                branch: "worktree/selected-locks",
                path: selected,
                status: "active",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            assertEquals((await findById(root, "selected-entry"))?.path, selected);
            await fsLstat(primaryRegistryPath);
            assertEquals(await pathExists(selectedRegistryPath), false);
            await seedPlanController(
                selected,
                { planName: "demo", planId: "plan-demo" },
                {
                    failureReason: "primary proof",
                },
            );
            assertEquals(
                (await inspectPlanFixtureController(root, { planName: "demo", planId: "plan-demo" }))?.state
                    .failureReason,
                "primary proof",
            );
            const planEntries: string[] = [];
            let releaseFirstPlan = () => {};
            let signalFirstPlan = () => {};
            const firstPlanMayFinish = new Promise<void>((resolve) => (releaseFirstPlan = resolve));
            const firstPlanEntered = new Promise<void>((resolve) => (signalFirstPlan = resolve));
            const firstPlan = holdPlanFixtureLock(selected, "demo", async () => {
                planEntries.push("selected-first");
                await fsLstat(selectedLock);
                assertEquals(await pathExists(primaryLock), false);
                assertEquals(await pathExists(legacySelectedLock), false);
                signalFirstPlan();
                await firstPlanMayFinish;
            });
            await firstPlanEntered;
            const selectedSecondPlan = holdPlanFixtureLock(selected, "demo", () =>
                Promise.resolve(planEntries.push("selected-second")),
            );
            await new Promise((resolve) => setTimeout(resolve, 75));
            assertEquals(planEntries, ["selected-first"]);
            await holdPlanFixtureLock(root, "demo", async () => {
                planEntries.push("primary");
                await fsLstat(primaryLock);
            });
            releaseFirstPlan();
            await Promise.all([firstPlan, selectedSecondPlan]);
            assertEquals(planEntries, ["selected-first", "primary", "selected-second"]);
            assertEquals(await pathExists(selectedLock), false);
            assertEquals(await pathExists(primaryLock), false);

            const catalogEntries: string[] = [];
            let releaseFirstCatalog = () => {};
            let signalFirstCatalog = () => {};
            const firstCatalogMayFinish = new Promise<void>((resolve) => (releaseFirstCatalog = resolve));
            const firstCatalogEntered = new Promise<void>((resolve) => (signalFirstCatalog = resolve));
            const firstCatalog = holdPlanFixtureCatalogLock(selected, async () => {
                catalogEntries.push("selected-first");
                await fsLstat(selectedCatalog);
                assertEquals(await pathExists(primaryCatalog), false);
                assertEquals(await pathExists(legacySelectedCatalog), false);
                signalFirstCatalog();
                await firstCatalogMayFinish;
            });
            await firstCatalogEntered;
            const selectedSecondCatalog = holdPlanFixtureCatalogLock(selected, () =>
                Promise.resolve(catalogEntries.push("selected-second")),
            );
            await new Promise((resolve) => setTimeout(resolve, 75));
            assertEquals(catalogEntries, ["selected-first"]);
            await holdPlanFixtureCatalogLock(root, async () => {
                catalogEntries.push("primary");
                await fsLstat(primaryCatalog);
            });
            releaseFirstCatalog();
            await Promise.all([firstCatalog, selectedSecondCatalog]);
            assertEquals(catalogEntries, ["selected-first", "primary", "selected-second"]);
            assertEquals(await pathExists(selectedCatalog), false);
            assertEquals(await pathExists(primaryCatalog), false);
        } finally {
            await git(root, ["worktree", "remove", "--force", selected]).catch(() => {});
            await fsRm(container, { recursive: true }).catch(() => {});
            await fsRm(root, { recursive: true }).catch(() => {});
        }
    });
});

for (const caller of ["Session planning", "Validation"]) {
    const primaryStatus = caller === "Session planning" ? "ready_for_work" : "implemented";
    test(`${caller} rebuilds a missing execution worktree from one rescued branch`, async () => {
        const root = await fixture.checkout({ prefix: "rw-rescued-execution-" });
        return await withRetainedPlanFixture(root, async () => {
            const container = await fsMkdtemp(join(tmpdir(), "rw-rescued-execution-tree-"));
            const executionPath = `${container}/execution`;
            try {
                await seedPlan(root, "demo", "# Demo\n\n## Context\n\nImplement demo.\n", {
                    planId: "rescued-plan-id",
                    classification: "PLANNED_CHANGE",
                    status: primaryStatus,
                    targetBranch: "main",
                });
                await git(root, ["add", "docs"]);
                await git(root, ["commit", "-m", "add Plan"]);
                const baseCommit = await git(root, ["rev-parse", "HEAD"]);
                const baseTree = await git(root, ["rev-parse", "HEAD^{tree}"]);
                await git(root, ["switch", "-c", "rescued/demo"]);
                await fsWriteFile(`${root}/app.ts`, "// rescued implementation\n");
                const plan = await checkoutPlanDocuments.open(root).load("demo");
                assert(plan);
                await seedPlanState(root, "demo", { status: "implemented" }, plan.attrs, {
                    expectedRevision: plan.revision,
                });
                await git(root, ["add", "app.ts", "docs/plans/demo.md"]);
                await git(root, ["commit", "-m", "rescue completed implementation"]);
                await git(root, ["switch", "main"]);
                await fsWriteFile(`${root}/target.ts`, "// newer target work\n");
                await git(root, ["add", "target.ts"]);
                await git(root, ["commit", "-m", "new target work"]);
                await git(root, ["switch", "-c", "rescued/publication"]);
                await git(root, ["merge", "--no-ff", "rescued/demo", "-m", "manually rescue execution commits"]);
                const rescuedCommit = await git(root, ["rev-parse", "HEAD"]);
                await git(root, ["switch", "-c", "rescued/competing", "rescued/demo"]);
                await fsWriteFile(`${root}/app.ts`, "// competing implementation\n");
                await git(root, ["commit", "-am", "diverge from rescued implementation"]);
                await git(root, ["branch", "-D", "rescued/demo"]);
                await git(root, ["switch", "main"]);
                const attempt = {
                    id: "missing-attempt",
                    planName: "demo",
                    planId: "rescued-plan-id",
                    baseBranch: "main",
                    baseRef: "refs/heads/main",
                    baseCommit,
                    baseTree,
                    executionBaselineTree: baseTree,
                    branch: "worktree/demo-missing",
                    path: executionPath,
                    status: "completed" as const,
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                };
                await addEntry(root, attempt);

                assertEquals(await checkoutPlanLocations.readMissingExecutionPlan(root, attempt), null);
                if (caller === "Session planning") {
                    await assertRejects(
                        () => checkoutPlanning.prepareSession({ projectRoot: root, planName: "demo" }),
                        Error,
                        "execution Plan is missing",
                    );
                } else {
                    const ambiguous = await workflowValidationContext.resolve({ projectRoot: root, planName: "demo" });
                    assert(ambiguous.kind === "blocked");
                    assertEquals(ambiguous.reason, "worktree_path_mismatch");
                }
                assertEquals(await pathExists(executionPath), false);
                assertEquals(await git(root, ["branch", "--list", "worktree/demo-missing"]), "");
                assertEquals((await findById(root, attempt.id))?.reattachment, undefined);
                await git(root, ["branch", "-D", "rescued/competing"]);

                await assertRejects(
                    () => checkoutPlanLocations.resolve(root, "demo"),
                    Error,
                    "execution Plan is missing",
                );
                const inspected = await checkoutPlanLocations.inspect(root, "demo");
                assertEquals(inspected.plan?.attrs.status, "implemented");
                assertEquals(inspected.missingExecutionCheckout, true);
                assertEquals(await pathExists(executionPath), false);
                assertEquals(await git(root, ["branch", "--list", "worktree/demo-missing"]), "");

                if (caller === "Session planning") {
                    const prepared = await checkoutPlanning.prepareSession({ projectRoot: root, planName: "demo" });
                    assertEquals(prepared.documentRoot, executionPath);
                } else {
                    const result = await workflowValidationContext.resolve({ projectRoot: root, planName: "demo" });
                    assert(result.kind === "ok", result.kind === "blocked" ? result.message : "");
                    assert(result.context.executionMode === "worktree");
                    assertEquals(result.context.executionCwd, fsRealpathSync(executionPath));
                    assertEquals(result.context.worktreeId, "missing-attempt");
                    assertEquals(result.selfHealNotices, [
                        { kind: "branch_restored", branch: "worktree/demo-missing" },
                        { kind: "worktree_restored", branch: "worktree/demo-missing", planName: "demo" },
                    ]);
                }
                const listed = await checkoutPlanDocuments.open(root).list();

                assertEquals(listed.find((item) => item.name === "demo")?.attrs.status, "implemented");
                assertEquals((await checkoutPlanLocations.resolve(root, "demo")).documentRoot, executionPath);
                assertEquals(await git(root, ["rev-parse", "worktree/demo-missing"]), rescuedCommit);
                assertEquals((await checkoutPlanDocuments.open(root).load("demo"))?.attrs.status, primaryStatus);
                const reattached = await findById(root, "missing-attempt");
                assertEquals(reattached?.planId, "rescued-plan-id");
                assertEquals(reattached?.reattachment, undefined);
            } finally {
                await git(root, ["worktree", "remove", "--force", executionPath]).catch(() => {});
                await fsRm(container, { recursive: true }).catch(() => {});
                await fsRm(root, { recursive: true });
            }
        });
    });
}

for (const surface of ["primary", "execution"]) {
    test(`review from ${surface}, restart, approve and execute keeps the document and attempt`, async () => {
        const root = await fixture.checkout();
        return await withRetainedPlanFixture(root, async () => {
            const first = new HostedSession({ id: "first", cwd: root, eventSink: () => {} });
            const second = new HostedSession({ id: "second", cwd: root, eventSink: () => {} });
            const trees: string[] = [];
            try {
                await seedPlan(root, "demo", "# Demo\n\n## Context\n\nImplement demo.\n", {
                    planId: "demo-id",
                    classification: "PLANNED_CHANGE",
                    status: "ready_for_work",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    targetBranch: "main",
                });
                const initial = await checkoutPlanDocuments.open(root).load("demo");
                assert(initial);
                await startActiveExecutionWorkflow({
                    planName: "demo",
                    triageMeta: initial.attrs,
                    currentStatus: initial.attrs.status,
                    host: sessionExecutionPreparationHost(first),
                });
                const started = first.getActiveExecutionWorkflow();
                assert(started?.executionCwd && started.worktreeId);
                trees.push(started.executionCwd);
                const primaryBytes = await fsReadFile(initial.path, "utf8");
                const execution = await checkoutPlanDocuments.open(started.executionCwd).load("demo");
                assert(execution);
                const reviewedMarkdown = execution.markdown.replace(
                    "Implement demo.",
                    "The revised approved definition.",
                );
                const reviewCwd = surface === "primary" ? root : started.executionCwd;
                const { displayedVersion } = await preparePlanReviewVersion(reviewCwd, "demo", execution.path, {
                    expectedRevision: execution.revision,
                });
                const lifecycle = checkoutPlanLifecycle.open(reviewCwd);
                assert(lifecycle);
                const review = await lifecycle.applyEvent(displayedVersion.planId, {
                    event: "review_approved",
                    displayedVersion,
                    plan: reviewedMarkdown,
                    approvalAction: "run",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                });
                assertEquals(review.approved, true, review.feedback);
                assertEquals((await findById(root, started.worktreeId))?.status, "active");
                const reopened = await checkoutPlanLocations.resolve(root, "demo");
                assert(reopened.plan);
                assertEquals(reopened.plan.attrs.status, "approved");
                assertEquals(reopened.plan.attrs.worktreeId, started.worktreeId);
                assertEquals(reopened.plan.attrs.worktreeBranch, started.worktreeBranch);
                const evidence = await loadPlanActionEvidence(root, "demo-id");
                assertEquals(evidence.kind, "success");
                if (evidence.kind === "success") {
                    assertEquals(evidence.evidence.status, "approved");
                    assertEquals(evidence.evidence.revision, reopened.plan.revision);
                }
                for (const action of ["put_on_hold", "resume_from_hold"] as const) {
                    const fresh = await loadPlanActionEvidence(root, "demo-id");
                    assert(fresh.kind === "success");
                    const changed = await executePlanAction(root, {
                        planId: "demo-id",
                        action,
                        expectedRevision: fresh.evidence.revision,
                        expectedStatus: fresh.evidence.status,
                        expectedWorktree: fresh.evidence.worktree,
                    });
                    assertEquals(changed.kind, "success", changed.message);
                    assertEquals(
                        (await checkoutPlanLocations.resolve(root, "demo")).documentRoot,
                        started.executionCwd,
                    );
                }
                await recordPlanEvent({
                    cwd: root,
                    planName: "demo",
                    event: "readiness_passed",
                    currentStatus: "approved",
                });
                const next = await checkoutPlanLocations.resolve(root, "demo");
                assert(next.plan);
                first.dispose();
                const reader = await captureForegroundProcess(process.execPath, {
                    args: runtimeSourceArgs([
                        "run",
                        "-A",
                        fromFileUrl(new URL("./testing/controller-process-reader.ts", import.meta.url)),
                        root,
                        "demo",
                    ]),
                    cwd: getCwd(),
                });
                assert(reader.success, new TextDecoder().decode(reader.stderr));
                const restarted = JSON.parse(new TextDecoder().decode(reader.stdout));
                assertEquals(restarted.path, execution.path);
                assertEquals(restarted.status, "ready_for_work");
                assertEquals(restarted.primaryStatus, "ready_for_work");
                assertEquals(restarted.worktreeId, started.worktreeId);
                await startActiveExecutionWorkflow({
                    planName: "demo",
                    triageMeta: next.plan.attrs,
                    currentStatus: next.plan.attrs.status,
                    host: sessionExecutionPreparationHost(second),
                });
                const result = second.getActiveExecutionWorkflow();
                assert(result?.executionCwd && result.worktreeId);
                assertEquals(result.executionCwd, started.executionCwd);
                assertEquals(result.worktreeId, started.worktreeId);
                assertEquals(result.worktreeBranch, started.worktreeBranch);
                assertEquals(
                    (await checkoutPlanDocuments.open(result.executionCwd).load("demo"))?.attrs.status,
                    "in_progress",
                );
                assert(
                    (await checkoutPlanDocuments.open(result.executionCwd).load("demo"))?.body.includes(
                        "The revised approved definition.",
                    ),
                );
                assertEquals(await fsReadFile(initial.path, "utf8"), primaryBytes);
                assertEquals(
                    (await git(root, ["show-ref", "--verify", "--hash", `refs/heads/${started.worktreeBranch}`])) !==
                        "",
                    true,
                );
                await pruneEntry(root, result.worktreeId);
                assertEquals((await checkoutPlanLocations.resolve(root, "demo")).documentRoot, root);
            } finally {
                first.dispose();
                second.dispose();
                for (const tree of trees) await git(root, ["worktree", "remove", "--force", tree]);
                await fsRm(root, { recursive: true });
            }
        });
    });
}

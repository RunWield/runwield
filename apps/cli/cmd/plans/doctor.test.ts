import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { transitionRecovery } from "@runwield/plans/transition-recovery";
import { projects } from "@runwield/projects";
import process from "node:process";
import { seedPlan, seedPlanController } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { withRetainedPlanReadFixture } from "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { planPublicationRecovery } from "@runwield/plans/publication-recovery";
import { openNativeFileLock } from "@runwield/resources/fs";
import { realpathSync as fsRealpathSync } from "node:fs";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    realpath as fsRealpath,
    readFile as fsReadFile,
    rm as fsRm,
    stat as fsStat,
    utimes as fsUtimes,
    writeFile as fsWriteFile,
    symlink as fsSymlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { getCwd } from "@runwield/resources/home";
import { getRunWieldRuntimeDir, PROJECT_INTERNAL_RUNTIME_DIR_NAME } from "@runwield/project-runtime/legacy-paths";
import { assertEquals, assertRejects } from "../../../../test-support/assertions.ts";
import { dirname, join } from "node:path";
import { injectFrontMatter } from "@runwield/plans/format";
import { runExecutionPreparationTransition } from "@runwield/plans/checkout-transitions";

import { addEntry, findById, getWorktreeRegistryPath, listEntries } from "@runwield/project-runtime/test-fixtures";
import { runValidationOutcomeTransition } from "@runwield/plans/testing/checkout-transitions";
import { planDoctor } from "@runwield/plans/maintenance";
import { runPlansDoctorCommand } from "./doctor.ts";
import { runPlansCommand } from "./index.ts";
import { defineGitFixture, git } from "../../../../test-support/git-test-fixture.ts";
import { withProcessGlobalTestLock } from "../../../../test-support/process-global-lock.ts";
import {
    enterProjectRuntime,
    resolveProjectRuntimeLayout,
    inspectProjectRuntimeReadAccess,
    withProjectRuntimeReadScope,
} from "@runwield/project-runtime/layout";
import { getLockHostname } from "@runwield/resources/locks";
import { inspectTargetBranchPlansByParent } from "@runwield/plans/project-plan-catalog";
import { seedPlan as savePlan } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";

type WorktreeRegistryEntry = import("@runwield/project-runtime/registry-inspection").WorktreeRegistryEntry;

type WorktreeDeliveryEvidence = import("@runwield/plans/format").WorktreeDeliveryEvidence;

interface DoctorCommandFixture {
    projectRoot: string;
}

interface RegistryFixtureEntry {
    id: string;
    planName: string;
    planId?: string;
    baseBranch: string;
    baseRef: string;
    baseCommit: string;
    branch: string;
    path: string;
    status: string;
    createdAt: string;
    updatedAt: string;
}

interface RegistryFixtureFile {
    version: number;
    entries: RegistryFixtureEntry[];
}

async function withDoctorCommandFixture(run: (fixture: DoctorCommandFixture) => Promise<void>): Promise<void> {
    await withProcessGlobalTestLock(async () => {
        const previousHome = process.env["HOME"];
        const previousSandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
        const previousCwd = getCwd();
        const fixtureRoot = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-command-"));
        const homeDir = join(fixtureRoot, "home");
        const projectRoot = join(fixtureRoot, "project");
        await Promise.all([fsMkdir(homeDir, { recursive: true }), fsMkdir(projectRoot, { recursive: true })]);
        try {
            process.env["HOME"] = homeDir;
            process.env["WLD_TEST_SANDBOX_HOME"] = homeDir;
            process.chdir(projectRoot);
            await withRetainedPlanReadFixture(projectRoot, () => run({ projectRoot }));
        } finally {
            process.chdir(previousCwd);
            if (previousHome === undefined) delete process.env["HOME"];
            else process.env["HOME"] = previousHome;
            if (previousSandboxHome === undefined) delete process.env["WLD_TEST_SANDBOX_HOME"];
            else process.env["WLD_TEST_SANDBOX_HOME"] = previousSandboxHome;
            await fsRm(fixtureRoot, { recursive: true }).catch(() => {});
        }
    });
}

async function captureConsoleLog(run: () => Promise<void>): Promise<string> {
    const originalLog = console.log;
    const logs: string[] = [];
    console.log = (message = "") => logs.push(String(message));
    try {
        await run();
    } finally {
        console.log = originalLog;
    }
    return logs.join("\n");
}

async function captureConsoleOutput(run: () => Promise<void>): Promise<string> {
    const originalLog = console.log;
    const originalWarn = console.warn;
    const originalError = console.error;
    const lines: string[] = [];
    const capture = (message = "") => lines.push(String(message));
    console.log = capture;
    console.warn = capture;
    console.error = capture;
    try {
        await run();
    } finally {
        console.log = originalLog;
        console.warn = originalWarn;
        console.error = originalError;
    }
    return lines.join("\n");
}

async function seedMissingSettledWorktree(projectRoot: string, worktreeId: string): Promise<void> {
    await seedPlan(projectRoot, "demo", "# Demo\n", {
        planId: "plan-command-demo",
        classification: "PLANNED_CHANGE",
        complexity: "LOW",
        summary: "Doctor command fixture.",
        affectedPaths: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        status: "implemented",
        worktreeId,
        worktreeStatus: "abandoned",
    });
    await addEntry(projectRoot, {
        id: worktreeId,
        planName: "demo",
        planId: "plan-command-demo",
        baseBranch: "main",
        baseRef: "HEAD",
        baseCommit: "abc",
        branch: `runwield/worktree/demo-${worktreeId}`,
        path: join(projectRoot, "missing-worktree"),
        status: "abandoned",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
    });
}

// main, plus a side branch carrying work that never reached it.
const ancestryRepo = defineGitFixture(async (repo) => {
    return await withRetainedPlanReadFixture(repo, async () => {
        await fsWriteFile(join(repo, "file.txt"), "base\n");
        await git(repo, ["add", "."]);
        await git(repo, ["commit", "-m", "base"]);
        await git(repo, ["checkout", "-b", "side"]);
        await fsWriteFile(join(repo, "file.txt"), "unpublished\n");
        await git(repo, ["commit", "-am", "unpublished"]);
        await git(repo, ["checkout", "main"]);
    });
});

for (const changedEvidence of ["symlink", "marker", "tracked_runtime"]) {
    test(
        `doctor rechecks ${changedEvidence} between passive scans inside a caller scope`,
        {
            skip: changedEvidence === "symlink" && process.platform === "win32",
        },
        async () => {
            const root = await ancestryRepo.checkout();
            try {
                await savePlan(root, "scope", "# Scope\n", { planId: "scope", status: "draft" });
                const layout = await enterProjectRuntime(root);
                const marker = await fsReadFile(layout.primary.layoutMarkerPath, "utf8");
                const path =
                    changedEvidence === "tracked_runtime"
                        ? join(root, ".wld/internal/scope-evidence")
                        : join(layout.primary.internalRoot, "scope-evidence");
                await withProjectRuntimeReadScope(async () => {
                    const initial = await planDoctor.check(root);
                    assertEquals(initial, { issues: [], repaired: 0 });
                    // Prime the caller after doctor returns: its cached authority must
                    // not be inherited by the next independent doctor scan.
                    assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "ready");
                    if (changedEvidence === "symlink") await fsSymlink(join(root, "file.txt"), path);
                    else if (changedEvidence === "marker") {
                        await fsWriteFile(layout.primary.layoutMarkerPath, JSON.stringify({ version: 999 }));
                    } else {
                        await fsMkdir(dirname(path), { recursive: true });
                        await fsWriteFile(path, "runtime state\n");
                        await git(root, ["add", "-f", ".wld/internal/scope-evidence"]);
                    }
                    const beforeMarker = await fsReadFile(layout.primary.layoutMarkerPath, "utf8");
                    const beforeIndex = await git(root, ["write-tree"]);
                    const report = await planDoctor.check(root);
                    assertEquals(report.repaired, 0);
                    assertEquals(report.issues.length, 1);
                    assertEquals(report.issues[0].kind, "runtime_migration_blocked");
                    assertEquals(
                        report.issues[0].message.includes(
                            changedEvidence === "marker" ? "newer_layout" : changedEvidence,
                        ),
                        true,
                    );
                    assertEquals(await fsReadFile(layout.primary.layoutMarkerPath, "utf8"), beforeMarker);
                    assertEquals(await git(root, ["write-tree"]), beforeIndex);
                    if (changedEvidence === "marker") await fsWriteFile(layout.primary.layoutMarkerPath, marker);
                    else {
                        if (changedEvidence === "tracked_runtime") {
                            await git(root, ["reset", "--", ".wld/internal/scope-evidence"]);
                        }
                        await fsRm(path);
                    }
                    assertEquals(await planDoctor.check(root), initial);
                });
            } finally {
                await fsRm(root, { recursive: true });
            }
        },
    );
}

test("plans doctor reports missing worktree paths without abandoning attempts automatically", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-"));
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            await addEntry(cwd, {
                id: "wt1",
                planName: "demo",
                planId: "plan-1",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: "abc",
                branch: "runwield/worktree/demo-wt1",
                path: `${cwd}/missing-worktree`,
                status: "active",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            const report = await planDoctor.repair(cwd);
            assertEquals(
                report.issues.some((issue) => issue.kind === "missing_worktree_path"),
                true,
            );
            assertEquals(report.repaired, 0);
            assertEquals((await findById(cwd, "wt1"))?.status, "active");
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor repair prunes missing settled worktree registry artifacts", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-prune-"));
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            await addEntry(cwd, {
                id: "wt-settled",
                planName: "demo",
                planId: "plan-1",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: "abc",
                branch: "runwield/worktree/demo-wt-settled",
                path: `${cwd}/missing-merged-worktree`,
                status: "abandoned",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            const report = await planDoctor.repair(cwd);
            assertEquals(
                report.issues.some((issue) => issue.kind === "missing_worktree_path"),
                false,
            );
            assertEquals(report.repaired, 1);
            assertEquals(await listEntries(cwd), []);
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor is report-only without repair", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-readonly-"));
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            await seedPlan(cwd, "missing-id", "# Missing", {
                status: "ready_for_work",
                classification: "PLANNED_CHANGE",
            });
            const registryPath = getWorktreeRegistryPath(cwd);
            await fsMkdir(dirname(registryPath), { recursive: true });
            await fsWriteFile(
                registryPath,
                JSON.stringify({
                    version: 1,
                    entries: [
                        {
                            id: "legacy-wt",
                            planName: "missing-id",
                            baseBranch: "main",
                            baseRef: "HEAD",
                            baseCommit: "abc",
                            branch: "runwield/worktree/missing-id-legacy-wt",
                            path: `${cwd}/missing-worktree`,
                            status: "active",
                            createdAt: "2026-01-01T00:00:00.000Z",
                            updatedAt: "2026-01-01T00:00:00.000Z",
                        },
                    ],
                }),
            );
            const beforePlan = await fsReadFile(join(cwd, "docs", "plans", "missing-id.md"), "utf8");
            const beforeRegistry = await fsReadFile(registryPath, "utf8");

            const report = await planDoctor.check(cwd);
            assertEquals(
                report.issues.some((issue) => issue.kind === "registry_missing_plan_id"),
                true,
            );
            assertEquals(await fsReadFile(join(cwd, "docs", "plans", "missing-id.md"), "utf8"), beforePlan);
            assertEquals(await fsReadFile(registryPath, "utf8"), beforeRegistry);
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor check preserves controller recovery, Plan identity, and catalog locks", async () => {
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-plans-doctor-controller-check-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            const layout = await enterProjectRuntime(cwd);
            await seedPlan(cwd, "controller-check", "# Controller check\n", {
                planId: "plan-controller-check",
                classification: "PLANNED_CHANGE",
                status: "in_progress",
                summary: "Controller inspection fixture.",
                affectedPaths: [],
            });
            await seedPlanController(
                cwd,
                { planId: "plan-controller-check", planName: "controller-check" },
                { executionReport: "preserve this report" },
                {
                    recovery: {
                        worktreeId: "controller-check-attempt",
                        worktreePath: cwd,
                        worktreeBranch: "runwield/worktree/controller-check",
                        worktreeBaseBranch: "main",
                        worktreeStatus: "active",
                    },
                },
            );
            await addEntry(cwd, {
                id: "controller-check-attempt",
                planName: "controller-check",
                planId: "plan-controller-check",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: await git(cwd, ["rev-parse", "HEAD"]),
                branch: "runwield/worktree/controller-check",
                path: cwd,
                status: "active",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            const missingIdPath = join(cwd, "docs", "plans", "missing-id-check.md");
            await fsWriteFile(
                missingIdPath,
                "---\nclassification: FEATURE\nstatus: ready_for_work\n---\n# Missing ID\n",
            );
            const controllerPath = join(layout.primary.controllerPlansDir, "plan-controller-check.json");
            const beforeController = await fsReadFile(controllerPath, "utf8");
            const beforePlan = await fsReadFile(missingIdPath, "utf8");
            const beforeMtime = (await fsStat(missingIdPath)).mtime?.getTime();

            const report = await planDoctor.check(cwd);

            assertEquals(
                report.issues.some((issue) => issue.kind === "obsolete_controller_recovery"),
                true,
            );
            assertEquals(
                report.issues.some((issue) => issue.kind === "missing_plan_id"),
                true,
            );
            assertEquals(await fsReadFile(controllerPath, "utf8"), beforeController);
            assertEquals(JSON.parse(beforeController).recovery.worktreeId, "controller-check-attempt");
            assertEquals(await fsReadFile(missingIdPath, "utf8"), beforePlan);
            assertEquals((await fsStat(missingIdPath)).mtime?.getTime(), beforeMtime);
            assertEquals(
                await fsStat(layout.selected.planCatalogLockPath)
                    .then(() => true)
                    .catch(() => false),
                false,
            );
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor ignores Epic manual QA artifacts", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-manual-qa-"));
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            await fsMkdir(join(cwd, "docs", "plans", "tow-mvp-epic"), { recursive: true });
            await fsWriteFile(join(cwd, "docs", "plans", "tow-mvp-epic", "manual-qa.md"), "# Manual QA\n");
            await fsMkdir(join(cwd, "docs", "plans", "archived", "tow-mvp-epic"), { recursive: true });
            await fsWriteFile(
                join(cwd, "docs", "plans", "archived", "tow-mvp-epic", "manual-qa.md"),
                "---\n: bad yaml\n---\n# Archived Manual QA\n",
            );

            const report = await planDoctor.check(cwd);
            assertEquals(
                report.issues.map((issue) => issue.kind),
                ["runtime_adoption_pending"],
            );
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor compares archived Plan identities with active identities", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-archived-"));
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            await seedPlan(cwd, "active", "# Active", {
                planId: "same-plan-id",
                status: "ready_for_work",
                classification: "PLANNED_CHANGE",
            });
            await fsMkdir(join(cwd, "docs", "plans", "archived"), { recursive: true });
            await fsWriteFile(
                join(cwd, "docs", "plans", "archived", "old.md"),
                injectFrontMatter("# Old", {
                    planId: "same-plan-id",
                    status: "draft",
                    classification: "PLANNED_CHANGE",
                }),
            );

            const report = await planDoctor.check(cwd);
            assertEquals(
                report.issues.some((issue) => issue.kind === "duplicate_plan_id" && issue.planName === "active"),
                true,
            );
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor reports archived legacy recovery without importing it", async () => {
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-plans-doctor-archived-recovery-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            const layout = await enterProjectRuntime(cwd);
            const archivedDir = join(cwd, "docs", "plans", "archived");
            await fsMkdir(archivedDir, { recursive: true });
            await fsWriteFile(
                join(archivedDir, "legacy.md"),
                injectFrontMatter("# Legacy archived\n", {
                    planId: "plan-legacy-archived",
                    classification: "PLANNED_CHANGE",
                    status: "failed",
                    worktreeId: "lost-attempt",
                    worktreeStatus: "active",
                }),
            );
            const controllerPath = join(layout.primary.controllerPlansDir, "plan-legacy-archived.json");

            const report = await planDoctor.check(cwd);

            assertEquals(
                report.issues.some((issue) => issue.kind === "controller_import_pending"),
                true,
            );
            assertEquals(
                report.issues.some((issue) => issue.kind === "archived_plan_with_recoverable_attempt"),
                true,
            );
            assertEquals(
                await fsStat(controllerPath)
                    .then(() => true)
                    .catch(() => false),
                false,
            );
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor reports a pending import from the live execution document", async () => {
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-plans-doctor-execution-import-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        const executionRoot = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-execution-import-worktree-"));
        try {
            const layout = await enterProjectRuntime(cwd);
            const primaryPath = join(cwd, "docs", "plans", "execution-import.md");
            const executionPath = join(executionRoot, "docs", "plans", "execution-import.md");
            await fsMkdir(dirname(primaryPath), { recursive: true });
            await fsMkdir(dirname(executionPath), { recursive: true });
            await fsWriteFile(
                primaryPath,
                injectFrontMatter("# Primary\n", {
                    planId: "plan-execution-import",
                    classification: "PLANNED_CHANGE",
                }),
            );
            const executionDocument = injectFrontMatter("# Execution\n", {
                planId: "plan-execution-import",
                classification: "PLANNED_CHANGE",
                status: "in_progress",
            });
            await fsWriteFile(executionPath, executionDocument);
            await addEntry(cwd, {
                id: "live-execution-import",
                planName: "execution-import",
                planId: "plan-execution-import",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: await git(cwd, ["rev-parse", "HEAD"]),
                branch: "runwield/worktree/execution-import",
                path: executionRoot,
                status: "active",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            const controllerPath = join(layout.primary.controllerPlansDir, "plan-execution-import.json");

            const report = await planDoctor.check(cwd);

            assertEquals(
                report.issues.some(
                    (issue) => issue.kind === "controller_import_pending" && issue.planName === "execution-import",
                ),
                true,
            );
            assertEquals(await fsReadFile(executionPath, "utf8"), executionDocument);
            assertEquals(
                await fsStat(controllerPath)
                    .then(() => true)
                    .catch(() => false),
                false,
            );
        } finally {
            await fsRm(executionRoot, { recursive: true }).catch(() => {});
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor uses a reopened retired execution document", async () => {
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-plans-doctor-retired-document-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        const executionRoot = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-retired-execution-"));
        try {
            await seedPlan(cwd, "reopened", "# Primary\n", {
                planId: "plan-reopened",
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
            });
            const unpublishedCommit = await git(cwd, ["rev-parse", "side"]);
            await fsRm(executionRoot, { recursive: true });
            await git(cwd, ["worktree", "add", "-b", "doctor-retired-fixture", executionRoot, "main"]);
            await projects.checkout.admit(executionRoot);
            await seedPlan(executionRoot, "reopened", "# Execution\n", {
                planId: "plan-reopened",
                classification: "PLANNED_CHANGE",
                status: "verified",
                targetBranch: "main",
                validatedCommit: unpublishedCommit,
            });
            await addEntry(cwd, {
                id: "retired-attempt",
                planName: "reopened",
                planId: "plan-reopened",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: await git(cwd, ["rev-parse", "HEAD"]),
                branch: "runwield/worktree/reopened-retired",
                path: executionRoot,
                status: "abandoned",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            await seedPlanController(
                cwd,
                { planId: "plan-reopened", planName: "reopened" },
                { documentWorktreeId: "retired-attempt" },
            );

            const report = await planDoctor.check(cwd);

            assertEquals(
                report.issues.some(
                    (issue) => issue.kind === "publication_inspection_error" && issue.planName === "reopened",
                ),
                true,
                "Doctor uses the selected execution document instead of the reopened primary copy",
            );
        } finally {
            await fsRm(executionRoot, { recursive: true }).catch(() => {});
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor repairs every safe issue to a fixed point and preserves protected work", async () => {
    await withDoctorCommandFixture(async ({ projectRoot }) => {
        await seedMissingSettledWorktree(projectRoot, "wt-command-report");

        const output = await captureConsoleLog(async () => {
            await runPlansDoctorCommand([]);
        });

        assertEquals(output.includes("Fixed 1 safe Plan problem"), true);
        assertEquals(output.includes("registry"), false);
        assertEquals(await findById(projectRoot, "wt-command-report"), null);
        const secondOutput = await captureConsoleLog(async () => {
            await runPlansDoctorCommand([]);
        });
        assertEquals(secondOutput.includes("Your Plans look good"), true);
    });
});

test("plans doctor command --check reports without changing files", async () => {
    await withDoctorCommandFixture(async ({ projectRoot }) => {
        await seedMissingSettledWorktree(projectRoot, "wt-command-check");
        const registryPath = getWorktreeRegistryPath(projectRoot);
        const before = await fsReadFile(registryPath, "utf8");

        const output = await captureConsoleLog(async () => {
            await runPlansDoctorCommand(["--check"]);
        });

        assertEquals(await fsReadFile(registryPath, "utf8"), before);
        assertEquals((await findById(projectRoot, "wt-command-check"))?.status, "abandoned");
        assertEquals(output.includes("Plans doctor diagnosis: 2 issues found"), true);
        assertEquals(output.includes("Worktree registry"), true);
        assertEquals(output.includes("wt-command-check"), true);
        assertEquals(output.includes("Next steps:"), true);
        assertEquals(output.includes("No files changed"), true);
    });
});

test("plans doctor dispatch check and help never adopt raw legacy state", async () => {
    await withProcessGlobalTestLock(async () => {
        const cwd = await ancestryRepo.checkout({ prefix: "runwield-plans-doctor-dispatch-check-" });
        return await withRetainedPlanReadFixture(cwd, async () => {
            const previousCwd = getCwd();
            try {
                process.chdir(cwd);
                const legacyRegistry = join(cwd, ".wld", "worktrees.json");
                await fsMkdir(dirname(legacyRegistry), { recursive: true });
                await fsWriteFile(legacyRegistry, `${JSON.stringify({ version: 1, entries: [] })}\n`);
                await fsWriteFile(join(cwd, ".gitignore"), "custom-rule\n");
                const beforeRegistry = await fsReadFile(legacyRegistry, "utf8");
                const beforeIgnore = await fsReadFile(join(cwd, ".gitignore"), "utf8");
                const beforeRefs = await git(cwd, ["show-ref"]);
                const beforeIndex = await git(cwd, ["write-tree"]);

                const checkOutput = await captureConsoleLog(async () => {
                    await runPlansCommand(["doctor", "--check", "--repair"]);
                });
                assertEquals(checkOutput.includes("runtime_adoption_pending"), true);
                assertEquals(checkOutput.includes("No files changed"), true);
                assertEquals(await fsReadFile(legacyRegistry, "utf8"), beforeRegistry);
                assertEquals(await fsReadFile(join(cwd, ".gitignore"), "utf8"), beforeIgnore);
                assertEquals(await git(cwd, ["show-ref"]), beforeRefs);
                assertEquals(await git(cwd, ["write-tree"]), beforeIndex);
                assertEquals(
                    await fsStat(join(cwd, ".wld", PROJECT_INTERNAL_RUNTIME_DIR_NAME))
                        .then(() => true)
                        .catch(() => false),
                    false,
                );

                await captureConsoleLog(async () => {
                    await runPlansCommand(["doctor", "--help"]);
                });
                assertEquals(await fsReadFile(legacyRegistry, "utf8"), beforeRegistry);
                assertEquals(await fsReadFile(join(cwd, ".gitignore"), "utf8"), beforeIgnore);
            } finally {
                process.chdir(previousCwd);
                await fsRm(cwd, { recursive: true }).catch(() => {});
            }
        });
    });
});

test("plans doctor reports broad ignore rules without removing them", async () => {
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-plans-doctor-broad-ignore-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            const ignorePath = join(cwd, ".gitignore");
            await fsWriteFile(ignorePath, ".wld/\n");
            const checked = await planDoctor.check(cwd);
            assertEquals(
                checked.issues.some((issue) => issue.kind === "broad_wld_ignore"),
                true,
            );
            assertEquals(await fsReadFile(ignorePath, "utf8"), ".wld/\n");

            const repaired = await planDoctor.repair(cwd);
            assertEquals(
                repaired.issues.some((issue) => issue.kind === "broad_wld_ignore"),
                true,
            );
            const after = await fsReadFile(ignorePath, "utf8");
            assertEquals(after.includes(".wld/\n"), true);
            assertEquals(after.includes(".wld/internal/"), true);
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor tracked-secret refusal never prints secret contents", async () => {
    await withProcessGlobalTestLock(async () => {
        const cwd = await ancestryRepo.checkout({ prefix: "runwield-plans-doctor-secret-" });
        return await withRetainedPlanReadFixture(cwd, async () => {
            const previousCwd = getCwd();
            const sentinel = "DO_NOT_PRINT_THIS_SECRET";
            try {
                process.chdir(cwd);
                const secretPath = join(cwd, ".wld", "internal", "collaboration-secrets.json");
                const tempPath = `${secretPath}.write.tmp`;
                await fsMkdir(dirname(secretPath), { recursive: true });
                await fsWriteFile(secretPath, `${JSON.stringify({ token: sentinel })}\n`);
                await fsWriteFile(tempPath, `${JSON.stringify({ token: `${sentinel}_TEMP` })}\n`);
                await git(cwd, [
                    "add",
                    "-f",
                    ".wld/internal/collaboration-secrets.json",
                    ".wld/internal/collaboration-secrets.json.write.tmp",
                ]);
                const output = await captureConsoleOutput(async () => {
                    await runPlansCommand(["doctor", "--check"]);
                });
                assertEquals(output.includes(sentinel), false);
                assertEquals(output.includes("remove it from repository history"), true);
                assertEquals(output.includes("rotate"), true);
                assertEquals(output.includes("collaboration-secrets.json"), true);
                assertEquals(output.includes("collaboration-secrets.json.write.tmp"), true);
                assertEquals(await fsReadFile(secretPath, "utf8"), `${JSON.stringify({ token: sentinel })}\n`);
                assertEquals(await fsReadFile(tempPath, "utf8"), `${JSON.stringify({ token: `${sentinel}_TEMP` })}\n`);
            } finally {
                process.chdir(previousCwd);
                await fsRm(cwd, { recursive: true }).catch(() => {});
            }
        });
    });
});

test("plans doctor preserves old live and unattributable Plan locks", async () => {
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-plans-doctor-lock-preserve-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            const layout = await enterProjectRuntime(cwd);
            await seedPlan(cwd, "live", "# Live lock\n", {
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
            });
            await fsMkdir(layout.selected.planLocksDir, { recursive: true });
            const livePath = join(layout.selected.planLocksDir, "live.lock");
            const uncertainPath = join(layout.selected.planLocksDir, "uncertain.lock");
            await fsWriteFile(
                livePath,
                JSON.stringify({ pid: process.pid, hostname: getLockHostname(), updatedAtMs: 0 }),
            );
            await fsWriteFile(uncertainPath, "truncated");
            const old = new Date(Date.now() - 60 * 60_000);
            await fsUtimes(livePath, old, old);
            await fsUtimes(uncertainPath, old, old);

            const report = await planDoctor.repair(cwd);
            assertEquals(
                report.issues.some((issue) => issue.kind === "stale_plan_lock"),
                false,
            );
            assertEquals(
                report.issues.some((issue) => issue.kind === "missing_plan_id"),
                true,
            );
            assertEquals(
                (await checkoutPlanDocuments.open(cwd).list()).find((plan) => plan.name === "live")?.attrs.planId,
                undefined,
            );
            assertEquals(
                await fsReadFile(livePath, "utf8")
                    .then(() => true)
                    .catch(() => false),
                true,
            );
            assertEquals(
                await fsReadFile(uncertainPath, "utf8")
                    .then(() => true)
                    .catch(() => false),
                true,
            );
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor command --repair applies safe repairs through the real doctor", async () => {
    await withDoctorCommandFixture(async ({ projectRoot }) => {
        await seedMissingSettledWorktree(projectRoot, "wt-command-repair");

        const output = await captureConsoleLog(async () => {
            await runPlansDoctorCommand(["--repair"]);
        });

        assertEquals(await findById(projectRoot, "wt-command-repair"), null);
        assertEquals(output.includes("Fixed 1 safe Plan problem"), true);
        assertEquals(output.includes("look good now"), true);
        assertEquals(output.includes("Worktree registry"), false);
        assertEquals(output.includes("Diagnosis:"), false);
        assertEquals(output.includes("Next steps:"), false);
    });
});

test("plans doctor command --repair summarizes remaining problems without repeating their details", async () => {
    await withDoctorCommandFixture(async ({ projectRoot }) => {
        await seedMissingSettledWorktree(projectRoot, "wt-command-partial-repair");
        await fsWriteFile(join(projectRoot, "docs", "plans", "broken.md"), "---\nstatus: [\n---\n# Broken\n");

        const output = await captureConsoleLog(async () => {
            await runPlansDoctorCommand(["--repair"]);
        });

        assertEquals(output.includes("Fixed 1 safe problem"), true);
        assertEquals(output.includes("1 problem needs your attention"), true);
        assertEquals(output.includes("Run wld plans doctor --check to see next steps"), true);
        assertEquals(output.includes("broken"), false);
        assertEquals(output.includes("Plan files"), false);
        assertEquals(output.includes("Diagnosis:"), false);
        assertEquals(output.includes("Next steps:"), false);
    });
});

test("plans doctor --repair fixes provable registry drift without touching Git artifacts", async () => {
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-plans-doctor-repair-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        const attemptA = `${cwd}-wt-a`;
        const attemptB = `${cwd}-wt-b`;
        try {
            await seedPlan(cwd, "renamed-plan", "# Renamed\n", {
                planId: "plan-a",
                classification: "PLANNED_CHANGE",
                status: "in_progress",
                summary: "s",
                affectedPaths: [],
                worktreeId: "wt-a",
            });
            await seedPlan(cwd, "legacy-plan", "# Legacy\n", {
                planId: "plan-b",
                classification: "PLANNED_CHANGE",
                status: "in_progress",
                summary: "s",
                affectedPaths: [],
                worktreeId: "wt-b",
            });
            // Legacy evidence must really exist on disk: current writers no longer
            // serialize runtime fields, and joined views are not independent proof.
            const legacyPath = join(cwd, "docs/plans/legacy-plan.md");
            await fsWriteFile(
                legacyPath,
                (await fsReadFile(legacyPath, "utf8")).replace("---\n", "---\nworktreeId: wt-b\n"),
            );
            await git(cwd, ["add", "docs"]);
            await git(cwd, ["commit", "-m", "Plan identity evidence"]);
            await git(cwd, ["worktree", "add", "-b", "runwield/worktree/a", attemptA]);
            await git(cwd, ["worktree", "add", "-b", "runwield/worktree/b", attemptB]);
            const beforeGit = await git(cwd, ["worktree", "list", "--porcelain"]);
            const beforePlan = await fsReadFile(legacyPath, "utf8");
            const base: Omit<WorktreeRegistryEntry, "id" | "planName" | "branch" | "path"> = {
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: await git(cwd, ["rev-parse", "HEAD"]),
                status: "active",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            };
            // planName drifted away from the Plan that owns the planId.
            await addEntry(cwd, {
                ...base,
                id: "wt-a",
                planName: "old-name",
                planId: "plan-a",
                branch: "runwield/worktree/a",
                path: attemptA,
            });
            // Legacy entry with no planId, but the Plan points back at this exact
            // attempt. addEntry refuses to create one, so write it as v1 data would be.
            const registryPath = getWorktreeRegistryPath(cwd);
            const registry = JSON.parse(await fsReadFile(registryPath, "utf8")) as RegistryFixtureFile;
            registry.entries.push({
                ...base,
                id: "wt-b",
                planName: "stale-legacy-name",
                branch: "runwield/worktree/b",
                path: attemptB,
            });
            await fsWriteFile(registryPath, `${JSON.stringify(registry, null, 2)}\n`);

            assertEquals(
                (await checkoutPlanDocuments.open(cwd).list()).map((plan) => plan.name),
                ["legacy-plan"],
            );

            const report = await planDoctor.repair(cwd);
            assertEquals(report.repaired >= 2, true, `expected both drifts repaired, got ${report.repaired}`);
            assertEquals((await findById(cwd, "wt-a"))?.planName, "renamed-plan");
            // Bound by the Plan's worktreeId back-pointer, which name-based migration
            // cannot use because the entry's cached name no longer matches any Plan.
            assertEquals((await findById(cwd, "wt-b"))?.planId, "plan-b");
            assertEquals((await findById(cwd, "wt-b"))?.planName, "legacy-plan");
            // Repair is metadata-only: no attempt may be removed.
            assertEquals((await listEntries(cwd)).length, 2);
            assertEquals(await fsReadFile(legacyPath, "utf8"), beforePlan);
            assertEquals(await git(cwd, ["worktree", "list", "--porcelain"]), beforeGit);
        } finally {
            await git(cwd, ["worktree", "remove", "--force", attemptA]).catch(() => {});
            await git(cwd, ["worktree", "remove", "--force", attemptB]).catch(() => {});
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor does not report an archived Plan's attempt as a dangling planId", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-archived-"));
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            await fsMkdir(join(cwd, "docs", "plans", "archived"), { recursive: true });
            await fsWriteFile(
                join(cwd, "docs", "plans", "archived", "done.md"),
                injectFrontMatter("# Done\n", {
                    planId: "plan-archived",
                    classification: "PLANNED_CHANGE",
                    status: "verified",
                    summary: "s",
                    affectedPaths: [],
                }),
            );
            await addEntry(cwd, {
                id: "wt-archived",
                planName: "done",
                planId: "plan-archived",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: "abc",
                branch: "runwield/worktree/done",
                path: join(cwd, "wt-archived"),
                status: "abandoned",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            const report = await planDoctor.check(cwd);
            assertEquals(
                report.issues.some((issue) => issue.kind === "registry_plan_id_not_found"),
                false,
                "an archived Plan still owns its planId",
            );
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor diagnoses a registry conflict instead of going blind on it", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-conflict-"));
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            await seedPlan(cwd, "demo", "# Demo\n", {
                planId: "plan-1",
                classification: "PLANNED_CHANGE",
                status: "in_progress",
                summary: "s",
                affectedPaths: [],
                worktreeId: "wt-a",
            });
            const base = {
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: "abc",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            };
            // Two live attempts for one Plan: legacy v1 shape, which the invariant-enforcing
            // readers refuse to load at all.
            const registryPath = getWorktreeRegistryPath(cwd);
            await fsMkdir(dirname(registryPath), { recursive: true });
            await fsWriteFile(
                registryPath,
                JSON.stringify({
                    version: 1,
                    entries: [
                        {
                            ...base,
                            id: "wt-a",
                            planName: "demo",
                            branch: "rw/a",
                            path: join(cwd, "wt-a"),
                            status: "completed",
                        },
                        {
                            ...base,
                            id: "wt-b",
                            planName: "demo",
                            branch: "rw/b",
                            path: join(cwd, "wt-b"),
                            status: "active",
                        },
                    ],
                }),
            );

            // Read-only mode names the conflict. Repair mode can bind the attempt named
            // by the Plan and leave every other worktree untouched.
            for (const repair of [false, true]) {
                const report = await (repair ? planDoctor.repair(cwd) : planDoctor.check(cwd));
                const kinds = report.issues.map((issue) => issue.kind);
                assertEquals(
                    kinds.includes("registry_integrity_error"),
                    false,
                    `repair=${repair}: "could not be loaded" is not a diagnosis`,
                );
                assertEquals(kinds.includes("duplicate_live_attempt"), true, `repair=${repair}: names the conflict`);
                const conflict = report.issues.find((issue) => issue.kind === "duplicate_live_attempt");
                assertEquals(conflict?.message.includes("wt-a"), true);
                assertEquals(conflict?.message.includes("wt-b"), true);
                assertEquals((conflict?.commands || []).length > 0, true, "the user needs commands, not a verdict");
            }
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor closes a journal whose durable effects the repository proves", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-journal-"));
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            await seedPlan(cwd, "demo", "# Demo\n", {
                planId: "plan-1",
                classification: "PLANNED_CHANGE",
                status: "implemented",
                summary: "s",
                affectedPaths: [],
            });
            await addEntry(cwd, {
                id: "wt-1",
                planName: "demo",
                planId: "plan-1",
                baseBranch: "main",
                baseRef: "HEAD",
                baseCommit: "abc",
                branch: "runwield/worktree/demo",
                path: join(cwd, "wt-1"),
                status: "validation_failed",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            // A merge-failure settlement interrupted after its registry write: the effect is
            // atomic, so there is no half-applied row to be afraid of.
            const failure = await runValidationOutcomeTransition({
                projectRoot: cwd,
                planName: "demo",
                worktreeId: "wt-1",
                outcome: "merge_failed",
                settle: async ({ markEffect }) => {
                    await markEffect("worktree_registry_updated", { worktreeId: "wt-1", status: "validation_failed" });
                    throw new Error("interrupted before settling");
                },
            });
            assertEquals(failure.status, "needs_recovery");

            const reported = await planDoctor.check(cwd);
            const unresolved = reported.issues.find((issue) => issue.kind === "unresolved_transition");
            assertEquals(Boolean(unresolved), true);
            assertEquals(unresolved?.repairable, true);
            assertEquals(unresolved?.message.includes("demo"), true, "the message names the Plan, not just an id");

            const repaired = await planDoctor.repair(cwd);
            assertEquals(repaired.repaired >= 1, true);
            assertEquals(
                repaired.issues.some((issue) => issue.kind === "unresolved_transition"),
                false,
                "RunWield must be able to close its own bookkeeping",
            );
            assertEquals((await transitionRecovery.list(cwd)).length, 0);
            assertEquals((await findById(cwd, "wt-1"))?.status, "validation_failed", "the attempt is left untouched");
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor keeps a journal whose worktree may still hold work", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-keep-"));
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            await seedPlan(cwd, "demo", "# Demo\n", {
                planId: "plan-1",
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
                summary: "s",
                affectedPaths: [],
            });
            const orphanPath = join(cwd, "orphan-worktree");
            await fsMkdir(orphanPath, { recursive: true });
            const failure = await runExecutionPreparationTransition({
                projectRoot: cwd,
                planName: "demo",
                worktreeId: "wt-1",
                prepare: async ({ markEffect }) => {
                    await markEffect("git_worktree_created", {
                        worktreeId: "wt-1",
                        path: orphanPath,
                        branch: "rw/demo",
                    });
                    throw new Error("registry settlement interrupted");
                },
            });
            assertEquals(failure.status, "needs_recovery");

            const report = await planDoctor.repair(cwd);
            const unresolved = report.issues.find((issue) => issue.kind === "unresolved_transition");
            assertEquals(Boolean(unresolved), true, "an unclaimed worktree is never closed automatically");
            assertEquals(unresolved?.repairable, false);
            assertEquals(unresolved?.message.includes(orphanPath), true, "the message names the directory to inspect");
            assertEquals(
                (unresolved?.commands || []).some((command) => command.includes(orphanPath)),
                true,
                "and the command that shows whether anything is in it",
            );
            assertEquals(await fsStat(orphanPath).then((stat) => stat.isDirectory()), true, "nothing is deleted");
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plans doctor preserves a held native lock while repairing another abandoned lock", async () => {
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-doctor-held-lock-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            const layout = await enterProjectRuntime(cwd);
            await fsMkdir(layout.selected.planLocksDir, { recursive: true });
            const livePath = join(layout.selected.planLocksDir, "aaa-live.lock");
            const stalePath = join(layout.selected.planLocksDir, "zzz-stale.lock");
            const text = JSON.stringify({ token: "held-owner", pid: process.pid, hostname: getLockHostname() });
            const owner = openNativeFileLock(livePath, "exclusive");
            try {
                owner.lockSync(true);
                owner.replaceTextSync(text);
                await fsWriteFile(stalePath, JSON.stringify({ pid: 2_147_483_647, hostname: getLockHostname() }));
                const report = await planDoctor.check(cwd);
                const staleIssues = report.issues.filter((issue) => issue.kind === "stale_plan_lock");
                assertEquals(staleIssues.length, 1);
                assertEquals(staleIssues[0].message.includes("zzz-stale.lock"), true);
                assertEquals(await fsStat(stalePath).then(() => true), true);
                const repaired = await planDoctor.repair(cwd);
                assertEquals(repaired.repaired >= 1, true);
                await assertRejects(() => fsStat(stalePath), Error, "ENOENT");
                assertEquals(owner.readSnapshotSync().text, text);
                const contender = openNativeFileLock(livePath, false);
                try {
                    assertEquals(contender.tryLockSync(true), false);
                } finally {
                    contender.close();
                }
            } finally {
                owner.close();
            }
            assertEquals(await fsReadFile(livePath, "utf8"), text);
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("doctor uses committed validation stamps without controller records and ignores superseded evidence", async () => {
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-doctor-stamps-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            const publishedCommit = await git(cwd, ["rev-parse", "main"]);
            const unpublishedCommit = await git(cwd, ["rev-parse", "side"]);
            for (const [name, commit] of [
                ["published", publishedCommit],
                ["unpublished", unpublishedCommit],
            ]) {
                await seedPlan(cwd, name, `# ${name}\n`, {
                    planId: name,
                    classification: "PLANNED_CHANGE",
                    status: "validated",
                    targetBranch: "main",
                    validatedCommit: commit,
                });
            }
            await seedPlan(cwd, "reopened", "# Reopened\n", {
                planId: "reopened",
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
                deliveryEvidence: {
                    version: 1,
                    mode: "worktree_merge",
                    executionCommit: unpublishedCommit,
                    targetBranch: "main",
                    targetHeadBeforeMerge: publishedCommit,
                },
            });
            const report = await planDoctor.check(cwd);
            assertEquals(
                report.issues
                    .filter((issue) => issue.kind === "publication_inspection_error")
                    .map((issue) => issue.planName)
                    .sort(),
                ["published", "unpublished"],
            );
            assertEquals(
                await fsReadFile(join(cwd, "docs/plans/published.md"), "utf8").then((text) =>
                    text.includes(publishedCommit),
                ),
                true,
            );
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("doctor distinguishes committed archived history from a still-active publication", async () => {
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-doctor-archive-proof-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            const commit = await git(cwd, ["rev-parse", "side"]);
            await seedPlan(cwd, "archived/done", "# Archived\n", {
                planId: "archived-history",
                classification: "PLANNED_CHANGE",
                status: "validated",
                archivedAt: "2026-09-19T00:00:00.000Z",
                archivedFromStatus: "validated",
                targetBranch: "removed-feature",
                validatedCommit: commit,
            });
            const uncommittedReport = await planDoctor.check(cwd);
            assertEquals(
                uncommittedReport.issues.some(
                    (issue) => issue.kind === "publication_inspection_error" && issue.planName === "archived/done",
                ),
                true,
                "An uncommitted archive claiming Git delivery still needs publication evidence",
            );
            await git(cwd, ["add", "docs/plans/archived/done.md"]);
            const stagedReport = await planDoctor.check(cwd);
            assertEquals(
                stagedReport.issues.some(
                    (issue) => issue.kind === "publication_inspection_error" && issue.planName === "archived/done",
                ),
                true,
                "Staging the archive still leaves publication evidence unconfirmed",
            );
            await git(cwd, ["commit", "-m", "Archive completed feature"]);
            const report = await planDoctor.check(cwd);
            assertEquals(
                report.issues.some((issue) => issue.kind === "publication_inspection_error"),
                false,
            );
            assertEquals(report.issues, [], "Committed archived history has nothing for Doctor to repair");
            await addEntry(cwd, {
                id: "still-publishing",
                planId: "archived-history",
                planName: "done",
                branch: "side",
                path: join(cwd, "missing-execution-tree"),
                baseBranch: "main",
                baseRef: "main",
                baseCommit: await git(cwd, ["rev-parse", "main"]),
                status: "active",
                createdAt: "2026-09-19T00:00:00.000Z",
                updatedAt: "2026-09-19T00:00:00.000Z",
            });
            const activeReport = await planDoctor.check(cwd);
            assertEquals(
                activeReport.issues.some((issue) => issue.kind === "publication_inspection_error"),
                true,
            );
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("doctor leaves publication unconfirmed while the publication owner proves real Git ancestry", async () => {
    // The only test here that runs real Git, and the reason it has to: every other
    // ancestry assertion lives in a directory with no repository, where the check
    // fails for lack of Git rather than for lack of ancestry. Those tests would pass
    // just as happily with the arguments reversed. This one pins what
    // `merge-base --is-ancestor` actually means for us, so the faked tests above are
    // safe to trust about everything else.
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-plans-doctor-git-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            const publishedCommit = await git(cwd, ["rev-parse", "main"]);
            const unpublishedCommit = await git(cwd, ["rev-parse", "side"]);

            const evidenceFor = (commit: string): WorktreeDeliveryEvidence => ({
                version: 1,
                mode: "worktree_merge",
                executionCommit: commit,
                targetBranch: "main",
                targetHeadBeforeMerge: publishedCommit,
            });

            await seedPlan(cwd, "published", "# Published\n", {
                planId: "plan-published",
                classification: "PLANNED_CHANGE",
                status: "verified",
                summary: "s",
                affectedPaths: [],
                deliveryEvidence: evidenceFor(publishedCommit),
            });
            const publishedReport = await planDoctor.check(cwd);
            assertEquals(
                publishedReport.issues.some((issue) => issue.kind === "publication_inspection_error"),
                true,
                "a passive check cannot establish fresh publication",
            );

            await seedPlan(cwd, "unpublished", "# Unpublished\n", {
                planId: "plan-unpublished",
                classification: "PLANNED_CHANGE",
                status: "verified",
                summary: "s",
                affectedPaths: [],
                deliveryEvidence: evidenceFor(unpublishedCommit),
            });
            const unpublishedReport = await planDoctor.check(cwd);
            const uncertain = unpublishedReport.issues.filter((issue) => issue.kind === "publication_inspection_error");
            assertEquals(uncertain.map((issue) => issue.planName).sort(), ["published", "unpublished"]);
            assertEquals(
                (
                    await planPublicationRecovery.inspectRecorded(cwd, {
                        ...(await checkoutPlanDocuments.open(cwd).load("published"))!.attrs,
                        deliveryEvidence: evidenceFor(publishedCommit),
                    })
                ).published,
                true,
            );
            assertEquals(
                (
                    await planPublicationRecovery.inspectRecorded(cwd, {
                        ...(await checkoutPlanDocuments.open(cwd).load("unpublished"))!.attrs,
                        deliveryEvidence: evidenceFor(unpublishedCommit),
                    })
                ).published,
                false,
            );
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("doctor inspects cached target children without fetching and reports publication limits", async () => {
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-plans-doctor-remote-child-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-remote-child-origin-"));
        try {
            await git(remoteRoot, ["init", "--bare"]);
            await git(cwd, ["remote", "add", "origin", remoteRoot]);
            await git(cwd, ["push", "-u", "origin", "main"]);
            await seedPlan(cwd, "project", "# Project\n", {
                planId: "plan-project",
                classification: "PROJECT",
                status: "in_progress",
                summary: "Remote child fixture.",
                affectedPaths: [],
                targetBranch: "main",
            });
            await git(cwd, ["add", "docs/plans/project.md"]);
            await git(cwd, ["commit", "-m", "Add project Plan"]);
            await git(cwd, ["push", "origin", "main"]);
            const localTarget = await git(cwd, ["rev-parse", "main"]);
            const unpublishedCommit = await git(cwd, ["rev-parse", "side"]);

            await git(cwd, ["checkout", "-b", "remote-child"]);
            await seedPlan(cwd, "remote-child", "# Remote child\n", {
                planId: "plan-remote-child",
                parentPlan: "project",
                classification: "PLANNED_CHANGE",
                status: "verified",
                summary: "Only the authoritative remote contains this child.",
                affectedPaths: [],
                deliveryEvidence: {
                    version: 1,
                    mode: "worktree_merge",
                    executionCommit: unpublishedCommit,
                    targetBranch: "main",
                    targetHeadBeforeMerge: localTarget,
                },
            });
            const childPath = join(cwd, "docs/plans/remote-child.md");
            await fsWriteFile(
                childPath,
                injectFrontMatter(await fsReadFile(childPath, "utf8"), {
                    deliveryEvidence: {
                        version: 1,
                        mode: "worktree_merge",
                        executionCommit: unpublishedCommit,
                        targetBranch: "main",
                        targetHeadBeforeMerge: localTarget,
                    },
                }),
            );
            await git(cwd, ["add", "docs/plans/remote-child.md"]);
            await git(cwd, ["commit", "-m", "Add remote child"]);
            await git(cwd, ["push", "origin", "HEAD:main"]);
            await git(cwd, ["checkout", "main"]);
            assertEquals(
                await fsStat(join(cwd, "docs/plans/remote-child.md"))
                    .then(() => true)
                    .catch(() => false),
                false,
            );
            await seedPlan(cwd, "remote-child", "# Stale local child\n", {
                planId: "plan-remote-child",
                parentPlan: "project",
                classification: "PLANNED_CHANGE",
                status: "ready_for_work",
                summary: "The local child is behind its authoritative target copy.",
                affectedPaths: [],
            });

            const fetchHeadPath = join(cwd, ".git", "FETCH_HEAD");
            const gitSnapshot = async () => ({
                refs: await git(cwd, ["show-ref"]),
                index: await git(cwd, ["write-tree"]),
                objects: await git(cwd, ["cat-file", "--batch-check", "--batch-all-objects"]),
                fetchHead: await fsReadFile(fetchHeadPath, "utf8").catch(() => null),
            });
            const beforeInspection = await gitSnapshot();
            const remoteChildren = await inspectTargetBranchPlansByParent(cwd, "main", "project");
            assertEquals(
                remoteChildren.map((plan) => plan.name),
                ["remote-child"],
            );
            assertEquals(remoteChildren[0].attrs.deliveryEvidence, {
                version: 1,
                mode: "worktree_merge",
                executionCommit: unpublishedCommit,
                targetBranch: "main",
                targetHeadBeforeMerge: localTarget,
            });
            const discovered = await planDoctor.check(cwd);
            assertEquals(
                await gitSnapshot(),
                beforeInspection,
                "remote inspection must not mutate primary Git storage",
            );
            assertEquals(
                discovered.issues.some(
                    (issue) => issue.kind === "publication_inspection_error" && issue.planName === "remote-child",
                ),
                true,
                "Doctor reports limits for the locally available child snapshot",
            );

            await seedPlan(cwd, "local-publication-claim", "# Local claim\n", {
                planId: "plan-local-claim",
                classification: "PLANNED_CHANGE",
                status: "verified",
                summary: "Remote inspection must remain authoritative.",
                affectedPaths: [],
                deliveryEvidence: {
                    version: 1,
                    mode: "worktree_merge",
                    executionCommit: localTarget,
                    targetBranch: "main",
                    targetHeadBeforeMerge: localTarget,
                },
            });
            await git(cwd, ["remote", "set-url", "origin", join(remoteRoot, "missing")]);
            const failed = await planDoctor.check(cwd);
            assertEquals(
                failed.issues.some((issue) => issue.kind === "target_branch_inspection_error"),
                false,
                "check uses available local target evidence, not remote access",
            );
            assertEquals(
                failed.issues.some(
                    (issue) =>
                        issue.kind === "publication_inspection_error" && issue.planName === "local-publication-claim",
                ),
                true,
                "local ancestry must not hide a remote inspection failure",
            );
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
            await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        }
    });
});

test("doctor does not prove remote publication while the publication owner can", async () => {
    const cwd = await ancestryRepo.checkout({ prefix: "runwield-plans-doctor-remote-git-" });
    return await withRetainedPlanReadFixture(cwd, async () => {
        const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-remote-"));
        try {
            await git(remoteRoot, ["init", "--bare"]);
            await git(cwd, ["remote", "add", "origin", remoteRoot]);
            await git(cwd, ["push", "-u", "origin", "main"]);
            const localTargetCommit = await git(cwd, ["rev-parse", "main"]);

            await git(cwd, ["checkout", "-b", "published-source"]);
            await fsWriteFile(join(cwd, "published-remotely.txt"), "published\n");
            await git(cwd, ["add", "published-remotely.txt"]);
            await git(cwd, ["commit", "-m", "Published only to the remote target"]);
            const publishedCommit = await git(cwd, ["rev-parse", "HEAD"]);
            await git(cwd, ["push", "origin", `${publishedCommit}:refs/heads/main`]);
            await git(cwd, ["checkout", "main"]);
            assertEquals(await git(cwd, ["rev-parse", "main"]), localTargetCommit);

            await seedPlan(cwd, "remote-published", "# Remote Published\n", {
                planId: "plan-remote-published",
                classification: "PLANNED_CHANGE",
                status: "verified",
                summary: "s",
                affectedPaths: [],
                deliveryEvidence: {
                    version: 1,
                    mode: "worktree_merge",
                    executionCommit: publishedCommit,
                    targetBranch: "main",
                    targetHeadBeforeMerge: localTargetCommit,
                },
            });

            const report = await planDoctor.check(cwd);
            assertEquals(
                report.issues.some(
                    (issue) => issue.kind === "publication_inspection_error" && issue.planName === "remote-published",
                ),
                true,
            );
            assertEquals(
                (
                    await planPublicationRecovery.inspectRecorded(cwd, {
                        ...(await checkoutPlanDocuments.open(cwd).load("remote-published"))!.attrs,
                        validatedCommit: publishedCommit,
                        targetBranch: "main",
                    })
                ).published,
                true,
            );
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
            await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        }
    });
});

test("Doctor check reports missing local target and publication evidence without Git transport or source writes", async () => {
    await withProcessGlobalTestLock(async () => {
        const cwd = await ancestryRepo.checkout({ prefix: "runwield-doctor-passive-transport-" });
        return await withRetainedPlanReadFixture(cwd, async () => {
            const traceRoot = await fsMkdtemp(join(tmpdir(), "runwield-doctor-git-trace-"));
            const tracePath = join(traceRoot, "git.trace");
            const previousTrace = process.env.GIT_TRACE;
            try {
                await git(cwd, ["remote", "add", "origin", join(traceRoot, "unavailable-origin")]);
                await seedPlan(cwd, "project", "# Project\n", {
                    planId: "trace-project",
                    classification: "PROJECT",
                    status: "approved",
                    targetBranch: "topic/not-cached",
                });
                await seedPlan(cwd, "claim", "# Published claim\n", {
                    planId: "trace-claim",
                    classification: "PLANNED_CHANGE",
                    status: "verified",
                    targetBranch: "main",
                    validatedCommit: await git(cwd, ["rev-parse", "main"]),
                });
                const layout = await enterProjectRuntime(cwd);
                const paths = [
                    join(cwd, "docs/plans/project.md"),
                    join(cwd, "docs/plans/claim.md"),
                    join(cwd, ".gitignore"),
                    join(cwd, ".git/index"),
                    layout.primary.layoutMarkerPath,
                    layout.primary.worktreeRegistryPath,
                    join(layout.primary.controllerPlansDir, "trace-claim.json"),
                ];
                const snapshot = () =>
                    Promise.all(
                        paths.map((path) =>
                            fsReadFile(path)
                                .then((bytes) => bytes.toString("base64"))
                                .catch(() => null),
                        ),
                    );
                const before = await snapshot();
                process.env.GIT_TRACE = tracePath;
                for (let read = 0; read < 2; read += 1) {
                    const checked = await planDoctor.check(cwd);
                    assertEquals(
                        checked.issues.some((issue) => issue.kind === "target_branch_inspection_error"),
                        true,
                    );
                    assertEquals(
                        checked.issues.some(
                            (issue) => issue.kind === "publication_inspection_error" && issue.planName === "claim",
                        ),
                        true,
                    );
                }
                const trace = await fsReadFile(tracePath, "utf8");
                assertEquals(
                    /\b(?:for-each-ref|rev-parse|show-ref|merge-base)\b/.test(trace),
                    true,
                    `real Git inspection was traced:\n${trace}`,
                );
                assertEquals(
                    /\b(?:fetch|clone|update-ref|checkout|switch)\b|worktree (?:add|remove)/.test(trace),
                    false,
                    trace,
                );
                assertEquals(await snapshot(), before);
            } finally {
                if (previousTrace === undefined) delete process.env.GIT_TRACE;
                else process.env.GIT_TRACE = previousTrace;
                await fsRm(cwd, { recursive: true, force: true });
                await fsRm(traceRoot, { recursive: true, force: true });
            }
        });
    });
});

for (const conflict of ["candidate", "target", "live-attempt"]) {
    test(`Doctor does not accept a historical receipt for a different ${conflict}`, async () => {
        const cwd = await ancestryRepo.checkout();
        return await withRetainedPlanReadFixture(cwd, async () => {
            try {
                const { seedPlanController } =
                    await import("../../../../test-support/integration/plans/testing/plan-state-fixture.ts");
                const receipt = {
                    validatedCommit: "a".repeat(40),
                    publishedCommit: "b".repeat(40),
                    targetBranch: "main",
                };
                await seedPlan(cwd, "claim", "# Claim\n", {
                    planId: "claim-id",
                    classification: "PLANNED_CHANGE",
                    status: "verified",
                    targetBranch: conflict === "target" ? "release" : "main",
                    validatedCommit: conflict === "candidate" ? "c".repeat(40) : receipt.validatedCommit,
                });
                if (conflict === "live-attempt") {
                    await git(cwd, ["add", "docs/plans/claim.md"]);
                    await git(cwd, ["commit", "-m", "Plan"]);
                    const path = join(cwd, "execution");
                    await git(cwd, ["worktree", "add", "-b", "execution", path]);
                    await addEntry(cwd, {
                        id: "new-attempt",
                        planId: "claim-id",
                        planName: "claim",
                        path,
                        branch: "execution",
                        baseBranch: "main",
                        baseRef: "main",
                        baseCommit: await git(cwd, ["rev-parse", "HEAD"]),
                        status: "active",
                        createdAt: "now",
                        updatedAt: "now",
                    });
                }
                await seedPlanController(
                    cwd,
                    { planName: "claim", planId: "claim-id" },
                    { publicationReceipt: receipt },
                );
                const checked = await planDoctor.check(cwd);
                assertEquals(
                    checked.issues.some(
                        (issue) => issue.kind === "publication_inspection_error" && issue.planName === "claim",
                    ),
                    true,
                );
            } finally {
                await fsRm(cwd, { recursive: true, force: true });
            }
        });
    });
}

for (const epicChild of [false, true]) {
    test(`Doctor retains settled ${epicChild ? "Epic child" : "ordinary Plan"} receipts after target deletion`, async () => {
        const cwd = await ancestryRepo.checkout();
        return await withRetainedPlanReadFixture(cwd, async () => {
            try {
                const targetBranch = "epic/delivered";
                const commit = await git(cwd, ["rev-parse", "HEAD"]);
                if (epicChild) {
                    await seedPlan(cwd, "settled-epic", "# Epic\n", {
                        planId: "settled-epic-id",
                        classification: "PROJECT",
                        status: "in_progress",
                        targetBranch,
                    });
                }
                await seedPlan(cwd, "settled", "# Settled\n", {
                    planId: "settled-id",
                    classification: "PLANNED_CHANGE",
                    status: "verified",
                    targetBranch,
                    ...(epicChild ? { parentPlan: "settled-epic" } : {}),
                });
                await git(cwd, ["add", "docs/plans"]);
                await git(cwd, ["commit", "-m", "Delivered Plans"]);
                await git(cwd, ["branch", targetBranch]);
                await seedPlanController(
                    cwd,
                    { planName: "settled", planId: "settled-id" },
                    {
                        publicationReceipt: {
                            validatedCommit: commit,
                            publishedCommit: await git(cwd, ["rev-parse", "HEAD"]),
                            targetBranch,
                        },
                    },
                );
                const assertSettled = async (repair: boolean) => {
                    const report = await (repair ? planDoctor.repair(cwd) : planDoctor.check(cwd));
                    assertEquals(
                        report.issues.filter(
                            (issue) =>
                                issue.planName === "settled" &&
                                ["publication_inspection_error", "uncertain_publication"].includes(issue.kind),
                        ),
                        [],
                    );
                };
                await assertSettled(false);
                await git(cwd, ["branch", "-D", targetBranch]);
                await assertSettled(false);
                await assertSettled(true);
            } finally {
                await fsRm(cwd, { recursive: true, force: true });
            }
        });
    });
}

for (const source of ["snapshot", "active-copy", "live-attempt"]) {
    test(`Doctor distinguishes archived target snapshots from ${source}`, async () => {
        const cwd = await ancestryRepo.checkout();
        return await withRetainedPlanReadFixture(cwd, async () => {
            try {
                await seedPlan(cwd, "retired-epic", "# Epic\n", {
                    planId: "retired-epic-id",
                    classification: "PROJECT",
                    status: "user_verified",
                    targetBranch: "epic/retired",
                });
                await seedPlan(cwd, "retired-epic/child", "# Child\n", {
                    planId: "retired-child-id",
                    classification: "PLANNED_CHANGE",
                    parentPlan: "retired-epic",
                    status: "verified",
                    targetBranch: "epic/retired",
                });
                await git(cwd, ["add", "docs/plans"]);
                await git(cwd, ["commit", "-m", "Complete Epic child"]);
                await git(cwd, ["branch", "epic/retired"]);
                await fsMkdir(join(cwd, "docs/plans/archived/retired-epic"), { recursive: true });
                await git(cwd, ["mv", "docs/plans/retired-epic/child.md", "docs/plans/archived/retired-epic/child.md"]);
                await git(cwd, ["commit", "-m", "Archive delivered child"]);
                if (source === "active-copy") {
                    await fsMkdir(join(cwd, "docs/plans/retired-epic"), { recursive: true });
                    await fsWriteFile(
                        join(cwd, "docs/plans/retired-epic/child.md"),
                        await git(cwd, ["show", "epic/retired:docs/plans/retired-epic/child.md"]),
                    );
                }
                if (source === "live-attempt") {
                    const path = join(cwd, "execution");
                    await git(cwd, ["worktree", "add", "-b", "execution", path, "epic/retired"]);
                    await addEntry(cwd, {
                        id: "retired-child-attempt",
                        planId: "retired-child-id",
                        planName: "retired-epic/child",
                        path,
                        branch: "execution",
                        baseBranch: "epic/retired",
                        baseRef: "epic/retired",
                        baseCommit: await git(cwd, ["rev-parse", "epic/retired"]),
                        status: "active",
                        createdAt: "now",
                        updatedAt: "now",
                    });
                }
                const report = await planDoctor.check(cwd);
                assertEquals(
                    report.issues.some(
                        (issue) => issue.kind === "duplicate_plan_id" && issue.planName === "retired-epic/child",
                    ),
                    source !== "snapshot",
                );
                if (source === "snapshot") {
                    assertEquals(
                        report.issues.filter((issue) => issue.planName === "retired-epic/child"),
                        [],
                    );
                }
            } finally {
                await fsRm(cwd, { recursive: true, force: true });
            }
        });
    });
}

for (const scenario of ["unstarted", "approved", "child", "attempt", "invalid-target", "unreadable"]) {
    test(`Doctor checks a missing Epic target only when required: ${scenario}`, async () => {
        const cwd = await ancestryRepo.checkout({ prefix: "runwield-doctor-draft-target-" });
        return await withRetainedPlanReadFixture(cwd, async () => {
            try {
                await savePlan(cwd, "project", "# Project\n", {
                    planId: "draft-project",
                    classification: "PROJECT",
                    status: scenario === "approved" ? "approved" : "draft",
                    targetBranch: scenario === "invalid-target" ? "refs/heads/invalid" : "project/not-started",
                });
                if (scenario === "unreadable") {
                    const refs = join(cwd, ".git/refs/heads/project");
                    await fsMkdir(refs, { recursive: true });
                    await fsWriteFile(join(refs, "not-started"), `${"a".repeat(40)}\n`);
                }
                if (scenario === "child") {
                    await savePlan(cwd, "project/child", "# Child\n", {
                        planId: "draft-child",
                        classification: "PLANNED_CHANGE",
                        status: "draft",
                        parentPlan: "project",
                    });
                }
                if (scenario === "attempt") {
                    await git(cwd, ["add", "docs/plans/project.md"]);
                    await git(cwd, ["commit", "-m", "Save Epic before its attempt"]);
                    const path = join(cwd, "execution");
                    await git(cwd, ["worktree", "add", "-b", "execution", path, "main"]);
                    await addEntry(cwd, {
                        id: "draft-attempt",
                        planId: "draft-project",
                        planName: "project",
                        path,
                        branch: "execution",
                        baseBranch: "main",
                        baseRef: "main",
                        baseCommit: await git(cwd, ["rev-parse", "main"]),
                        status: "active",
                        createdAt: "now",
                        updatedAt: "now",
                    });
                }
                for (const repair of [false, true]) {
                    const report = await (repair ? planDoctor.repair(cwd) : planDoctor.check(cwd));
                    assertEquals(
                        report.issues.some(
                            (issue) => issue.kind === "target_branch_inspection_error" && issue.planName === "project",
                        ),
                        scenario !== "unstarted",
                    );
                }
            } finally {
                await fsRm(cwd, { recursive: true, force: true });
            }
        });
    });
}

for (const identity of ["missing-target-id", "explicit-target-id", "target-only"]) {
    test(`Doctor retains assigned child identity across older target snapshots: ${identity}`, async () => {
        const cwd = await ancestryRepo.checkout({ prefix: "runwield-doctor-child-identity-" });
        return await withRetainedPlanReadFixture(cwd, async () => {
            try {
                await savePlan(cwd, "project", "# Project\n", {
                    planId: "project-id",
                    classification: "PROJECT",
                    status: "draft",
                    targetBranch: "epic/project",
                });
                const childPath = join(cwd, "docs/plans/project/child.md");
                await fsMkdir(dirname(childPath), { recursive: true });
                await fsWriteFile(
                    childPath,
                    `---\n${identity === "explicit-target-id" ? "planId: target-id\n" : ""}classification: PLANNED_CHANGE\nparentPlan: project\nstatus: draft\n---\n# Child\n`,
                );
                await git(cwd, ["add", "docs/plans"]);
                await git(cwd, ["commit", "-m", "Save target child identity"]);
                await git(cwd, ["branch", "epic/project"]);
                if (identity === "target-only") {
                    await fsRm(childPath);
                } else {
                    await fsWriteFile(
                        childPath,
                        "---\nplanId: local-id\nclassification: PLANNED_CHANGE\nparentPlan: project\nstatus: draft\n---\n# Current child\n",
                    );
                }
                if (identity === "explicit-target-id") {
                    await addEntry(cwd, {
                        id: "historical-target-attempt",
                        planId: "target-id",
                        planName: "project/child",
                        path: cwd,
                        branch: "main",
                        baseBranch: "main",
                        baseRef: "main",
                        baseCommit: await git(cwd, ["rev-parse", "main"]),
                        status: "abandoned",
                        createdAt: "now",
                        updatedAt: "now",
                    });
                }
                const before = await fsReadFile(childPath, "utf8").catch(() => null);
                for (const repair of [false, true]) {
                    const report = await (repair ? planDoctor.repair(cwd) : planDoctor.check(cwd));
                    assertEquals(
                        report.issues.some(
                            (issue) => issue.kind === "missing_plan_id" && issue.planName === "project/child",
                        ),
                        identity === "target-only",
                    );
                    assertEquals(
                        report.issues.some((issue) => issue.kind === "registry_plan_id_not_found"),
                        false,
                    );
                }
                assertEquals(await fsReadFile(childPath, "utf8").catch(() => null), before);
            } finally {
                await fsRm(cwd, { recursive: true, force: true });
            }
        });
    });
}

test("plans doctor preserves unrelated files while adopting populated fallback worktrees", async () => {
    await withDoctorCommandFixture(async ({ projectRoot }) => {
        const fallbackRoot = join(getRunWieldRuntimeDir(await fsRealpath(projectRoot)), "worktrees");
        await fsMkdir(fallbackRoot, { recursive: true });
        await fsWriteFile(join(fallbackRoot, "preserve.txt"), "user work\n");

        const output = await captureConsoleOutput(async () => {
            await runPlansDoctorCommand(["--repair"]);
        });

        const adopted = await enterProjectRuntime(projectRoot);
        assertEquals(output.includes("runtime_migration_blocked"), false, output);
        assertEquals(output.includes("Move the project or runtime authority"), false);
        assertEquals(
            await fsReadFile(join(adopted.primary.fallbackWorktreesRoot, "preserve.txt"), "utf8"),
            "user work\n",
        );
    });
});

test("plans doctor clears a recently abandoned Plan lock", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-plans-doctor-lock-"));
    return await withRetainedPlanReadFixture(cwd, async () => {
        try {
            await enterProjectRuntime(cwd);
            const resolvedCwd = fsRealpathSync(cwd);
            const lockDir = resolveProjectRuntimeLayout(cwd).selected.planLocksDir;
            const lockPath = join(lockDir, "demo.lock");
            const legacyLockPath = join(getRunWieldRuntimeDir(resolvedCwd), "plan-locks", "demo.lock");
            await fsMkdir(lockDir, { recursive: true });
            await fsWriteFile(
                lockPath,
                JSON.stringify({ pid: 2_147_483_647, hostname: getLockHostname(), updatedAtMs: 0 }),
            );
            const reported = await planDoctor.check(cwd);
            const stale = reported.issues.find((issue) => issue.kind === "stale_plan_lock");
            assertEquals(Boolean(stale), true);
            assertEquals(stale?.repairable, true);
            assertEquals(await fsStat(lockPath).then(() => true), true, "report-only leaves it in place");

            const repaired = await planDoctor.repair(cwd);
            assertEquals(repaired.repaired >= 1, true);
            assertEquals(
                await fsStat(lockPath)
                    .then(() => true)
                    .catch(() => false),
                false,
            );
            assertEquals(
                await fsStat(legacyLockPath)
                    .then(() => true)
                    .catch(() => false),
                false,
            );
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

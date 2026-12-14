import { inspectTargetCommit } from "@runwield/project-runtime/publication-git";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { withRetainedPlanFixture } from "../plans/testing/retained-plan-fixture.ts";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
    chmod as fsChmod,
    lstat as fsLstat,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    readlink as fsReadlink,
    rename as fsRename,
    rm as fsRm,
    stat as fsStat,
    symlink as fsSymlink,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import process from "node:process";
import { mergeFrontMatterText } from "@runwield/plans/format";
import { normalizePublicationFailure } from "@runwield/workflow/validation-merge-repair";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import {
    IsolatedPublicationError,
    type IsolatedPublicationProgress,
    publishExecutionWorktreeIsolated,
} from "@runwield/workflow/isolated-publication";
import { createTestWorktreeAttempt, git, makeRepo } from "../project-runtime/testing/worktree-test-helpers.ts";
import { removeWorktreeGitArtifacts } from "@runwield/project-runtime/test-fixtures";
import { RUNWIELD_GITIGNORE_BLOCK } from "@runwield/project-runtime/owned-paths";

const retainedValueChanges = new Map([
    ["definition", ["src/a.ts", "src/b.ts"]],
    ["extension", ["reviewed: true", "reviewed: false"]],
    ["large numeric extension", ["9007199254740992", "9007199254740993"]],
    ["body", ["# Validated", "# Changed intent"]],
]);

const retainedExtensionChanges = new Map([
    ["collection tag", ["!!set {reviewed: null}", "{reviewed: null}"]],
    ["boolean mapping key", ["{true: 3}", '{"true": 3}']],
    ["large numeric mapping key", ["{9007199254740992: 3}", "{9007199254740993: 3}"]],
    ["fractional timestamp", ["2026-12-04T12:00:00.123456Z", "2026-12-04T12:00:00.123457Z"]],
    ["high precision float", ["1.00000000000000001", "1.00000000000000002"]],
    ["retained block scalar whitespace", ["|+\n  proof\n", "|+\n  proof"]],
]);

for (const change of [
    "formatting",
    ...retainedValueChanges.keys(),
    ...retainedExtensionChanges.keys(),
    "ignored Plan mode",
    "formatting with ignored Plan mode",
    "tracked Plan mode",
    "staged Plan mode with ignored working modes",
    "ignored unrelated mode",
    "staged",
    "committed",
    "renamed",
    "noncanonical seal",
    "leaf symlink",
    "parent symlink",
    "traversal",
]) {
    const ignoredMode = [
        "ignored Plan mode",
        "formatting with ignored Plan mode",
        "ignored unrelated mode",
        "staged Plan mode with ignored working modes",
    ].includes(change);
    const scriptMode = change === "ignored unrelated mode";
    const planMode = !scriptMode && (ignoredMode || change === "tracked Plan mode");
    const changedMode = planMode || scriptMode;
    const formattingOnly = change === "formatting" || change === "formatting with ignored Plan mode";
    const skip = changedMode && process.platform === "win32";
    test(`publication retry recovers only unstaged formatting: ${change}`, { skip }, async () => {
        const projectRoot = await makeRepo();
        return await withRetainedPlanFixture(projectRoot, async () => {
            const worktreeRoot = await fsMkdtemp(join(tmpdir(), "publication-plan-format-"));
            const worktree = await createTestWorktreeAttempt({ projectRoot, planName: "p", worktreeRoot });
            try {
                await enterProjectRuntime(worktree.path);
                const path = "docs/plans/p.md";
                const runtimeField = change === "noncanonical seal" ? 'worktreeId: "historical"\n' : "";
                const extension = retainedExtensionChanges.get(change);
                const replacement = extension ?? retainedValueChanges.get(change);
                const precision = formattingOnly
                    ? "precisionAudit: {timestamp: 2026-12-04T12:00:00.123456Z, value: 1.00000000000000001}\n"
                    : "";
                const sealed =
                    '---\nplanId: "p"\nclassification: "PLANNED_CHANGE"\nstatus: "validated"\naffectedPaths:\n    - "src/a.ts"\ntargetBranch: "main"\nextraProof:\n  reviewed: true\n' +
                    "externalTicket: 9007199254740992\n" +
                    runtimeField +
                    precision +
                    `extensionValue: ${extension?.[0] ?? '{"true": 3, "<<": "literal key"}'}\n` +
                    "---\n# Validated\n";
                await fsMkdir(`${worktree.path}/docs/plans`, { recursive: true });
                await fsWriteFile(`${worktree.path}/${path}`, sealed);
                const script = "build.sh";
                if (scriptMode) await fsWriteFile(join(worktree.path, script), "#!/bin/sh\n");
                await git(worktree.path, ["add", path, ".gitignore", ...(scriptMode ? [script] : [])]);
                await git(worktree.path, ["commit", "-m", "Seal formatted Plan"]);
                const sealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
                if (change === "formatting") await fsChmod(join(worktree.path, path), 0o600);
                const current = replacement
                    ? sealed.replace(replacement[0], replacement[1])
                    : changedMode && !formattingOnly && change !== "tracked Plan mode"
                      ? sealed
                      : sealed.replace("    -", "  -");
                await fsWriteFile(`${worktree.path}/${path}`, current);
                const modeFile = join(worktree.path, scriptMode ? script : path);
                if (changedMode) {
                    await git(worktree.path, ["config", "core.filemode", ignoredMode ? "false" : "true"]);
                    await fsChmod(modeFile, 0o751);
                    if (ignoredMode)
                        assertEquals(
                            await git(worktree.path, ["status", "--porcelain"]),
                            formattingOnly ? `M ${path}` : "",
                        );
                    if (change === "staged Plan mode with ignored working modes")
                        await git(worktree.path, ["update-index", "--chmod=+x", path]);
                }
                if (change === "staged" || change === "committed") await git(worktree.path, ["add", path]);
                if (change === "committed") await git(worktree.path, ["commit", "-m", "User Plan edit"]);
                let preserved = join(worktree.path, path);
                if (change === "leaf symlink" || change === "renamed") {
                    const originalPath = preserved;
                    preserved =
                        change === "renamed"
                            ? join(worktree.path, "docs/plans/renamed.md")
                            : join(worktreeRoot, "foreign.md");
                    await fsRename(originalPath, preserved);
                    if (change === "leaf symlink") await fsSymlink(preserved, originalPath, "file");
                }
                if (change === "parent symlink") {
                    const outside = join(worktreeRoot, "foreign-plans");
                    const parent = join(worktree.path, "docs/plans");
                    await fsRename(parent, outside);
                    await fsSymlink(outside, parent, "dir");
                    preserved = join(outside, "p.md");
                }
                const headBefore = await git(worktree.path, ["rev-parse", "HEAD"]);
                const indexBefore = await git(worktree.path, ["write-tree"]);
                const targetBefore = await git(projectRoot, ["rev-parse", "main"]);
                const publish = () =>
                    publishExecutionWorktreeIsolated({
                        projectRoot,
                        executionCwd: worktree.path,
                        executionBranch: worktree.branch,
                        targetBranch: "main",
                        planName: "p",
                        sealedExecutionCommit: sealedCommit,
                        allowedPlanPaths: change === "traversal" ? ["docs/plans/child/../p.md"] : [path],
                    });
                if (!formattingOnly && change !== "ignored unrelated mode" && change !== "ignored Plan mode") {
                    await assertRejects(publish, Error, "changed after the validated candidate was sealed");
                    assertEquals(await fsReadFile(preserved, "utf8"), current);
                    if (change === "leaf symlink") assertEquals(await fsReadlink(join(worktree.path, path)), preserved);
                    if (change === "parent symlink")
                        assertEquals(
                            await fsReadlink(join(worktree.path, "docs/plans")),
                            join(worktreeRoot, "foreign-plans"),
                        );
                    assertEquals(await git(worktree.path, ["rev-parse", "HEAD"]), headBefore);
                    assertEquals(await git(worktree.path, ["write-tree"]), indexBefore);
                    assertEquals(await git(projectRoot, ["rev-parse", "main"]), targetBefore);
                    assertEquals(await git(worktree.path, ["show", `${sealedCommit}:${path}`]), sealed.trimEnd());
                } else {
                    await publish();
                    assertEquals(
                        await git(projectRoot, ["show", `main:${path}`]),
                        mergeFrontMatterText(sealed, { status: "verified" }).trim(),
                    );
                    assertEquals(await fsReadFile(`${worktree.path}/${path}`, "utf8"), sealed);
                    if (change === "formatting" && process.platform !== "win32")
                        assertEquals((await fsStat(join(worktree.path, path))).mode & 0o777, 0o600);
                    assertEquals(await git(worktree.path, ["status", "--porcelain"]), "");
                }
                if (changedMode) assertEquals((await fsStat(modeFile)).mode & 0o777, 0o751);
            } finally {
                await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true });
                await fsRm(projectRoot, { recursive: true });
                await fsRm(worktreeRoot, { recursive: true });
            }
        });
    });
}

test("publication without a remote safely advances the local target branch", async () => {
    const projectRoot = await makeRepo();
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-local-publication-worktree-"));
    let worktree: Awaited<ReturnType<typeof createTestWorktreeAttempt>> | undefined;
    try {
        worktree = await createTestWorktreeAttempt({ projectRoot, planName: "local-delivery", worktreeRoot });
        await fsWriteFile(`${projectRoot}/.gitignore`, RUNWIELD_GITIGNORE_BLOCK);
        await fsWriteFile(`${projectRoot}/untracked-user-note.txt`, "preserve me\n");
        await fsWriteFile(`${worktree.path}/.gitignore`, `node_modules\n${RUNWIELD_GITIGNORE_BLOCK}`);
        await fsWriteFile(`${worktree.path}/implementation.txt`, "local validated implementation\n");
        await fsWriteFile(`${worktree.path}/AGENTS.md`, "repository guidance\n");
        await fsSymlink("AGENTS.md", `${worktree.path}/CLAUDE.md`);
        await git(worktree.path, ["add", ".gitignore", "implementation.txt", "AGENTS.md", "CLAUDE.md"]);
        await git(worktree.path, ["commit", "-m", "Validated local candidate"]);
        const sealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
        const oldMain = await git(projectRoot, ["rev-parse", "main"]);
        const progress: IsolatedPublicationProgress[] = [];
        const publication = {
            projectRoot,
            executionCwd: worktree.path,
            executionBranch: worktree.branch,
            targetBranch: "main",
            planName: "local-delivery",
            sealedExecutionCommit: sealedCommit,
            allowedPlanPaths: [],
        };

        const userIgnore = `local-only\n${RUNWIELD_GITIGNORE_BLOCK}`;
        await fsWriteFile(`${projectRoot}/.gitignore`, userIgnore);
        await assertRejects(() => publishExecutionWorktreeIsolated(publication), Error, "user edits to .gitignore");
        assertEquals(await fsReadFile(`${projectRoot}/.gitignore`, "utf8"), userIgnore);
        assertEquals(await git(projectRoot, ["rev-parse", "main"]), oldMain);
        await fsWriteFile(`${projectRoot}/.gitignore`, RUNWIELD_GITIGNORE_BLOCK);

        const published = await publishExecutionWorktreeIsolated({
            ...publication,
            onProgress: (step) => progress.push(step),
        });

        assertEquals(published.publicationMode, "local");
        assertEquals(progress, ["preparing", "reading_target", "using_local_target", "combining_work", "verifying"]);
        assert((await git(projectRoot, ["rev-parse", "main"])) !== oldMain);
        await git(projectRoot, ["merge-base", "--is-ancestor", sealedCommit, "main"]);
        assertEquals(await fsReadFile(`${projectRoot}/implementation.txt`, "utf8"), "local validated implementation\n");
        assertEquals(await fsReadFile(`${projectRoot}/AGENTS.md`, "utf8"), "repository guidance\n");
        assert((await fsLstat(`${projectRoot}/CLAUDE.md`)).isSymbolicLink());
        assertEquals(await fsReadlink(`${projectRoot}/CLAUDE.md`), "AGENTS.md");
        assertEquals((await git(projectRoot, ["ls-tree", "main", "CLAUDE.md"])).split(/\s+/)[0], "120000");
        assertEquals(await fsReadFile(`${projectRoot}/untracked-user-note.txt`, "utf8"), "preserve me\n");
        assertEquals(
            await fsReadFile(`${projectRoot}/.gitignore`, "utf8"),
            `node_modules\n${RUNWIELD_GITIGNORE_BLOCK}`,
        );
        assertEquals((await inspectTargetCommit(projectRoot, "main", sealedCommit)).kind, "contained");
    } finally {
        if (worktree) {
            await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true }).catch(() => {});
        }
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
    }
});

test("isolated publication pushes the target upstream without touching the primary checkout", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-remote-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-worktree-"));
    let worktree: Awaited<ReturnType<typeof createTestWorktreeAttempt>> | undefined;
    try {
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "-u", "origin", "main"]);
        worktree = await createTestWorktreeAttempt({ projectRoot, planName: "isolated-delivery", worktreeRoot });
        await fsWriteFile(`${worktree.path}/implementation.txt`, "validated implementation\n");
        await fsMkdir(`${worktree.path}/docs/work-records`, { recursive: true });
        await fsWriteFile(`${worktree.path}/docs/work-records/isolated.md`, "work record\n");
        await fsMkdir(`${worktree.path}/.wld/agents`, { recursive: true });
        await fsMkdir(`${worktree.path}/.wld/skills/local`, { recursive: true });
        await fsMkdir(`${worktree.path}/.wld/prompts`, { recursive: true });
        await fsWriteFile(`${worktree.path}/.wld/settings.json`, "{}\n");
        await fsWriteFile(`${worktree.path}/.wld/agents/local.md`, "agent\n");
        await fsWriteFile(`${worktree.path}/.wld/skills/local/SKILL.md`, "skill\n");
        await fsWriteFile(`${worktree.path}/.wld/prompts/local.md`, "prompt\n");
        await git(worktree.path, [
            "add",
            "implementation.txt",
            "docs/work-records/isolated.md",
            ".wld/settings.json",
            ".wld/agents/local.md",
            ".wld/skills/local/SKILL.md",
            ".wld/prompts/local.md",
        ]);
        await git(worktree.path, ["commit", "-m", "Validated execution candidate"]);
        const sealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);

        await fsWriteFile(`${projectRoot}/README.md`, "user's uncommitted primary work\n");
        await fsWriteFile(`${projectRoot}/untracked.txt`, "leave me alone\n");
        const primaryHead = await git(projectRoot, ["rev-parse", "main"]);
        const primaryStatus = await git(projectRoot, ["status", "--porcelain", "--untracked-files=all"]);
        assertEquals((await inspectTargetCommit(projectRoot, "main", sealedCommit)).kind, "not_contained");

        const progress: IsolatedPublicationProgress[] = [];
        const published = await publishExecutionWorktreeIsolated({
            projectRoot,
            executionCwd: worktree.path,
            executionBranch: worktree.branch,
            targetBranch: "main",
            planName: "isolated-delivery",
            sealedExecutionCommit: sealedCommit,
            allowedPlanPaths: [],
            onProgress: (step) => progress.push(step),
        });

        assertEquals(progress, ["preparing", "reading_target", "combining_work", "publishing", "verifying"]);

        assertEquals(await git(projectRoot, ["rev-parse", "main"]), primaryHead);
        assertEquals(await git(projectRoot, ["status", "--porcelain", "--untracked-files=all"]), primaryStatus);
        assertEquals(await fsReadFile(`${projectRoot}/README.md`, "utf8"), "user's uncommitted primary work\n");
        assertEquals(await fsReadFile(`${projectRoot}/untracked.txt`, "utf8"), "leave me alone\n");
        const remoteHead = await git(projectRoot, ["ls-remote", "origin", "refs/heads/main"]);
        assertEquals(remoteHead.split(/\s+/)[0], published.publicationCommit);
        await git(projectRoot, ["fetch", "origin", "main"]);
        await git(projectRoot, ["merge-base", "--is-ancestor", sealedCommit, "origin/main"]);
        assertEquals(await git(projectRoot, ["show", "origin/main:implementation.txt"]), "validated implementation");
        assertEquals(await git(projectRoot, ["show", "origin/main:docs/work-records/isolated.md"]), "work record");
        assertEquals(await git(projectRoot, ["show", "origin/main:.wld/settings.json"]), "{}");
        assertEquals(await git(projectRoot, ["show", "origin/main:.wld/agents/local.md"]), "agent");
        assertEquals(await git(projectRoot, ["show", "origin/main:.wld/skills/local/SKILL.md"]), "skill");
        assertEquals(await git(projectRoot, ["show", "origin/main:.wld/prompts/local.md"]), "prompt");
        await assertRejects(() => git(projectRoot, ["show", "origin/main:.wld/internal/state.json"]));
        assertEquals((await inspectTargetCommit(projectRoot, "main", sealedCommit)).kind, "contained");
    } finally {
        if (worktree) {
            await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true }).catch(() => {});
        }
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
    }
});

test("remote publication refuses runtime history even when the final tree is clean", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-runtime-remote-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-runtime-worktree-"));
    let worktree: Awaited<ReturnType<typeof createTestWorktreeAttempt>> | undefined;
    try {
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "-u", "origin", "main"]);
        worktree = await createTestWorktreeAttempt({ projectRoot, planName: "runtime-history", worktreeRoot });
        await fsMkdir(`${worktree.path}/.wld/internal/future`, { recursive: true });
        await fsWriteFile(`${worktree.path}/.wld/internal/future/state.json`, "runtime\n");
        await git(worktree.path, ["add", ".wld/internal/future/state.json"]);
        await git(worktree.path, ["commit", "-m", "Accidentally track runtime"]);
        await fsRm(`${worktree.path}/.wld/internal/future/state.json`);
        await fsWriteFile(`${worktree.path}/implementation.txt`, "safe final tree\n");
        await git(worktree.path, ["add", "."]);
        await git(worktree.path, ["commit", "-m", "Remove runtime and keep work"]);
        const sealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
        const remoteHeadBefore = (await git(projectRoot, ["ls-remote", "origin", "refs/heads/main"])).split(/\s+/)[0];

        const failure = await assertRejects(() =>
            publishExecutionWorktreeIsolated({
                projectRoot,
                executionCwd: worktree!.path,
                executionBranch: worktree!.branch,
                targetBranch: "main",
                planName: "runtime-history",
                sealedExecutionCommit: sealedCommit,
                allowedPlanPaths: [],
            }),
        );

        assert(failure instanceof IsolatedPublicationError);
        assertEquals(failure.mergeFailureKind, "runwield_runtime_tracked");
        assertStringIncludes(failure.message, ".wld/internal/future/state.json");
        const remoteHeadAfter = (await git(projectRoot, ["ls-remote", "origin", "refs/heads/main"])).split(/\s+/)[0];
        assertEquals(remoteHeadAfter, remoteHeadBefore);
    } finally {
        if (worktree) {
            await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true }).catch(() => {});
        }
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
    }
});

test("remote publication refuses runtime history from a merged side branch", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-side-runtime-remote-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-side-runtime-worktree-"));
    let worktree: Awaited<ReturnType<typeof createTestWorktreeAttempt>> | undefined;
    try {
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "-u", "origin", "main"]);
        worktree = await createTestWorktreeAttempt({ projectRoot, planName: "runtime-side-history", worktreeRoot });
        await git(worktree.path, ["checkout", "-b", "runtime-source-side"]);
        await fsMkdir(`${worktree.path}/.wld/internal/future`, { recursive: true });
        await fsWriteFile(`${worktree.path}/.wld/internal/future/side.json`, "runtime\n");
        await git(worktree.path, ["add", ".wld/internal/future/side.json"]);
        await git(worktree.path, ["commit", "-m", "Accidentally track side runtime"]);
        await fsRm(`${worktree.path}/.wld/internal/future/side.json`);
        await git(worktree.path, ["add", ".wld/internal/future/side.json"]);
        await git(worktree.path, ["commit", "-m", "Remove side runtime"]);
        await git(worktree.path, ["checkout", worktree.branch]);
        await git(worktree.path, ["merge", "--no-ff", "runtime-source-side", "-m", "Merge side runtime history"]);
        await fsWriteFile(`${worktree.path}/implementation.txt`, "safe final tree\n");
        await git(worktree.path, ["add", "implementation.txt"]);
        await git(worktree.path, ["commit", "-m", "Safe final work"]);
        const sealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
        const remoteHeadBefore = (await git(projectRoot, ["ls-remote", "origin", "refs/heads/main"])).split(/\s+/)[0];

        const failure = await assertRejects(() =>
            publishExecutionWorktreeIsolated({
                projectRoot,
                executionCwd: worktree!.path,
                executionBranch: worktree!.branch,
                targetBranch: "main",
                planName: "runtime-side-history",
                sealedExecutionCommit: sealedCommit,
                allowedPlanPaths: [],
            }),
        );

        assert(failure instanceof IsolatedPublicationError);
        assertEquals(failure.mergeFailureKind, "runwield_runtime_tracked");
        assertStringIncludes(failure.message, ".wld/internal/future/side.json");
        const remoteHeadAfter = (await git(projectRoot, ["ls-remote", "origin", "refs/heads/main"])).split(/\s+/)[0];
        assertEquals(remoteHeadAfter, remoteHeadBefore);
    } finally {
        if (worktree) {
            await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true }).catch(() => {});
        }
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
    }
});

test("saved publication copy refuses deleted runtime history before automatic metadata commits", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-saved-runtime-remote-"));
    const publicationRoot = await fsMkdtemp(join(tmpdir(), "runwield-saved-runtime-publication-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-saved-runtime-worktree-"));
    let worktree: Awaited<ReturnType<typeof createTestWorktreeAttempt>> | undefined;
    try {
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "-u", "origin", "main"]);
        worktree = await createTestWorktreeAttempt({ projectRoot, planName: "saved-runtime", worktreeRoot });
        await fsWriteFile(`${worktree.path}/implementation.txt`, "safe work\n");
        await git(worktree.path, ["add", "implementation.txt"]);
        await git(worktree.path, ["commit", "-m", "safe execution"]);
        const sealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
        await fsRm(publicationRoot, { recursive: true });
        await git(projectRoot, ["clone", "--no-hardlinks", projectRoot, publicationRoot]);
        await git(publicationRoot, ["config", "user.email", "runwield@example.com"]);
        await git(publicationRoot, ["config", "user.name", "RunWield Test"]);
        await git(publicationRoot, ["remote", "rename", "origin", "runwield-source"]);
        await git(publicationRoot, ["remote", "add", "publication", remoteRoot]);
        await fsMkdir(`${publicationRoot}/.wld/internal`, { recursive: true });
        await fsWriteFile(`${publicationRoot}/.wld/internal/saved.json`, "runtime\n");
        await git(publicationRoot, ["add", ".wld/internal/saved.json"]);
        await git(publicationRoot, ["commit", "-m", "unsafe saved publication state"]);
        await fsRm(`${publicationRoot}/.wld/internal/saved.json`);
        await fsWriteFile(`${publicationRoot}/saved-repair.txt`, "safe final repair\n");
        await git(publicationRoot, ["add", "."]);
        await git(publicationRoot, ["commit", "-m", "delete saved runtime state"]);
        const savedHeadBefore = await git(publicationRoot, ["rev-parse", "HEAD"]);
        const remoteHeadBefore = (await git(projectRoot, ["ls-remote", "origin", "refs/heads/main"])).split(/\s+/)[0];

        const failure = (await assertRejects(() =>
            publishExecutionWorktreeIsolated({
                projectRoot,
                executionCwd: worktree!.path,
                executionBranch: worktree!.branch,
                targetBranch: "main",
                planName: "saved-runtime",
                sealedExecutionCommit: sealedCommit,
                allowedPlanPaths: [],
                publicationRoot,
            }),
        )) as IsolatedPublicationError;

        assertEquals(failure.mergeFailureKind, "runwield_runtime_tracked");
        assertStringIncludes(failure.message, ".wld/internal/saved.json");
        assertEquals(
            (await git(publicationRoot, ["log", "--format=%s", "-1"])).startsWith("Record delivery for"),
            false,
        );
        await git(publicationRoot, ["merge-base", "--is-ancestor", savedHeadBefore, "HEAD"]);
        const remoteHeadAfter = (await git(projectRoot, ["ls-remote", "origin", "refs/heads/main"])).split(/\s+/)[0];
        assertEquals(remoteHeadAfter, remoteHeadBefore);
    } finally {
        if (worktree) {
            await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true }).catch(() => {});
        }
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(publicationRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
    }
});

test("publication refuses to advance the source branch after the artifact is sealed", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-sealed-publication-remote-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-sealed-publication-worktree-"));
    let worktree: Awaited<ReturnType<typeof createTestWorktreeAttempt>> | undefined;
    try {
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "-u", "origin", "main"]);
        worktree = await createTestWorktreeAttempt({ projectRoot, planName: "sealed-artifact", worktreeRoot });
        await fsMkdir(`${worktree.path}/docs/plans`, { recursive: true });
        await fsWriteFile(`${worktree.path}/docs/plans/sealed-artifact.md`, "validated plan\n");
        await git(worktree.path, ["add", "docs/plans/sealed-artifact.md"]);
        await git(worktree.path, ["commit", "-m", "Seal publication artifact"]);
        const sealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
        await fsWriteFile(`${worktree.path}/docs/plans/sealed-artifact.md`, "changed after sealing\n");

        await assertRejects(
            () =>
                publishExecutionWorktreeIsolated({
                    projectRoot,
                    executionCwd: worktree!.path,
                    executionBranch: worktree!.branch,
                    targetBranch: "main",
                    planName: "sealed-artifact",
                    sealedExecutionCommit: sealedCommit,
                    allowedPlanPaths: ["docs/plans/sealed-artifact.md"],
                }),
            Error,
            "changed after the validated candidate was sealed",
        );
        assertEquals(await git(worktree.path, ["rev-parse", "HEAD"]), sealedCommit);
        assertEquals(await git(projectRoot, ["rev-parse", worktree.branch]), sealedCommit);
    } finally {
        if (worktree) {
            await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true }).catch(() => {});
        }
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
    }
});

test("remote publication records the lease head when the primary target is behind", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-ahead-remote-"));
    const contributorRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-contributor-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-ahead-worktree-"));
    let worktree: Awaited<ReturnType<typeof createTestWorktreeAttempt>> | undefined;
    try {
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "-u", "origin", "main"]);
        worktree = await createTestWorktreeAttempt({ projectRoot, planName: "remote-ahead", worktreeRoot });
        await fsWriteFile(`${worktree.path}/implementation.txt`, "validated implementation\n");
        await git(worktree.path, ["add", "implementation.txt"]);
        await git(worktree.path, ["commit", "-m", "Validated execution candidate"]);
        const sealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);

        await git(projectRoot, ["clone", "--no-checkout", remoteRoot, contributorRoot]);
        await git(contributorRoot, ["config", "user.name", "RunWield Tests"]);
        await git(contributorRoot, ["config", "user.email", "runwield@example.com"]);
        await git(contributorRoot, ["checkout", "main"]);
        await fsWriteFile(`${contributorRoot}/remote-only.txt`, "new target commit\n");
        await git(contributorRoot, ["add", "remote-only.txt"]);
        await git(contributorRoot, ["commit", "-m", "Advance remote target"]);
        await git(contributorRoot, ["push", "origin", "main"]);
        const leaseHead = await git(contributorRoot, ["rev-parse", "HEAD"]);

        const published = await publishExecutionWorktreeIsolated({
            projectRoot,
            executionCwd: worktree.path,
            executionBranch: worktree.branch,
            targetBranch: "main",
            planName: "remote-ahead",
            sealedExecutionCommit: sealedCommit,
            allowedPlanPaths: [],
        });

        assertEquals(published.targetHeadBeforeMerge, leaseHead);
        await git(projectRoot, ["fetch", "origin", "main"]);
        await git(projectRoot, ["merge-base", "--is-ancestor", leaseHead, "origin/main"]);
        await git(projectRoot, ["merge-base", "--is-ancestor", sealedCommit, "origin/main"]);
    } finally {
        if (worktree) {
            await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true }).catch(() => {});
        }
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(contributorRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
    }
});

test("a remote policy rejection is typed as fatal and leaves the execution branch recoverable", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-rejecting-remote-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-retry-worktree-"));
    let worktree: Awaited<ReturnType<typeof createTestWorktreeAttempt>> | undefined;
    try {
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "-u", "origin", "main"]);
        worktree = await createTestWorktreeAttempt({ projectRoot, planName: "retryable-delivery", worktreeRoot });
        await fsWriteFile(`${worktree.path}/implementation.txt`, "safe candidate\n");
        await git(worktree.path, ["add", "implementation.txt"]);
        await git(worktree.path, ["commit", "-m", "Validated retryable candidate"]);
        const sealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
        const remoteHeadBefore = (await git(projectRoot, ["ls-remote", "origin", "refs/heads/main"])).split(/\s+/)[0];
        const hookPath = `${remoteRoot}/hooks/pre-receive`;
        await fsWriteFile(
            hookPath,
            "#!/bin/sh\necho 'protected branch policy: pre-receive hook declined' >&2\nexit 1\n",
        );
        await fsChmod(hookPath, 0o755);

        const failure = await assertRejects(() =>
            publishExecutionWorktreeIsolated({
                projectRoot,
                executionCwd: worktree!.path,
                executionBranch: worktree!.branch,
                targetBranch: "main",
                planName: "retryable-delivery",
                sealedExecutionCommit: sealedCommit,
                allowedPlanPaths: [],
            }),
        );
        assert(failure instanceof IsolatedPublicationError);
        assertEquals(failure.mergeFailureKind, "policy_violation");

        assert((await fsStat(worktree.path)).isDirectory());
        assertEquals(await git(worktree.path, ["rev-parse", "HEAD"]), sealedCommit);
        assertEquals(await git(projectRoot, ["rev-parse", worktree.branch]), sealedCommit);
        const remoteHeadAfter = (await git(projectRoot, ["ls-remote", "origin", "refs/heads/main"])).split(/\s+/)[0];
        assertEquals(remoteHeadAfter, remoteHeadBefore);
    } finally {
        if (worktree) {
            await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true }).catch(() => {});
        }
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
    }
});

test("force-with-lease rejection is typed as a target race", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-lease-race-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-lease-worktree-"));
    let worktree: Awaited<ReturnType<typeof createTestWorktreeAttempt>> | undefined;
    try {
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "-u", "origin", "main"]);
        worktree = await createTestWorktreeAttempt({ projectRoot, planName: "lease-race", worktreeRoot });
        await fsWriteFile(`${worktree.path}/implementation.txt`, "safe candidate\n");
        await git(worktree.path, ["add", "implementation.txt"]);
        await git(worktree.path, ["commit", "-m", "Validated candidate"]);
        const sealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
        const originalRemoteHead = await git(remoteRoot, ["rev-parse", "main"]);
        const nextRemoteHead = await git(remoteRoot, [
            "-c",
            "user.name=Other developer",
            "-c",
            "user.email=other@example.com",
            "commit-tree",
            `${originalRemoteHead}^{tree}`,
            "-p",
            originalRemoteHead,
            "-m",
            "Concurrent publication",
        ]);

        const failure = await assertRejects(() =>
            publishExecutionWorktreeIsolated({
                projectRoot,
                executionCwd: worktree!.path,
                executionBranch: worktree!.branch,
                targetBranch: "main",
                planName: "lease-race",
                sealedExecutionCommit: sealedCommit,
                allowedPlanPaths: [],
                onProgress: (step) => {
                    if (step !== "publishing") return;
                    const moved = spawnSync(
                        "git",
                        ["-C", remoteRoot, "update-ref", "refs/heads/main", nextRemoteHead, originalRemoteHead],
                        { encoding: "utf8" },
                    );
                    assertEquals(moved.status, 0, moved.stderr);
                },
            }),
        );

        assert(failure instanceof IsolatedPublicationError);
        assertEquals(failure.mergeFailureKind, "target_reference_race");
        assertStringIncludes(failure.message, "force-with-lease");
        assertEquals(await git(remoteRoot, ["rev-parse", "main"]), nextRemoteHead);
        assertEquals(await git(worktree.path, ["rev-parse", "HEAD"]), sealedCommit);
    } finally {
        if (worktree) {
            await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true }).catch(() => {});
        }
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
    }
});

test("unreachable upstream is typed as transient without changing the primary checkout", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-unavailable-remote-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-unavailable-worktree-"));
    let worktree: Awaited<ReturnType<typeof createTestWorktreeAttempt>> | undefined;
    try {
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "-u", "origin", "main"]);
        worktree = await createTestWorktreeAttempt({ projectRoot, planName: "remote-down", worktreeRoot });
        await fsWriteFile(`${worktree.path}/implementation.txt`, "safe candidate\n");
        await git(worktree.path, ["add", "implementation.txt"]);
        await git(worktree.path, ["commit", "-m", "Validated candidate"]);
        const sealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
        const primaryHead = await git(projectRoot, ["rev-parse", "HEAD"]);
        await git(projectRoot, ["remote", "set-url", "origin", `${remoteRoot}-missing`]);

        const failure = await assertRejects(() =>
            publishExecutionWorktreeIsolated({
                projectRoot,
                executionCwd: worktree!.path,
                executionBranch: worktree!.branch,
                targetBranch: "main",
                planName: "remote-down",
                sealedExecutionCommit: sealedCommit,
                allowedPlanPaths: [],
            }),
        );

        assert(failure instanceof IsolatedPublicationError);
        assertEquals(failure.mergeFailureKind, "remote_unavailable");
        assertEquals(await git(projectRoot, ["rev-parse", "HEAD"]), primaryHead);
    } finally {
        if (worktree) {
            await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true }).catch(() => {});
        }
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
    }
});

test("saved publication clone remains usable after an upstream outage during preparation", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-retry-remote-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-publication-retry-worktree-"));
    const publicationRoot = `${worktreeRoot}/publication`;
    const offlineRemote = `${remoteRoot}-offline`;
    try {
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "-u", "origin", "main"]);
        const worktree = await createTestWorktreeAttempt({ projectRoot, planName: "retry-outage", worktreeRoot });
        await fsWriteFile(`${worktree.path}/implementation.txt`, "safe candidate\n");
        await git(worktree.path, ["add", "implementation.txt"]);
        await git(worktree.path, ["commit", "-m", "Validated candidate"]);
        const sealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
        const primaryHead = await git(projectRoot, ["rev-parse", "HEAD"]);
        const primaryReadme = await fsReadFile(`${projectRoot}/README.md`, "utf8");
        const publish = () =>
            publishExecutionWorktreeIsolated({
                projectRoot,
                executionCwd: worktree.path,
                executionBranch: worktree.branch,
                targetBranch: "main",
                planName: "retry-outage",
                sealedExecutionCommit: sealedCommit,
                allowedPlanPaths: [],
                publicationRoot,
            });

        await fsRename(remoteRoot, offlineRemote);
        const failure = await assertRejects(publish, IsolatedPublicationError);
        assertEquals(failure.mergeFailureKind, "remote_unavailable");
        assertEquals(await git(publicationRoot, ["status", "--porcelain"]), "");
        assertEquals(
            (await fsReadFile(`${publicationRoot}/README.md`, "utf8")).replaceAll("\r\n", "\n"),
            primaryReadme.replaceAll("\r\n", "\n"),
        );
        await fsRename(offlineRemote, remoteRoot);

        const published = await publish();
        assertEquals(await git(remoteRoot, ["rev-parse", "main"]), published.publicationCommit);
        await git(remoteRoot, ["merge-base", "--is-ancestor", sealedCommit, "main"]);
        assertEquals(await git(remoteRoot, ["show", "main:implementation.txt"]), "safe candidate");
        assertEquals(await git(projectRoot, ["rev-parse", "HEAD"]), primaryHead);
        assertEquals(await fsReadFile(`${projectRoot}/README.md`, "utf8"), primaryReadme);
    } finally {
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(offlineRemote, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
    }
});

test("completed publication repair imports a newer execution commit before retrying", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "runwield-repaired-publication-remote-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "runwield-repaired-publication-worktree-"));
    let worktree: Awaited<ReturnType<typeof createTestWorktreeAttempt>> | undefined;
    let repairRoot: string | undefined;
    try {
        await fsWriteFile(`${projectRoot}/conflict.txt`, "base\n");
        await git(projectRoot, ["add", "conflict.txt"]);
        await git(projectRoot, ["commit", "-m", "Add conflict fixture"]);
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "-u", "origin", "main"]);

        worktree = await createTestWorktreeAttempt({ projectRoot, planName: "repaired-delivery", worktreeRoot });
        await fsWriteFile(`${worktree.path}/conflict.txt`, "execution\n");
        await git(worktree.path, ["add", "conflict.txt"]);
        await git(worktree.path, ["commit", "-m", "Validated conflicting candidate"]);
        const firstSealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);

        await fsWriteFile(`${projectRoot}/conflict.txt`, "target\n");
        await git(projectRoot, ["add", "conflict.txt"]);
        await git(projectRoot, ["commit", "-m", "Advance target with conflict"]);
        await git(projectRoot, ["push", "origin", "main"]);

        try {
            await publishExecutionWorktreeIsolated({
                projectRoot,
                executionCwd: worktree.path,
                executionBranch: worktree.branch,
                targetBranch: "main",
                planName: "repaired-delivery",
                sealedExecutionCommit: firstSealedCommit,
                allowedPlanPaths: [],
            });
            throw new Error("Expected the first publication attempt to conflict.");
        } catch (error) {
            if (!(error instanceof IsolatedPublicationError) || !error.mergeWorktreePath) throw error;
            repairRoot = error.mergeWorktreePath;
        }

        assert(repairRoot);
        await fsWriteFile(`${repairRoot}/conflict.txt`, "resolved\n");
        await git(repairRoot, ["add", "conflict.txt"]);
        await git(repairRoot, ["commit", "--no-edit"]);

        await fsWriteFile(`${projectRoot}/arrived-during-repair.txt`, "must survive publication retry\n");
        await git(projectRoot, ["add", "arrived-during-repair.txt"]);
        await git(projectRoot, ["commit", "-m", "Advance target while publication repair is pending"]);
        await git(projectRoot, ["push", "origin", "main"]);
        const targetHeadAfterRepairStarted = await git(projectRoot, ["rev-parse", "HEAD"]);

        await fsWriteFile(`${worktree.path}/final-lifecycle.txt`, "recorded after repair\n");
        await git(worktree.path, ["add", "final-lifecycle.txt"]);
        await git(worktree.path, ["commit", "-m", "Record final lifecycle state"]);
        const finalSealedCommit = await git(worktree.path, ["rev-parse", "HEAD"]);

        const published = await publishExecutionWorktreeIsolated({
            projectRoot,
            executionCwd: worktree.path,
            executionBranch: worktree.branch,
            targetBranch: "main",
            planName: "repaired-delivery",
            sealedExecutionCommit: finalSealedCommit,
            allowedPlanPaths: [],
            repairedPublicationRoot: repairRoot,
        });

        const remoteHead = (await git(projectRoot, ["ls-remote", "origin", "refs/heads/main"])).split(/\s+/)[0];
        assertEquals(remoteHead, published.publicationCommit);
        await git(projectRoot, ["fetch", "origin", "main"]);
        await git(projectRoot, ["merge-base", "--is-ancestor", finalSealedCommit, "origin/main"]);
        await git(projectRoot, ["merge-base", "--is-ancestor", targetHeadAfterRepairStarted, "origin/main"]);
        assertEquals(await git(projectRoot, ["show", "origin/main:conflict.txt"]), "resolved");
        assertEquals(await git(projectRoot, ["show", "origin/main:final-lifecycle.txt"]), "recorded after repair");
        assertEquals(
            await git(projectRoot, ["show", "origin/main:arrived-during-repair.txt"]),
            "must survive publication retry",
        );
        repairRoot = undefined;
    } finally {
        if (worktree) {
            await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true }).catch(() => {});
        }
        if (repairRoot) await fsRm(repairRoot, { recursive: true }).catch(() => {});
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
    }
});

test("local publication retains blocking filenames for the recovery prompt", async () => {
    const projectRoot = await makeRepo();
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "publication-dirty-paths-"));
    const worktree = await createTestWorktreeAttempt({ projectRoot, planName: "p", worktreeRoot });
    try {
        await fsWriteFile(`${worktree.path}/implementation.txt`, "validated implementation\n");
        await git(worktree.path, ["add", "implementation.txt"]);
        await git(worktree.path, ["commit", "-m", "Validated candidate"]);
        await fsWriteFile(`${projectRoot}/README.md`, "user work that must be preserved\n");
        const head = await git(projectRoot, ["rev-parse", "HEAD"]);
        const sealedExecutionCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
        const error = await assertRejects(
            () =>
                publishExecutionWorktreeIsolated({
                    projectRoot,
                    sealedExecutionCommit,
                    executionCwd: worktree.path,
                    executionBranch: worktree.branch,
                    targetBranch: "main",
                    planName: "p",
                    allowedPlanPaths: [],
                }),
            IsolatedPublicationError,
        );
        assertEquals(normalizePublicationFailure(error).blockingPaths, ["README.md"]);
        assertEquals(await fsReadFile(`${projectRoot}/README.md`, "utf8"), "user work that must be preserved\n");
        assertEquals(await git(projectRoot, ["rev-parse", "HEAD"]), head);
    } finally {
        await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true });
        await fsRm(projectRoot, { recursive: true });
        await fsRm(worktreeRoot, { recursive: true });
    }
});

test("off-checkout local publication preserves primary Plan, context, and unrelated tracked edits", async () => {
    const projectRoot = await makeRepo();
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "off-checkout-publication-"));
    await git(projectRoot, ["branch", "plan/p"]);
    const worktree = await createTestWorktreeAttempt({
        projectRoot,
        planName: "p",
        worktreeRoot,
        baseBranch: "plan/p",
        baseRef: "refs/heads/plan/p",
    });
    try {
        const head = await git(projectRoot, ["rev-parse", "HEAD"]);
        await fsMkdir(`${projectRoot}/docs/plans`, { recursive: true });
        const primaryPlan = "# Untracked canonical Plan, with user prose\n";
        await fsWriteFile(`${projectRoot}/docs/plans/p.md`, primaryPlan);
        await fsWriteFile(`${projectRoot}/README.md`, "unrelated dirty edit\n");
        await git(projectRoot, ["add", "README.md"]);
        await fsWriteFile(`${projectRoot}/.gitignore`, `user-owned primary ignore\n${RUNWIELD_GITIGNORE_BLOCK}`);
        await fsMkdir(`${worktree.path}/docs/plans`, { recursive: true });
        await fsWriteFile(
            `${worktree.path}/docs/plans/p.md`,
            '---\nplanId: "p"\nclassification: "PLANNED_CHANGE"\nstatus: "reviewed"\ntargetBranch: "main"\ndeliveryBranch: "plan/p"\n---\n# Delivered\n',
        );
        await fsWriteFile(`${worktree.path}/implementation.txt`, "implemented\n");
        await git(worktree.path, ["add", "docs/plans/p.md", "implementation.txt"]);
        await git(worktree.path, ["commit", "-m", "Seal delivery"]);
        const index = await git(projectRoot, ["write-tree"]);
        const published = await publishExecutionWorktreeIsolated({
            projectRoot,
            executionCwd: worktree.path,
            executionBranch: worktree.branch,
            targetBranch: "plan/p",
            planName: "p",
            sealedExecutionCommit: await git(worktree.path, ["rev-parse", "HEAD"]),
            allowedPlanPaths: ["docs/plans/p.md"],
        });
        assertEquals(published.updatedPrimaryCheckout, false);
        assertEquals(await git(projectRoot, ["rev-parse", "HEAD"]), head);
        assertEquals(await git(projectRoot, ["write-tree"]), index);
        assertEquals(await fsReadFile(`${projectRoot}/docs/plans/p.md`, "utf8"), primaryPlan);
        assertEquals(await fsReadFile(`${projectRoot}/README.md`, "utf8"), "unrelated dirty edit\n");
        assertEquals(
            await fsReadFile(`${projectRoot}/.gitignore`, "utf8"),
            `user-owned primary ignore\n${RUNWIELD_GITIGNORE_BLOCK}`,
        );
        assertEquals(await git(projectRoot, ["show", "plan/p:implementation.txt"]), "implemented");
        assertStringIncludes(await git(projectRoot, ["show", "plan/p:docs/plans/p.md"]), 'status: "verified"');
    } finally {
        await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true });
        await fsRm(projectRoot, { recursive: true });
        await fsRm(worktreeRoot, { recursive: true });
    }
});

for (const staged of [false, true]) {
    test(`local CRLF publication preserves staged Plan protection: staged=${staged}`, async () => {
        const projectRoot = await makeRepo();
        const worktreeRoot = await fsMkdtemp(join(tmpdir(), "local-crlf-publication-"));
        let worktree: Awaited<ReturnType<typeof createTestWorktreeAttempt>> | undefined;
        try {
            await git(projectRoot, ["config", "core.autocrlf", "true"]);
            const path = "docs/plans/crlf.md";
            const baseline =
                '---\nplanId: "crlf"\nclassification: "PLANNED_CHANGE"\nstatus: "ready_for_work"\ntargetBranch: "main"\n---\n# CRLF delivery\n';
            await fsMkdir(join(projectRoot, "docs/plans"), { recursive: true });
            await fsWriteFile(join(projectRoot, path), baseline);
            await git(projectRoot, ["add", path]);
            await git(projectRoot, ["commit", "-m", "Baseline Plan"]);
            worktree = await createTestWorktreeAttempt({ projectRoot, planName: "crlf", worktreeRoot });
            await fsWriteFile(join(worktree.path, path), baseline.replace("ready_for_work", "validated"));
            await fsWriteFile(join(worktree.path, "delivered.txt"), "implementation\n");
            await git(worktree.path, ["add", path, "delivered.txt"]);
            await git(worktree.path, ["commit", "-m", "Seal CRLF delivery"]);
            const primaryPlan = baseline.replace("ready_for_work", "reviewed");
            await fsWriteFile(join(projectRoot, path), primaryPlan);
            await fsWriteFile(join(projectRoot, "untracked-user-note.txt"), "preserve me\n");
            if (staged) await git(projectRoot, ["add", path]);
            const head = await git(projectRoot, ["rev-parse", "HEAD"]);
            const index = await git(projectRoot, ["write-tree"]);
            const args = {
                projectRoot,
                executionCwd: worktree.path,
                executionBranch: worktree.branch,
                targetBranch: "main",
                planName: "crlf",
                sealedExecutionCommit: await git(worktree.path, ["rev-parse", "HEAD"]),
                allowedPlanPaths: [path],
            };
            if (staged) {
                await assertRejects(() => publishExecutionWorktreeIsolated(args), Error, "staged change");
                assertEquals(await git(projectRoot, ["rev-parse", "HEAD"]), head);
                assertEquals(await git(projectRoot, ["write-tree"]), index);
                assertEquals(await fsReadFile(join(projectRoot, path), "utf8"), primaryPlan);
            } else {
                const published = await publishExecutionWorktreeIsolated(args);
                assertEquals(published.publicationMode, "local");
                assertEquals(published.updatedPrimaryCheckout, true);
                await git(projectRoot, ["merge-base", "--is-ancestor", args.sealedExecutionCommit, "main"]);
                assertStringIncludes(await git(projectRoot, ["show", `HEAD:${path}`]), 'status: "verified"');
                assertEquals(await git(projectRoot, ["show", "HEAD:delivered.txt"]), "implementation");
                assertEquals(await git(projectRoot, ["status", "--porcelain", "--untracked-files=no"]), "");
            }
            assertEquals(await fsReadFile(join(projectRoot, "untracked-user-note.txt"), "utf8"), "preserve me\n");
        } finally {
            if (worktree) await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true });
            await fsRm(projectRoot, { recursive: true });
            await fsRm(worktreeRoot, { recursive: true });
        }
    });
}

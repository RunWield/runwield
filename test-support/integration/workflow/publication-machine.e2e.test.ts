import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { assertEquals, assertRejects } from "../../assertions.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { makeTempFile } from "../../../src/testing/temp-file.ts";
import { test } from "node:test";
import { tmpdir } from "node:os";
import {
    chmod as fsChmod,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rename as fsRename,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { delimiter, join } from "node:path";
import process from "node:process";
import { addEntry, createWorktreeGitArtifacts, findById } from "@runwield/project-runtime/test-fixtures";
import { createTestWorktreeAttempt, git, makeRepo } from "../../../src/shared/worktree-test-helpers.ts";
import { openPublication } from "@runwield/workflow/publication-runtime";

import { runDriver } from "./publication-machine-test-helpers.ts";

test("publication to main does not follow a different upstream branch", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "publication-target-remote-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "publication-target-worktree-"));
    const configPath = await makeTempFile({ prefix: "publication-target-driver-", suffix: ".json" });
    try {
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "origin", "main:main"]);
        await git(projectRoot, ["push", "origin", "main:epic/billing-api-integration"]);
        await git(projectRoot, ["config", "branch.main.remote", "origin"]);
        await git(projectRoot, ["config", "branch.main.merge", "refs/heads/epic/billing-api-integration"]);
        await git(projectRoot, ["switch", "-c", "epic/billing-api-integration"]);
        const originalEpic = await git(remoteRoot, ["rev-parse", "refs/heads/epic/billing-api-integration"]);
        const originalMain = await git(remoteRoot, ["rev-parse", "refs/heads/main"]);
        const worktree = await createTestWorktreeAttempt({
            projectRoot,
            planName: "wrong-upstream",
            baseBranch: "main",
            baseRef: "refs/heads/main",
            worktreeRoot,
            attemptId: "attempt-1",
        });
        await fsWriteFile(`${worktree.path}/implementation.txt`, "published to main\n");
        await fsWriteFile(
            configPath,
            JSON.stringify({
                projectRoot,
                attemptId: "attempt-1",
                planName: "wrong-upstream",
                targetBranch: "main",
                executionBranch: worktree.branch,
                executionCwd: worktree.path,
            }),
        );
        assertEquals(await runDriver(configPath), 0);
        const main = await git(remoteRoot, ["rev-parse", "refs/heads/main"]);
        assert(main !== originalMain, "target main must advance");
        assertEquals(await git(remoteRoot, ["rev-parse", "refs/heads/epic/billing-api-integration"]), originalEpic);
        assertEquals(await git(remoteRoot, ["show", `${main}:implementation.txt`]), "published to main");
    } finally {
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
        await fsRm(configPath).catch(() => {});
    }
});

test("remote publication invoked from a linked checkout stages below the primary internal root", async () => {
    const projectRoot = await makeRepo();
    const remoteRoot = await fsMkdtemp(join(tmpdir(), "publication-linked-remote-"));
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "publication-linked-worktree-"));
    const linkedParent = await fsMkdtemp(join(tmpdir(), "publication-linked-invocation-"));
    const linkedRoot = join(linkedParent, "linked");
    const configPath = await makeTempFile({ prefix: "publication-linked-driver-", suffix: ".json" });
    try {
        await git(remoteRoot, ["init", "--bare"]);
        await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
        await git(projectRoot, ["push", "-u", "origin", "main"]);
        await git(projectRoot, ["worktree", "add", "-b", "linked-invocation", linkedRoot]);
        const worktree = await createWorktreeGitArtifacts({
            projectRoot,
            planName: "linked-publication",
            planId: "plan-1",
            baseBranch: "main",
            baseRef: "refs/heads/main",
            attemptId: "attempt-1",
            worktreeRoot,
        });
        await fsWriteFile(`${worktree.path}/implementation.txt`, "linked publication\n");
        const targetHead = await git(projectRoot, ["rev-parse", "main"]);
        await addEntry(linkedRoot, { ...worktree, status: "completed" });
        await fsWriteFile(
            configPath,
            JSON.stringify({
                projectRoot: linkedRoot,
                attemptId: "attempt-1",
                planName: "linked-publication",
                targetBranch: "main",
                executionBranch: worktree.branch,
                executionCwd: worktree.path,
            }),
        );

        assertEquals(await runDriver(configPath, "verification_receipt"), 86);
        const attempt = await findById(projectRoot, "attempt-1");
        const publicationRoot = attempt?.publication?.publicationRoot;
        assert(publicationRoot);
        assertEquals(publicationRoot, openPublication(linkedRoot).attempt("attempt-1").stagingRoot());
        assertEquals(
            publicationRoot,
            join(resolveProjectRuntimeLayout(projectRoot).primary.publicationStagingRoot, "attempt-1"),
        );
        assertEquals(publicationRoot.includes(linkedRoot), false);
        assertEquals(await fsStat(publicationRoot).then((stat) => stat.isDirectory()), true);
        assertEquals(await git(publicationRoot, ["show", "HEAD:implementation.txt"]), "linked publication");

        assertEquals(await runDriver(configPath), 0);
        const remoteHead = (await git(projectRoot, ["ls-remote", "origin", "refs/heads/main"])).split(/\s+/)[0];
        await git(projectRoot, ["fetch", "origin", "main"]);
        await git(projectRoot, ["merge-base", "--is-ancestor", targetHead, remoteHead]);
        assertEquals(await git(projectRoot, ["show", `${remoteHead}:implementation.txt`]), "linked publication");
        assertEquals(await findById(projectRoot, "attempt-1"), null);
        assertEquals(
            await fsStat(publicationRoot)
                .then(() => true)
                .catch(() => false),
            false,
        );
    } finally {
        await captureForegroundProcess("git", {
            cwd: projectRoot,
            args: ["worktree", "remove", "--force", linkedRoot],
        }).catch(() => {});
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(remoteRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
        await fsRm(linkedParent, { recursive: true }).catch(() => {});
        await fsRm(configPath).catch(() => {});
    }
});

test("publication cleanup saves a directory left after Git removed its worktree registration", async () => {
    const projectRoot = await makeRepo();
    const worktreeRoot = await fsMkdtemp(join(tmpdir(), "publication-leftover-worktree-"));
    const configPath = await makeTempFile({ prefix: "publication-leftover-driver-", suffix: ".json" });
    try {
        const worktree = await createWorktreeGitArtifacts({
            projectRoot,
            planName: "leftover",
            planId: "plan-1",
            baseBranch: "main",
            baseRef: "refs/heads/main",
            attemptId: "attempt-1",
            worktreeRoot,
        });
        await fsWriteFile(join(worktree.path, "implementation.txt"), "published\n");
        await addEntry(projectRoot, { ...worktree, status: "completed" });
        await fsWriteFile(
            configPath,
            JSON.stringify({
                projectRoot,
                attemptId: "attempt-1",
                planName: "leftover",
                targetBranch: "main",
                executionBranch: worktree.branch,
                executionCwd: worktree.path,
            }),
        );
        assertEquals(await runDriver(configPath, "verification_receipt"), 86);
        await git(projectRoot, ["worktree", "remove", worktree.path]);
        await fsMkdir(join(worktree.path, ".astro", "collections"), { recursive: true });
        await fsWriteFile(join(worktree.path, ".astro", "collections", "note.txt"), "keep this\n");
        assertEquals(await runDriver(configPath), 0);
        assertEquals(await findById(projectRoot, "attempt-1"), null);
        assertEquals(
            await fsStat(worktree.path)
                .then(() => true)
                .catch(() => false),
            false,
        );
        assertEquals(
            await fsReadFile(join(`${worktree.path}.saved`, "files", ".astro", "collections", "note.txt"), "utf8"),
            "keep this\n",
        );
        assertEquals((await git(projectRoot, ["branch", "--list", worktree.branch])).trim(), "");
    } finally {
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
        await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
        await fsRm(configPath).catch(() => {});
    }
});

const cleanupGitEffects = [
    "removed_with_leftovers",
    "failed_after_removal",
    "failed_before_removal",
    "failed_branch",
    "foreign_after_removal",
    "occupied_saved_files",
] as const;

for (const effect of cleanupGitEffects) {
    test(
        `verified publication cleanup reconciles Git effect: ${effect}`,
        { skip: process.platform === "win32" },
        async () => {
            const projectRoot = await makeRepo();
            const worktreeRoot = await fsMkdtemp(join(tmpdir(), "publication-partial-worktree-"));
            const commandRoot = await fsMkdtemp(join(tmpdir(), "publication-git-command-"));
            const configPath = await makeTempFile({ prefix: "publication-partial-driver-", suffix: ".json" });
            try {
                const gitTool = await captureForegroundProcess("/bin/sh", {
                    cwd: projectRoot,
                    args: ["-c", "command -v git"],
                });
                assertEquals(gitTool.code, 0);
                const gitPath = new TextDecoder().decode(gitTool.stdout).trim();
                const worktree = await createTestWorktreeAttempt({
                    projectRoot,
                    planName: "partial-cleanup",
                    planId: "plan-1",
                    baseBranch: "main",
                    baseRef: "refs/heads/main",
                    worktreeRoot,
                    attemptId: "attempt-1",
                });
                await fsWriteFile(join(worktree.path, "implementation.txt"), "published\n");
                await fsWriteFile(
                    configPath,
                    JSON.stringify({
                        projectRoot,
                        attemptId: "attempt-1",
                        planName: "partial-cleanup",
                        targetBranch: "main",
                        executionBranch: worktree.branch,
                        executionCwd: worktree.path,
                    }),
                );
                assertEquals(await runDriver(configPath, "verification_receipt"), 86);
                const publication = (await findById(projectRoot, "attempt-1"))?.publication;
                assertEquals(publication?.phase, "publication_verified");
                const savedFiles = join(`${worktree.path}.saved`, "files");
                const foreign = join(commandRoot, "foreign");
                let foreignHead: string | undefined;
                if (effect === "foreign_after_removal") {
                    await fsMkdir(foreign);
                    await git(foreign, ["init", "-b", "foreign"]);
                    await git(foreign, ["config", "user.name", "Foreign owner"]);
                    await git(foreign, ["config", "user.email", "foreign@example.test"]);
                    await fsWriteFile(join(foreign, "owner.txt"), "foreign checkout\n");
                    await git(foreign, ["add", "owner.txt"]);
                    await git(foreign, ["commit", "-m", "Retain foreign ownership"]);
                    foreignHead = await git(foreign, ["rev-parse", "HEAD"]);
                }
                if (effect === "occupied_saved_files") {
                    await fsMkdir(savedFiles, { recursive: true });
                    await fsWriteFile(join(savedFiles, "first.txt"), "first preserved copy\n");
                }
                const command = join(commandRoot, "git");
                // Delegate every command to Git. The selected removal either stops
                // before doing harm or leaves deterministic bytes after real detachment.
                await fsWriteFile(
                    command,
                    `#!/bin/sh
if [ "$1" = worktree ] && [ "$2" = remove ] && [ "$3" = "$RW_CLEANUP_PATH" ]; then
    if [ "$RW_CLEANUP_TEST_EFFECT" = failed_before_removal ]; then
        printf '%s\n' "checkout is still attached" >&2
        exit 1
    fi
    "$RW_CLEANUP_REAL_GIT" "$@" || exit $?
    if [ "$RW_CLEANUP_TEST_EFFECT" = foreign_after_removal ]; then
        mv "$RW_CLEANUP_FOREIGN" "$RW_CLEANUP_PATH"
        exit $?
    fi
    mkdir -p "$RW_CLEANUP_PATH/.late" || exit $?
    printf '%s\n' "keep these files" > "$RW_CLEANUP_PATH/.late/note.txt" || exit $?
    if [ "$RW_CLEANUP_TEST_EFFECT" = failed_after_removal ]; then
        printf '%s\n' "Directory not empty" >&2
        exit 1
    fi
    exit 0
fi
if [ "$RW_CLEANUP_TEST_EFFECT" = failed_branch ] && [ "$1" = branch ] && [ "$2" = -D ] && [ "$3" = "$RW_CLEANUP_BRANCH" ]; then
    printf '%s\n' "branch could not be deleted" >&2
    exit 1
fi
exec "$RW_CLEANUP_REAL_GIT" "$@"
`,
                );
                await fsChmod(command, 0o755);
                const env = {
                    PATH: `${commandRoot}${delimiter}${process.env.PATH || ""}`,
                    RW_CLEANUP_REAL_GIT: gitPath,
                    RW_CLEANUP_TEST_EFFECT: effect,
                    RW_CLEANUP_PATH: worktree.path,
                    RW_CLEANUP_BRANCH: worktree.branch,
                    RW_CLEANUP_FOREIGN: foreign,
                };
                const saved = join(savedFiles, ".late", "note.txt");
                const assertCleanupRemainsPending = async () => {
                    const attempt = await findById(projectRoot, "attempt-1");
                    assertEquals(attempt?.publication, publication);
                    assertEquals(attempt?.path, worktree.path);
                    assertEquals(attempt?.branch, worktree.branch);
                    assert((await git(projectRoot, ["branch", "--list", worktree.branch])).includes(worktree.branch));
                };
                if (effect === "failed_before_removal") {
                    await assertRejects(
                        () => runDriver(configPath, undefined, env),
                        Error,
                        "checkout is still attached",
                    );
                    assert((await git(projectRoot, ["worktree", "list", "--porcelain"])).includes(worktree.branch));
                    assertEquals(await fsReadFile(join(worktree.path, "implementation.txt"), "utf8"), "published\n");
                    await assertRejects(() => fsStat(saved), Error, "ENOENT");
                    await assertCleanupRemainsPending();
                    assertEquals(await runDriver(configPath), 0);
                } else if (effect === "failed_branch") {
                    await assertRejects(
                        () => runDriver(configPath, undefined, env),
                        Error,
                        "branch could not be deleted",
                    );
                    assertEquals(await fsReadFile(saved, "utf8"), "keep these files\n");
                    await assertCleanupRemainsPending();
                    assertEquals(await runDriver(configPath), 0);
                    assertEquals(await fsReadFile(saved, "utf8"), "keep these files\n");
                } else if (effect === "foreign_after_removal") {
                    await assertRejects(() => runDriver(configPath, undefined, env), Error, "different Git attachment");
                    await assertCleanupRemainsPending();
                    assertEquals(await git(worktree.path, ["rev-parse", "HEAD"]), foreignHead);
                    assertEquals(await fsReadFile(join(worktree.path, "owner.txt"), "utf8"), "foreign checkout\n");
                    await assertRejects(() => fsStat(savedFiles), Error, "ENOENT");
                    // Remove the test obstruction without deleting the foreign repository.
                    await fsRename(worktree.path, foreign);
                    assertEquals(await runDriver(configPath), 0);
                    assertEquals(await git(foreign, ["rev-parse", "HEAD"]), foreignHead);
                    assertEquals(await fsReadFile(join(foreign, "owner.txt"), "utf8"), "foreign checkout\n");
                } else if (effect === "occupied_saved_files") {
                    await assertRejects(
                        () => runDriver(configPath, undefined, env),
                        Error,
                        "A saved copy already exists",
                    );
                    await assertCleanupRemainsPending();
                    assertEquals(await fsReadFile(join(savedFiles, "first.txt"), "utf8"), "first preserved copy\n");
                    assertEquals(
                        await fsReadFile(join(worktree.path, ".late", "note.txt"), "utf8"),
                        "keep these files\n",
                    );
                    await assertRejects(() => fsStat(saved), Error, "ENOENT");
                    const firstCopy = join(worktreeRoot, "first-copy");
                    await fsRename(savedFiles, firstCopy);
                    assertEquals(await runDriver(configPath), 0);
                    assertEquals(await fsReadFile(join(firstCopy, "first.txt"), "utf8"), "first preserved copy\n");
                    assertEquals(await fsReadFile(saved, "utf8"), "keep these files\n");
                } else {
                    assertEquals(await runDriver(configPath, undefined, env), 0);
                    assertEquals(await fsReadFile(saved, "utf8"), "keep these files\n");
                }
                assertEquals(await findById(projectRoot, "attempt-1"), null);
                await assertRejects(() => fsStat(worktree.path), Error, "ENOENT");
                assertEquals((await git(projectRoot, ["branch", "--list", worktree.branch])).trim(), "");
            } finally {
                await fsRm(projectRoot, { recursive: true }).catch(() => {});
                await fsRm(worktreeRoot, { recursive: true }).catch(() => {});
                await fsRm(commandRoot, { recursive: true }).catch(() => {});
                await fsRm(configPath).catch(() => {});
            }
        },
    );
}

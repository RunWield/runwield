import fs, { chmod, readdir, rename, rmdir, utimes } from "node:fs/promises";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";

import {
    lstat as fsLstat,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    stat as fsStat,
    symlink as fsSymlink,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { basename, dirname, join } from "node:path";
import { checkoutExecutionDocuments } from "@runwield/plans/checkout-execution-documents";
import { stageGitChangesExcludingRuntime } from "@runwield/project-runtime/git-runtime-safety";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { getRunWieldRuntimeDir } from "@runwield/project-runtime/legacy-paths";
import { injectFrontMatter, parsePlanFrontMatter, planDocumentMarkdown } from "@runwield/plans/format";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";

test("restoring from Git requires the selected Plan identity before writing checkout bytes", async () => {
    const plan = injectFrontMatter("# Saved execution Plan\n", { planId: "original-plan", status: "in_progress" });
    const fixture = defineCommittedGitFixture({ "docs/plans/demo.md": plan });
    const executionCwd = await fixture.checkout();
    const path = join(executionCwd, "docs/plans/demo.md");
    try {
        const baselineTree = await git(executionCwd, ["rev-parse", "HEAD^{tree}"]);
        await fsRm(path);
        const request = { executionCwd, planName: "demo", baselineTree };
        const refused = await checkoutExecutionDocuments.restore({ ...request, expectedPlanId: "unrelated-plan" });
        assertEquals(refused.kind, "restore_failed");
        assertEquals(await fsStat(path).catch((error) => error.code), "ENOENT");
        const restored = await checkoutExecutionDocuments.restore({ ...request, expectedPlanId: "original-plan" });
        assertEquals(restored.kind, "restored");
        assertEquals(await fsReadFile(path, "utf8"), planDocumentMarkdown(plan));
    } finally {
        await fsRm(executionCwd, { recursive: true, force: true });
    }
});

test("restoring a legacy ready Plan without a registry binding preserves the absent document", async () => {
    const fixture = defineCommittedGitFixture({
        "docs/plans/demo.md": injectFrontMatter("# Unbound ready Plan", { status: "ready_for_work" }),
    });
    const executionCwd = await fixture.checkout();
    const path = join(executionCwd, "docs/plans/demo.md");
    try {
        const baselineTree = await git(executionCwd, ["rev-parse", "HEAD^{tree}"]);
        await fsRm(path);
        const refused = await checkoutExecutionDocuments.restore({
            executionCwd,
            planName: "demo",
            baselineTree,
            expectedPlanId: "unverified-plan",
        });
        assertEquals(refused.kind, "restore_failed");
        assertEquals(await fsStat(path).catch((error) => error.code), "ENOENT");
    } finally {
        await fsRm(executionCwd, { recursive: true, force: true });
    }
});

async function makeTempProject() {
    const root = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    await fsMkdir(join(root, "docs", "plans"), { recursive: true });
    return root;
}

test("prepareExecutionPlanFile restores absent top-level and nested execution Plans exactly", async () => {
    const projectRoot = await makeTempProject();
    const executionRoot = await makeTempProject();
    const markdown = injectFrontMatter("# Plan\n\nBody", { planId: "plan-1", status: "implemented" });
    await fsWriteFile(join(projectRoot, "docs", "plans", "epic", "child.md"), markdown).catch(async () => {
        await fsMkdir(join(projectRoot, "docs", "plans", "epic"));
        await fsWriteFile(join(projectRoot, "docs", "plans", "epic", "child.md"), markdown);
    });

    await fsRm(join(executionRoot, "docs", "plans"), { recursive: true });
    const result = await checkoutExecutionDocuments.prepare({
        projectRoot,
        executionCwd: executionRoot,
        planName: "epic/child",
    });

    assertEquals(result.kind, "restored");
    assertEquals(result.relativePath, "docs/plans/epic/child.md");
    assertEquals(
        await fsReadFile(join(executionRoot, "docs", "plans", "epic", "child.md"), "utf8"),
        planDocumentMarkdown(markdown),
    );
});

test("prepareExecutionPlanFile fills a missing Plan ID from the primary Plan", async () => {
    const projectRoot = await makeTempProject();
    const executionRoot = await makeTempProject();
    await fsWriteFile(
        join(projectRoot, "docs", "plans", "demo.md"),
        injectFrontMatter("# Canonical", { planId: "plan-1" }),
    );
    const legacy = injectFrontMatter("# Legacy", {});
    await fsWriteFile(join(executionRoot, "docs", "plans", "demo.md"), legacy);

    const result = await checkoutExecutionDocuments.prepare({
        projectRoot,
        executionCwd: executionRoot,
        planName: "demo",
    });

    assertEquals(result.kind, "reconciled");
    const healed = parsePlanFrontMatter(await fsReadFile(join(executionRoot, "docs", "plans", "demo.md"), "utf8"));
    assertEquals(healed.attrs.planId, "plan-1");
    assertEquals(healed.body, "# Legacy");
});

test("prepareExecutionPlanFile reconciles stale execution metadata without replacing its Plan body", async () => {
    const projectRoot = await makeTempProject();
    const executionRoot = await makeTempProject();
    await fsWriteFile(
        join(projectRoot, "docs", "plans", "demo.md"),
        injectFrontMatter("# Canonical body\n\nPrimary checkout prose.", {
            planId: "plan-1",
            classification: "PLANNED_CHANGE",
            status: "ready_for_work",
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
            implementedAt: "2026-01-01T00:00:00.000Z",
            validationCiAttempts: 2,
            validationCheckpoint: {
                version: 1,
                attemptId: "attempt-1",
                generation: "generation-1",
                expectedStatus: "ready_for_work",
                nextPhase: "mechanical",
                state: "paused",
                updatedAt: "2026-01-01T00:00:00.000Z",
            },
        }),
    );
    const executionMarkdown =
        injectFrontMatter("# Worktree body\n\nPreserve this exact prose.", {
            planId: "plan-1",
            classification: "QUICK_FIX",
            status: "approved",
            executionAgent: "frontend-engineer",
            collaborationRecommendation: "pair",
            implementedAt: null,
            validationCiAttempts: 0,
            validationCheckpoint: null,
            summary: "keep-me",
        }) + "\n";
    await fsWriteFile(join(executionRoot, "docs", "plans", "demo.md"), executionMarkdown);

    const result = await checkoutExecutionDocuments.prepare({
        projectRoot,
        executionCwd: executionRoot,
        planName: "demo",
    });

    assertEquals(result.kind, "reconciled");
    const reconciledMarkdown = await fsReadFile(join(executionRoot, "docs", "plans", "demo.md"), "utf8");
    assertEquals(reconciledMarkdown.includes("validationCheckpoint:"), false);
    assertEquals(reconciledMarkdown, planDocumentMarkdown(reconciledMarkdown));
    // Retain the legacy formatter check in the Deno lane; Bun's portable
    // document output is checked above without requiring a second runtime.

    const reconciled = parsePlanFrontMatter(reconciledMarkdown);
    assertEquals(reconciled.attrs.classification, "PLANNED_CHANGE");
    assertEquals(reconciled.attrs.status, "ready_for_work");
    assertEquals(reconciled.attrs.executionAgent, "engineer");
    assertEquals(reconciled.attrs.collaborationRecommendation, "autonomous");
    assertEquals(reconciled.attrs.implementedAt, undefined);
    assertEquals(reconciled.attrs.validationCiAttempts, undefined);
    assertEquals(reconciled.attrs.validationCheckpoint, undefined);
    assertEquals(reconciled.attrs.summary, "");
    assertEquals(reconciled.body, "# Worktree body\n\nPreserve this exact prose.\n");
});

test("prepareExecutionPlanFile heals a diverged Plan ID toward canonical and blocks symlinked parents", async () => {
    const projectRoot = await makeTempProject();
    const executionRoot = await makeTempProject();
    await fsWriteFile(
        join(projectRoot, "docs", "plans", "demo.md"),
        injectFrontMatter("# Canonical", { planId: "plan-1" }),
    );
    // The plan name is the store key, so an execution copy at the same path is this
    // Plan with a twice-minted id, not a different Plan. Blocking here stranded the
    // Plan over Front Matter RunWield owns, so the canonical id wins.
    const diverged = injectFrontMatter("# Worktree body\n\nUser-owned prose survives.", { planId: "plan-2" });
    await fsWriteFile(join(executionRoot, "docs", "plans", "demo.md"), diverged);

    const healed = await checkoutExecutionDocuments.prepare({
        projectRoot,
        executionCwd: executionRoot,
        planName: "demo",
    });
    assertEquals(healed.kind, "reconciled");
    assertEquals(healed.healedPlanId, { from: "plan-2", to: "plan-1" });
    const afterHeal = parsePlanFrontMatter(await fsReadFile(join(executionRoot, "docs", "plans", "demo.md"), "utf8"));
    assertEquals(afterHeal.attrs.planId, "plan-1");
    assertEquals(afterHeal.body, "# Worktree body\n\nUser-owned prose survives.");

    // Healing is one-directional: the canonical Plan is never rewritten from a copy.
    const canonicalAfter = parsePlanFrontMatter(
        await fsReadFile(join(projectRoot, "docs", "plans", "demo.md"), "utf8"),
    );
    assertEquals(canonicalAfter.attrs.planId, "plan-1");

    const linkedRoot = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    await fsRm(join(executionRoot, "docs", "plans", "demo.md"));
    await rmdir(join(executionRoot, "docs", "plans"));
    await fsSymlink(linkedRoot, join(executionRoot, "docs", "plans"));
    const symlink = await checkoutExecutionDocuments.prepare({
        projectRoot,
        executionCwd: executionRoot,
        planName: "demo",
    });
    assertEquals(symlink.kind, "symlink");
});

test("loadCanonicalExecutionPlanSource classifies absent and malformed canonical source", async () => {
    const projectRoot = await makeTempProject();
    const absent = await checkoutExecutionDocuments.inspect(projectRoot, "missing");
    assertEquals(absent.kind, "absent");
    assertStringIncludes(absent.relativePath, "docs/plans/missing.md");

    await fsWriteFile(join(projectRoot, "docs", "plans", "bad.md"), "---\n: bad\n---\n# Bad");
    const malformed = await checkoutExecutionDocuments.inspect(projectRoot, "bad");
    assertEquals(malformed.kind, "malformed");
});

test("prepareExecutionPlanFile classifies canonical symlink and non-regular sources", async () => {
    const projectRoot = await makeTempProject();
    const executionRoot = await makeTempProject();
    const outside = join(await fsMkdtemp(join(tmpdir(), "plan-outside-")), "outside.md");
    await fsWriteFile(outside, "");
    await fsSymlink(outside, join(projectRoot, "docs", "plans", "linked.md"));
    const linked = await checkoutExecutionDocuments.prepare({
        projectRoot,
        executionCwd: executionRoot,
        planName: "linked",
    });
    assertEquals(linked.kind, "symlink");

    await fsMkdir(join(projectRoot, "docs", "plans", "directory.md"));
    const directory = await checkoutExecutionDocuments.prepare({
        projectRoot,
        executionCwd: executionRoot,
        planName: "directory",
    });
    assertEquals(directory.kind, "non_regular");
});

test("loadCanonicalExecutionPlanSource rejects symlinked and non-directory canonical parents", async () => {
    const projectRoot = await makeTempProject();
    const outsidePlans = await makeTempProject();
    await fsWriteFile(
        join(outsidePlans, "docs", "plans", "demo.md"),
        injectFrontMatter("# Outside", { planId: "outside-plan" }),
    );

    await rmdir(join(projectRoot, "docs", "plans"));
    await fsSymlink(join(outsidePlans, "docs", "plans"), join(projectRoot, "docs", "plans"));
    const symlinkedParent = await checkoutExecutionDocuments.inspect(projectRoot, "demo");
    assertEquals(symlinkedParent.kind, "symlink");
    assertEquals(symlinkedParent.relativePath, "docs/plans/demo.md");

    await fsRm(join(projectRoot, "docs", "plans"));
    await fsMkdir(join(projectRoot, "docs", "plans"), { recursive: true });
    await fsWriteFile(join(projectRoot, "docs", "plans", "epic"), "not a directory");
    const nonDirectoryParent = await checkoutExecutionDocuments.inspect(projectRoot, "epic/child");
    assertEquals(nonDirectoryParent.kind, "non_regular");
    assertEquals(nonDirectoryParent.relativePath, "docs/plans/epic/child.md");
});

test("prepareExecutionPlanFile preserves a symlink and blocks", async () => {
    const projectRoot = await makeTempProject();
    const executionRoot = await makeTempProject();
    const canonical = injectFrontMatter("# Canonical", {});
    await fsWriteFile(join(projectRoot, "docs", "plans", "demo.md"), canonical);
    const outside = join(await fsMkdtemp(join(tmpdir(), "plan-outside-")), "outside.md");
    const sentinel = "Existing outside Plan must remain untouched.\n";
    await fsWriteFile(outside, sentinel);
    await fsSymlink(outside, join(executionRoot, "docs", "plans", "demo.md"));

    const result = await checkoutExecutionDocuments.prepare({
        projectRoot,
        executionCwd: executionRoot,
        planName: "demo",
    });

    assertEquals(result.kind, "symlink");
    assertEquals((await fsLstat(join(executionRoot, "docs", "plans", "demo.md"))).isSymbolicLink(), true);
    assertEquals(await fsReadFile(outside, "utf8"), sentinel);
});

test("prepareExecutionPlanFile preserves a non-file path and blocks", async () => {
    const projectRoot = await makeTempProject();
    const executionRoot = await makeTempProject();
    const canonical = injectFrontMatter("# Canonical", {});
    await fsWriteFile(join(projectRoot, "docs", "plans", "demo.md"), canonical);
    await fsRm(join(executionRoot, "docs", "plans", "demo.md")).catch(() => {});
    await fsMkdir(join(executionRoot, "docs", "plans", "demo.md"));

    const result = await checkoutExecutionDocuments.prepare({
        projectRoot,
        executionCwd: executionRoot,
        planName: "demo",
    });

    assertEquals(result.kind, "non_regular");
    assertEquals((await fsStat(join(executionRoot, "docs", "plans", "demo.md"))).isDirectory(), true);
});

test("prepareExecutionPlanFile preserves malformed bytes and blocks", async () => {
    const projectRoot = await makeTempProject();
    const executionRoot = await makeTempProject();
    const canonical = injectFrontMatter("# Canonical", {});
    const malformed = "---\n: bad\n---\n# Bad";
    await fsWriteFile(join(projectRoot, "docs", "plans", "demo.md"), canonical);
    await fsWriteFile(join(executionRoot, "docs", "plans", "demo.md"), malformed);

    const result = await checkoutExecutionDocuments.prepare({
        projectRoot,
        executionCwd: executionRoot,
        planName: "demo",
    });

    assertEquals(result.kind, "malformed");
    assertEquals(await fsReadFile(join(executionRoot, "docs", "plans", "demo.md"), "utf8"), malformed);
});

test("prepareExecutionPlanFile reports restore failure when plans parent cannot be created", async () => {
    const projectRoot = await makeTempProject();
    const executionRoot = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    await fsWriteFile(join(projectRoot, "docs", "plans", "demo.md"), injectFrontMatter("# Canonical", {}));
    await fsMkdir(join(executionRoot, "docs"), { recursive: true });
    await fsWriteFile(join(executionRoot, "docs", "plans"), "not a directory");

    const result = await checkoutExecutionDocuments.prepare({
        projectRoot,
        executionCwd: executionRoot,
        planName: "demo",
    });

    assertEquals(result.kind, "non_regular");
    assertEquals(await fsReadFile(join(executionRoot, "docs", "plans"), "utf8"), "not a directory");
});

test("ensureExecutionPlanFile handles real concurrent publication without overwriting", async () => {
    const projectRoot = await makeTempProject();
    const executionRoot = await makeTempProject();
    const canonicalMarkdown = injectFrontMatter("# Canonical", { planId: "plan-1" });
    await fsWriteFile(join(projectRoot, "docs", "plans", "demo.md"), canonicalMarkdown);
    const source = await checkoutExecutionDocuments.inspect(projectRoot, "demo");
    if (source.kind !== "loaded") throw new Error("source did not load");
    await fsRm(join(executionRoot, "docs", "plans", "demo.md")).catch(() => {});

    const results = await Promise.all([
        checkoutExecutionDocuments.materialize({
            executionCwd: executionRoot,
            planName: "demo",
            canonicalSource: source,
        }),
        checkoutExecutionDocuments.materialize({
            executionCwd: executionRoot,
            planName: "demo",
            canonicalSource: source,
        }),
    ]);

    assertEquals(
        results.every((result) => result.kind === "restored" || result.kind === "present"),
        true,
        JSON.stringify(results),
    );
    assertEquals(
        results.some((result) => result.kind === "restored"),
        true,
    );
    assertEquals(
        await fsReadFile(join(executionRoot, "docs", "plans", "demo.md"), "utf8"),
        planDocumentMarkdown(canonicalMarkdown),
    );
});

for (const change of ["none", "mode", "inode", "contents"] as const) {
    const description =
        change === "none" ? "accept the published file" : `reject a concurrent change to the file's ${change}`;
    test(`execution Plan readers ${description} while its staging link is removed`, { timeout: 10000 }, async () => {
        if (process.platform === "win32") return;
        await withProcessGlobalTestLock(async () => {
            const executionCwd = await makeTempProject();
            const target = join(executionCwd, "docs", "plans", "demo.md");
            const markdown = planDocumentMarkdown(injectFrontMatter("# Canonical", { planId: "plan-1" }));
            const edited = markdown.replace("# Canonical", "# User edit");
            const request = {
                executionCwd,
                planName: "demo",
                canonicalSource: { markdown, attrs: parsePlanFrontMatter(markdown).attrs },
            };
            const linked = Promise.withResolvers<void>();
            const cleanUp = Promise.withResolvers<void>();
            const open = fs.open;
            const modifiedAt = Math.ceil(Date.now() / 1000) + 60;
            let openingReader = true;
            let writer: ReturnType<typeof checkoutExecutionDocuments.materialize> | undefined;

            try {
                fs.open = async (...args: Parameters<typeof fs.open>) => {
                    const path = String(args[0]);
                    if (path === dirname(target)) {
                        linked.resolve();
                        await cleanUp.promise;
                    }
                    if (path === target && openingReader) {
                        openingReader = false;
                        cleanUp.resolve();
                        await writer;
                        if (change === "mode") await chmod(target, 0o700);
                        if (change === "inode") {
                            const replacement = join(dirname(target), "replacement.md");
                            await fsWriteFile(replacement, markdown, { mode: 0o600 });
                            await utimes(replacement, modifiedAt, modifiedAt);
                            await rename(replacement, target);
                        }
                        if (change === "contents") {
                            await fsWriteFile(target, edited);
                            // Match the original size and mtime to exercise the exact-byte check.
                            await utimes(target, modifiedAt, modifiedAt);
                        }
                    }
                    return open(...args);
                };
                writer = checkoutExecutionDocuments.materialize(request);
                await Promise.race([writer, linked.promise]);
                await utimes(target, modifiedAt, modifiedAt);
                const published = await fsStat(target, { bigint: true });
                assertEquals(published.nlink, 2n);
                const reader = await checkoutExecutionDocuments.materialize(request);
                assertEquals(openingReader, false);
                assertEquals(reader.kind, change === "none" ? "present" : "unreadable", JSON.stringify(reader));
                if (change !== "none") assertStringIncludes(reader.reason ?? "", "file changed during inspection");
                const result = await writer;
                assertEquals(result.kind, "restored", JSON.stringify(result));
                const current = await fsStat(target, { bigint: true });
                assertEquals(current.nlink, 1n);
                assertEquals(current.mtimeNs, published.mtimeNs);
                assertEquals(current.size, published.size);
                assertEquals(current.ino === published.ino, change !== "inode");
                assertEquals(current.mode & 0o777n, change === "mode" ? 0o700n : published.mode & 0o777n);
                assertEquals(await fsReadFile(target, "utf8"), change === "contents" ? edited : markdown);
            } finally {
                cleanUp.resolve();
                await writer;
                fs.open = open;
                await fsRm(executionCwd, { recursive: true, force: true });
            }
        });
    });
}

test("ensureExecutionPlanFile keeps a concurrent body while fixing owned metadata", async () => {
    const projectRoot = await makeTempProject();
    const executionRoot = await makeTempProject();
    const canonicalMarkdown = injectFrontMatter("# Canonical", { planId: "plan-1", status: "implemented" });
    await fsWriteFile(join(projectRoot, "docs", "plans", "demo.md"), canonicalMarkdown);
    const source = await checkoutExecutionDocuments.inspect(projectRoot, "demo");
    if (source.kind !== "loaded") throw new Error("source did not load");
    const concurrent = injectFrontMatter("# Concurrent", { planId: "plan-1", status: "approved" });
    const target = join(executionRoot, "docs", "plans", "demo.md");
    await fsWriteFile(target, concurrent);
    if (process.platform !== "win32") await chmod(target, 0o600);

    const result = await checkoutExecutionDocuments.materialize({
        executionCwd: executionRoot,
        planName: "demo",
        canonicalSource: source,
    });

    assertEquals(result.kind, "reconciled");
    const resultPlan = parsePlanFrontMatter(await fsReadFile(join(executionRoot, "docs", "plans", "demo.md"), "utf8"));
    assertEquals(resultPlan.body, "# Concurrent");
    assertEquals(resultPlan.attrs.planId, "plan-1");
    assertEquals(resultPlan.attrs.status, "implemented");
    if (process.platform !== "win32") assertEquals((await fsStat(target)).mode & 0o777, 0o600);
    const entries = [];
    for await (const entry of await readdir(join(executionRoot, "docs", "plans"), { withFileTypes: true })) {
        entries.push(entry.name);
    }
    assertEquals(
        entries.some((name) => name.startsWith(".rw-plan-")),
        false,
    );
});

test("ensureExecutionPlanFile materializes the complete latest Plan before execution starts", async () => {
    const projectRoot = await makeTempProject();
    const executionRoot = await makeTempProject();
    const canonicalMarkdown = injectFrontMatter("# Latest Plan", {
        planId: "plan-1",
        status: "ready_for_work",
        summary: "latest definition",
    });
    const oldMarkdown = injectFrontMatter("# Old Plan", {
        planId: "plan-1",
        status: "draft",
        summary: "stale definition",
    });
    await fsWriteFile(join(projectRoot, "docs", "plans", "demo.md"), canonicalMarkdown);
    const target = join(executionRoot, "docs", "plans", "demo.md");
    await fsWriteFile(target, oldMarkdown);
    if (process.platform !== "win32") await chmod(target, 0o600);
    const source = await checkoutExecutionDocuments.inspect(projectRoot, "demo");
    if (source.kind !== "loaded") throw new Error("source did not load");

    const result = await checkoutExecutionDocuments.materialize({
        executionCwd: executionRoot,
        planName: "demo",
        canonicalSource: source,
        replaceFromCanonical: true,
    });

    assertEquals(result.kind, "reconciled");
    if (process.platform !== "win32") assertEquals((await fsStat(target)).mode & 0o777, 0o600);
    assertEquals(
        await fsReadFile(join(executionRoot, "docs", "plans", "demo.md"), "utf8"),
        planDocumentMarkdown(canonicalMarkdown),
    );
});

for (const existing of [true, false]) {
    test(`checked Plan materialization protects an ${existing ? "existing" : "initially absent"} path from a concurrent replacement`, async () => {
        await withProcessGlobalTestLock(async () => {
            const executionRoot = await makeTempProject();
            const target = join(executionRoot, "docs", "plans", "demo.md");
            const original = injectFrontMatter("# Existing Plan", { planId: "one", status: "draft" });
            const canonical = injectFrontMatter("# Approved Plan", { planId: "one", status: "ready_for_work" });
            if (existing) await fsWriteFile(target, original, { mode: 0o600 });

            const originalOpen = fs.open;
            const previousMask = process.platform === "win32" ? undefined : process.umask(0o022);
            let introduced = false;
            try {
                Object.defineProperty(fs, "open", {
                    value: async (...args: Parameters<typeof fs.open>) => {
                        const handle = await originalOpen(...args);
                        const path = String(args[0]);
                        const intercept = existing
                            ? dirname(path) === dirname(target) && basename(path).startsWith(".demo.md.")
                            : path.startsWith(join(dirname(target), ".rw-stage-")) &&
                              basename(path).startsWith(".rw-create-");
                        if (!intercept) return handle;
                        const staging = await handle.stat();
                        assertEquals(staging.size, 0);
                        if (process.platform !== "win32") assertEquals(staging.mode & 0o777, 0o600);
                        if (existing) await rename(target, join(dirname(target), "original.md"));
                        // Even the same revision can belong to a different file identity.
                        await fsWriteFile(target, original, { mode: 0o640 });
                        introduced = true;
                        return handle;
                    },
                });
                const result = await checkoutExecutionDocuments.materialize({
                    executionCwd: executionRoot,
                    planName: "demo",
                    canonicalSource: { markdown: canonical, attrs: parsePlanFrontMatter(canonical).attrs },
                    replaceFromCanonical: true,
                    reconcileFromCanonical: false,
                });
                assertEquals(introduced, true);
                assertEquals(result.kind, "restore_failed");
                assertEquals(await fsReadFile(target, "utf8"), original);
                if (process.platform !== "win32") assertEquals((await fsStat(target)).mode & 0o777, 0o640);
            } finally {
                fs.open = originalOpen;
                if (previousMask !== undefined) process.umask(previousMask);
                await fsRm(executionRoot, { recursive: true, force: true });
            }
        });
    });
}

for (const ownedStaging of [true, false]) {
    test(
        `retry after process death keeps ${ownedStaging ? "adopted home" : "destination-volume"} staging out of the Git candidate`,
        { timeout: 10000 },
        async () => {
            const fixture = defineCommittedGitFixture({ "README.md": "# Execution fixture\n" });
            const executionCwd = await fixture.checkout();
            const target = join(executionCwd, "docs", "plans", "demo.md");
            const unrelated = join(dirname(target), ".rw-create-user-notes.tmp");
            const canonical = planDocumentMarkdown(injectFrontMatter("# Plan to restore", { planId: "demo" }));
            const orphanBytes = "# Interrupted Plan bytes must remain private\n";
            const request = {
                executionCwd,
                planName: "demo",
                canonicalSource: { markdown: canonical, attrs: parsePlanFrontMatter(canonical).attrs },
            };
            try {
                await fsMkdir(dirname(target), { recursive: true });
                const internal = join(executionCwd, ".wld", "internal");
                const obsolete = join(getRunWieldRuntimeDir(executionCwd), "internal");
                let stagedPrefix = join(dirname(target), ".rw-stage-");
                if (ownedStaging) {
                    await fsMkdir(obsolete, { recursive: true });
                    await fsWriteFile(join(obsolete, "retained"), "Legacy runtime evidence\n");
                    const layout = await enterProjectRuntime(executionCwd);
                    await git(executionCwd, ["add", ".gitignore"]);
                    await git(executionCwd, ["commit", "-m", "Adopt runtime"]);
                    stagedPrefix = join(layout.selected.internalRoot, "plan-creation");
                    assertEquals(await fsLstat(obsolete).catch((error) => error.code), "ENOENT");
                } else {
                    await fsWriteFile(join(executionCwd, ".wld"), "A user file\n");
                }
                const orphans: Array<{ staged: string; bytes: string }> = [];
                for (const bytes of ownedStaging ? [orphanBytes] : ["", orphanBytes]) {
                    const child = Bun.spawn(
                        [
                            process.execPath,
                            "-e",
                            `import fs from "node:fs/promises";
                        import { basename } from "node:path";
                        import { checkoutExecutionDocuments } from "@runwield/plans/checkout-execution-documents";
                        const open = fs.open;
                        fs.open = async (...args) => {
                            const handle = await open(...args);
                            const name = basename(String(args[0]));
                            if (name.startsWith(".rw-create-") || (name === ".gitignore" && ${bytes === ""})) {
                                if (${bytes !== ""}) {
                                    await handle.writeFile(${JSON.stringify(bytes)});
                                    await handle.sync();
                                }
                                console.log(JSON.stringify(String(args[0])));
                                await new Promise(() => setInterval(() => {}, 1000));
                            }
                            return handle;
                        };
                        await checkoutExecutionDocuments.materialize(${JSON.stringify(request)});`,
                        ],
                        { stdout: "pipe", stderr: "pipe" },
                    );
                    let staged: string;
                    try {
                        const reader = child.stdout.getReader();
                        const output = await reader.read();
                        if (output.done) throw new Error(await new Response(child.stderr).text());
                        staged = JSON.parse(new TextDecoder().decode(output.value));
                        assertEquals(await fsLstat(target).catch((error) => error.code), "ENOENT");
                    } finally {
                        child.kill("SIGKILL");
                        await child.exited;
                    }
                    assertEquals(staged.startsWith(stagedPrefix), true);
                    if (ownedStaging) assertEquals(await fsLstat(internal).catch((error) => error.code), "ENOENT");
                    if (!ownedStaging) assertEquals(basename(dirname(staged)), ".git");
                    assertEquals(await fsReadFile(staged, "utf8"), bytes);
                    orphans.push({ staged, bytes });
                }
                await fsWriteFile(unrelated, "A legitimate user note\n");
                assertEquals((await checkoutExecutionDocuments.materialize(request)).kind, "restored");
                assertEquals(await fsReadFile(target, "utf8"), canonical);

                await stageGitChangesExcludingRuntime(executionCwd);
                const tree = (await git(executionCwd, ["write-tree"])).trim();
                const paths = await git(executionCwd, ["ls-tree", "-r", "--name-only", tree]);
                assertStringIncludes(paths, "docs/plans/demo.md");
                assertStringIncludes(paths, "docs/plans/.rw-create-user-notes.tmp");
                assertEquals(paths.includes(".rw-stage-"), false);
                assertEquals(paths.includes(".wld/internal"), false);
                assertEquals(await fsReadFile(unrelated, "utf8"), "A legitimate user note\n");
                for (const { staged, bytes } of orphans) assertEquals(await fsReadFile(staged, "utf8"), bytes);
                if (ownedStaging) {
                    assertEquals(await fsLstat(internal).catch((error) => error.code), "ENOENT");
                    assertEquals(await fsLstat(obsolete).catch((error) => error.code), "ENOENT");
                } else {
                    assertEquals(await fsReadFile(join(executionCwd, ".wld"), "utf8"), "A user file\n");
                }
            } finally {
                await fsRm(executionCwd, { recursive: true, force: true });
            }
        },
    );
}

function replaceUnicodeMarkerWithWindowsQuote(markdown: string) {
    const [prefix, suffix] = markdown.split("\uFFFD");
    return Buffer.concat([Buffer.from(prefix), Buffer.from([0x93]), Buffer.from(suffix)]);
}

test("checked execution Plan reads refuse malformed UTF-8 and retain a valid BOM", async () => {
    const projectRoot = await makeTempProject();
    const executionCwd = await makeTempProject();
    const target = join(executionCwd, "docs", "plans", "demo.md");
    const canonical = join(projectRoot, "docs", "plans", "demo.md");
    const attrs = { planId: "one", status: "ready_for_work" as const };
    const markdown = `\uFEFF${planDocumentMarkdown(injectFrontMatter("# Plan with \uFFFD prose\n", attrs))}`;
    const original = replaceUnicodeMarkerWithWindowsQuote(markdown);
    try {
        await fsWriteFile(canonical, markdown);
        await fsWriteFile(target, original);
        const inspected = await checkoutExecutionDocuments.inspect(projectRoot, "demo");
        assertEquals(inspected.kind, "loaded");
        if (inspected.kind !== "loaded") throw new Error("Canonical Plan is unavailable.");
        assertEquals(inspected.markdown, markdown);

        for (const replaceFromCanonical of [true, false]) {
            const result = await checkoutExecutionDocuments.materialize({
                executionCwd,
                planName: "demo",
                canonicalSource: inspected,
                replaceFromCanonical,
            });
            assertEquals(result.kind, "unreadable");
            assertEquals(await fsReadFile(target), original);
        }
        await fsWriteFile(canonical, original);
        assertEquals((await checkoutExecutionDocuments.inspect(projectRoot, "demo")).kind, "unreadable");
        assertEquals(await fsReadFile(canonical), original);

        await fsWriteFile(target, markdown.replace("ready_for_work", "draft"));
        const reconciled = await checkoutExecutionDocuments.materialize({
            executionCwd,
            planName: "demo",
            canonicalSource: inspected,
            replaceFromCanonical: false,
        });
        assertEquals(reconciled.kind, "reconciled");
        const result = await fsReadFile(target);
        assertEquals([...result.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
        assertEquals(parsePlanFrontMatter(result.toString("utf8")).body, "# Plan with \uFFFD prose\n");
    } finally {
        await fsRm(projectRoot, { recursive: true, force: true });
        await fsRm(executionCwd, { recursive: true, force: true });
    }
});

for (const replaceFromCanonical of [true, false]) {
    for (const winner of ["regular", "invalid-utf8", "symlink-file", "symlink-parent"] as const) {
        test(
            `execution Plan ${replaceFromCanonical ? "materialization" : "reconciliation"} checks a concurrent ${winner} winner`,
            {
                skip: winner.startsWith("symlink") && process.platform === "win32",
            },
            async () => {
                await withProcessGlobalTestLock(async () => {
                    const root = await makeTempProject();
                    const originalOpen = fs.open;
                    const directory = join(root, "docs", "plans");
                    const target = join(directory, "demo.md");
                    const outside = await fsMkdtemp(join(tmpdir(), "concurrent-plan-"));
                    const old = planDocumentMarkdown(
                        injectFrontMatter("# Old Plan", { planId: "one", status: "draft" }),
                    );
                    const saved = planDocumentMarkdown(
                        injectFrontMatter("# Saved Plan has \uFFFD prose", { planId: "one", status: "ready_for_work" }),
                    );
                    const competing = replaceFromCanonical
                        ? saved
                        : saved.replace("# Saved Plan has", "# Keep the competing writer's");
                    const winnerBytes =
                        winner === "invalid-utf8"
                            ? replaceUnicodeMarkerWithWindowsQuote(competing)
                            : Buffer.from(competing);
                    const foreign = join(outside, "demo.md");
                    let introduced = false;
                    try {
                        await fsWriteFile(target, old);
                        await fsWriteFile(foreign, competing);
                        Object.defineProperty(fs, "open", {
                            value: async (...args: Parameters<typeof fs.open>) => {
                                const handle = await originalOpen(...args);
                                const path = String(args[0]);
                                if (
                                    !introduced &&
                                    dirname(path) === directory &&
                                    basename(path).startsWith(".demo.md.")
                                ) {
                                    introduced = true;
                                    if (winner === "symlink-parent") {
                                        await rename(directory, join(root, "original-plans"));
                                        await fsSymlink(outside, directory, "dir");
                                    } else {
                                        await rename(target, join(directory, "original.md"));
                                        if (winner === "symlink-file") await fsSymlink(foreign, target, "file");
                                        else await fsWriteFile(target, winnerBytes);
                                    }
                                }
                                return handle;
                            },
                        });
                        const result = await checkoutExecutionDocuments.materialize({
                            executionCwd: root,
                            planName: "demo",
                            canonicalSource: { markdown: saved, attrs: parsePlanFrontMatter(saved).attrs },
                            replaceFromCanonical,
                        });
                        assertEquals(introduced, true);
                        assertEquals(result.kind, winner === "regular" ? "present" : "restore_failed");
                        assertEquals(await fsReadFile(foreign, "utf8"), competing);
                        if (winner === "symlink-parent") {
                            assertEquals((await fsLstat(directory)).isSymbolicLink(), true);
                            assertEquals(await fsReadFile(join(root, "original-plans", "demo.md"), "utf8"), old);
                        } else {
                            assertEquals((await fsLstat(target)).isSymbolicLink(), winner === "symlink-file");
                            assertEquals(await fsReadFile(join(directory, "original.md"), "utf8"), old);
                            if (!winner.startsWith("symlink")) assertEquals(await fsReadFile(target), winnerBytes);
                        }
                    } finally {
                        fs.open = originalOpen;
                        await fsRm(root, { recursive: true, force: true });
                        await fsRm(outside, { recursive: true, force: true });
                    }
                });
            },
        );
    }
}

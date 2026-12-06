import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutExecutionDocuments } from "@runwield/plans/checkout-execution-documents";
import { seedPlanState, seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { runtimeSourceArgs } from "../../../src/testing/runtime-source-args.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { getCwd } from "../../../src/constants.ts";
import { test } from "node:test";
import {
    chmod as fsChmod,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rename as fsRename,
    rm as fsRm,
    stat as fsStat,
    symlink as fsSymlink,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { basename, dirname, join } from "node:path";

import { defineGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { createTestWorktreeAttempt } from "../../../src/shared/worktree-test-helpers.ts";
import {
    checkpointExecutionWorktree,
    findById,
    retirePublicationForRevalidation,
    updatePublication,
} from "@runwield/project-runtime/test-fixtures";
import { openPublication } from "@runwield/workflow/publication-runtime";
import { candidateIdentity } from "@runwield/workflow/decisions";
import { getWorktreeReviewDiff } from "@runwield/project-runtime/git-snapshot";
import { HostedSession } from "@runwield/session-runtime/host";
import { createPlanDeviationTool } from "@runwield/session-runtime/host/native-tools/plan-deviation";
import { assertPreMergeCandidateUnchanged } from "@runwield/project-runtime/test-fixtures";
import { makeValidationCheckpoint } from "@runwield/workflow/state";
import { makeRecordedSession, makeUi, NO_ISOLATED_AGENT_PORT, runValidationPhase } from "./validation-test-helpers.ts";

const repository = defineGitFixture(async (root) => {
    return await withRetainedPlanFixture(root, async () => {
        await seedPlan(root, "rewrite", "# Rewrite recovery\n", {
            planId: "rewrite-plan",
            classification: "PLANNED_CHANGE",
            status: "reviewed",
            targetBranch: "main",
            humanReviewMode: "always",
            humanReviewDecision: "approved",
        });
        const path = join(root, "docs/plans/rewrite.md");
        await fsWriteFile(
            path,
            (await fsReadFile(path, "utf8")).replace("\n---\n", "\nexternalTicket: 9007199254740992\n---\n"),
        );
        await git(root, ["add", "."]);
        await git(root, ["commit", "-m", "Plan"]);
    });
});

async function fixture(epicChild = false, recordingWait = false, extension?: string) {
    const projectRoot = await repository.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        if (epicChild) {
            await seedPlan(projectRoot, "epic", "# Epic\n\n## Objective\n\nShip all outcomes.\n", {
                classification: "PROJECT",
                planId: "revalidation-epic",
            });
            const child = (await checkoutPlanDocuments.open(projectRoot).load("rewrite"))!;
            await seedPlan(
                projectRoot,
                "rewrite",
                child.markdown,
                { parentPlan: "epic" },
                { expectedRevision: child.revision },
            );
            await git(projectRoot, ["add", "."]);
            await git(projectRoot, ["commit", "-m", "Epic family"]);
        }
        const worktreeRoot = await fsMkdtemp(join(tmpdir(), "publication-revalidation-"));
        const entry = await createTestWorktreeAttempt({
            projectRoot,
            worktreeRoot,
            planName: "rewrite",
            planId: "rewrite-plan",
        });
        if (extension) {
            const path = join(entry.path, "docs/plans/rewrite.md");
            const markdown = await fsReadFile(path, "utf8");
            await fsWriteFile(path, markdown.replace("\n---\n", `\nextensionValue: ${extension}\n---\n`));
        }
        await fsWriteFile(join(entry.path, "feature.txt"), "validated implementation\n");
        await git(entry.path, ["add", "."]);
        await git(entry.path, ["commit", "-m", "Implement"]);
        const validatedCommit = await git(entry.path, ["rev-parse", "HEAD"]);
        const plan = await checkoutPlanDocuments.open(entry.path).load(entry.planName);
        assert(plan);
        await seedPlanState(
            entry.path,
            entry.planName,
            {
                status: "validated",
                validatedCommit,
                targetBranch: "main",
            },
            {},
            { expectedRevision: plan.revision },
        );
        const publication = openPublication(projectRoot);
        const started = await publication.attempt(entry.id).start({
            planName: entry.planName,
            targetBranch: "main",
            executionBranch: entry.branch,
            executionCwd: entry.path,
            validatedCommit,
            targetHeadAtSeal: entry.baseCommit,
        });
        const planPaths = ["docs/plans/rewrite.md"];
        const { executionCommit } = await checkpointExecutionWorktree({
            worktreePath: entry.path,
            branch: entry.branch,
            planName: entry.planName,
            publicationAttemptId: started.attemptId,
            publicationPlanPaths: planPaths,
        });
        const attempt = recordingWait
            ? started
            : await publication.resume(started).advance("artifacts_committed", {
                  artifactCommit: executionCommit,
                  planPaths,
              });
        await fsMkdir(attempt.publicationRoot, { recursive: true });
        await fsWriteFile(join(attempt.publicationRoot, "repair.txt"), "preserve unfinished repair\n");
        return {
            projectRoot,
            entry,
            attempt,
            async rewrite() {
                await git(entry.path, ["commit", "--amend", "-m", "Rewritten artifacts"]);
            },
            async cleanup() {
                await fsRm(worktreeRoot, { recursive: true });
                await fsRm(projectRoot, { recursive: true });
            },
        };
    });
}

test("rewritten publication preserves files and starts fresh validation instead of repeating stale delivery", async () => {
    const f = await fixture();
    return await withRetainedPlanFixture(f.projectRoot, async () => {
        try {
            await f.rewrite();
            await fsWriteFile(join(f.entry.path, ".gitignore"), "new-rule\n");
            await git(f.entry.path, ["add", ".gitignore"]);
            await git(f.entry.path, ["commit", "-m", "Ignore policy"]);
            await fsWriteFile(join(f.entry.path, "staged.txt"), "staged work\n");
            await git(f.entry.path, ["add", "staged.txt"]);
            await fsWriteFile(join(f.entry.path, "untracked.txt"), "untracked work\n");
            const head = await git(f.entry.path, ["rev-parse", "HEAD"]);
            const index = await git(f.entry.path, ["diff", "--cached"]);
            const target = await git(f.projectRoot, ["rev-parse", "main"]);
            const archive = await openPublication(f.projectRoot).revalidate(f.entry.planName);
            assert(archive);
            assertEquals(await git(f.entry.path, ["rev-parse", "HEAD"]), head);
            assertEquals(await git(f.entry.path, ["diff", "--cached"]), index);
            assertEquals(await git(f.projectRoot, ["rev-parse", "main"]), target);
            assertEquals(await fsReadFile(join(f.entry.path, "untracked.txt"), "utf8"), "untracked work\n");
            assertEquals(
                await fsReadFile(join(archive, "checkout/repair.txt"), "utf8"),
                "preserve unfinished repair\n",
            );
            assertStringIncludes(
                await fsReadFile(join(archive, "publication.json"), "utf8"),
                f.attempt.artifactCommit!,
            );
            const plan = await checkoutPlanDocuments.open(f.entry.path).load(f.entry.planName);
            assertEquals(plan?.attrs.status, "implemented");
            assertEquals(plan?.attrs.validatedCommit, undefined);
            assertEquals(plan?.attrs.humanReviewDecision, null);
            assertEquals((await findById(f.projectRoot, f.entry.id))?.publication, undefined);
            assertEquals(await openPublication(f.projectRoot).revalidate(f.entry.planName), null);
        } finally {
            await f.cleanup();
        }
    });
});

test("unchanged publication and harmless empty commits keep their validation", async () => {
    const f = await fixture();
    return await withRetainedPlanFixture(f.projectRoot, async () => {
        try {
            await git(f.entry.path, ["commit", "--allow-empty", "-m", "Empty"]);
            assertEquals(await openPublication(f.projectRoot).revalidate(f.entry.planName), null);
            assertEquals((await findById(f.projectRoot, f.entry.id))?.publication, f.attempt);
        } finally {
            await f.cleanup();
        }
    });
});

test(
    "publication recovery uses one Plan lock spelling for aliased execution paths",
    {
        skip: process.platform === "win32",
    },
    async () => {
        const f = await fixture();
        return await withRetainedPlanFixture(f.projectRoot, async () => {
            try {
                const parentAlias = join(dirname(f.entry.path), "parent-alias");
                await fsSymlink(dirname(f.entry.path), parentAlias, "dir");
                const alias = join(parentAlias, basename(f.entry.path));
                const attempt = { ...f.attempt, executionCwd: alias, revision: f.attempt.revision + 1 };
                await updatePublication(f.projectRoot, f.entry.id, f.attempt.revision, attempt);
                assertEquals(await openPublication(f.projectRoot).revalidate(f.entry.planName), null);
                assertEquals((await findById(f.projectRoot, f.entry.id))?.publication, attempt);
                await fsWriteFile(join(alias, "feature.txt"), "changed implementation\n");
                assert(await openPublication(f.projectRoot).revalidate(f.entry.planName));
                assertEquals(
                    (await checkoutPlanDocuments.open(alias).load(f.entry.planName))?.attrs.status,
                    "implemented",
                );
            } finally {
                await f.cleanup();
            }
        });
    },
);

for (const change of ["recorded lifecycle", "extension", "large numeric extension", "body", "staged body"]) {
    test(`Recorder wait checks exact retained Plan content: ${change}`, async () => {
        const precision = "[2026-12-04T12:00:00.123456Z, 1.00000000000000001]";
        const f = await fixture(false, true, change === "recorded lifecycle" ? precision : undefined);
        return await withRetainedPlanFixture(f.projectRoot, async () => {
            try {
                const path = join(f.entry.path, "docs/plans/rewrite.md");
                const before = await fsReadFile(path, "utf8");
                if (change === "extension")
                    await fsWriteFile(
                        path,
                        before.replace("\n---\n", "\ncompatibilityExtension: {enabled: true}\n---\n"),
                    );
                if (change === "large numeric extension")
                    await fsWriteFile(path, before.replace("9007199254740992", "9007199254740993"));
                if (change === "body" || change === "staged body")
                    await fsWriteFile(path, before + "\nA new requirement.\n");
                if (change === "staged body") {
                    await git(f.entry.path, ["add", "docs/plans/rewrite.md"]);
                    await fsWriteFile(path, before);
                }
                const index = await git(f.entry.path, ["write-tree"]);
                const head = await git(f.entry.path, ["rev-parse", "HEAD"]);
                const archived = await openPublication(f.projectRoot).revalidate(f.entry.planName);
                if (change === "recorded lifecycle") {
                    assertEquals(archived, null);
                    assertStringIncludes(await fsReadFile(path, "utf8"), `extensionValue: ${precision}\n`);
                    const sealed = await git(f.entry.path, [
                        "show",
                        `${f.attempt.validatedCommit}:docs/plans/rewrite.md`,
                    ]);
                    assertStringIncludes(sealed, `extensionValue: ${precision}\n`);
                    assert(sealed !== before.trimEnd());
                } else {
                    assert(archived);
                    assertStringIncludes(
                        change === "staged body"
                            ? await git(f.entry.path, ["show", ":docs/plans/rewrite.md"])
                            : await fsReadFile(path, "utf8"),
                        change === "extension"
                            ? "compatibilityExtension: {enabled: true}"
                            : change === "large numeric extension"
                              ? "externalTicket: 9007199254740993"
                              : "A new requirement.",
                    );
                }
                assertEquals(await git(f.entry.path, ["rev-parse", "HEAD"]), head);
                assertEquals(await git(f.entry.path, ["write-tree"]), index);
            } finally {
                await f.cleanup();
            }
        });
    });
}

for (const [name, original, changed] of [
    ["collection tag", "!!set {reviewed: null}", "{reviewed: null}"],
    ["boolean mapping key", "{true: 3}", '{"true": 3}'],
    ["large numeric mapping key", "{9007199254740992: 3}", "{9007199254740993: 3}"],
    ["fractional timestamp", "2026-12-04T12:00:00.123456Z", "2026-12-04T12:00:00.123457Z"],
    ["high precision float", "1.00000000000000001", "1.00000000000000002"],
]) {
    test(`Recorder wait preserves a user edit to a retained Plan ${name}`, async () => {
        const f = await fixture(false, true, original);
        return await withRetainedPlanFixture(f.projectRoot, async () => {
            try {
                const relativePath = "docs/plans/rewrite.md";
                const path = join(f.entry.path, relativePath);
                const before = await fsReadFile(path, "utf8");
                const sealed = await git(f.entry.path, ["show", `${f.attempt.validatedCommit}:${relativePath}`]);
                assertStringIncludes(sealed, `extensionValue: ${original}`);
                assertStringIncludes(before, `extensionValue: ${original}`);
                await fsWriteFile(path, before.replace(original, changed));
                const head = await git(f.entry.path, ["rev-parse", "HEAD"]);
                const index = await git(f.entry.path, ["write-tree"]);
                const target = await git(f.projectRoot, ["rev-parse", "main"]);
                assert(await openPublication(f.projectRoot).revalidate(f.entry.planName));
                assertStringIncludes(await fsReadFile(path, "utf8"), `extensionValue: ${changed}\n`);
                assertEquals(await git(f.entry.path, ["rev-parse", "HEAD"]), head);
                assertEquals(await git(f.entry.path, ["write-tree"]), index);
                assertEquals(await git(f.projectRoot, ["rev-parse", "main"]), target);
                assertEquals(await git(f.entry.path, ["show", `${f.attempt.validatedCommit}:${relativePath}`]), sealed);
            } finally {
                await f.cleanup();
            }
        });
    });
}

for (const change of ["committed", "staged", "unstaged", "unstaged with core.filemode disabled"]) {
    test(
        `Recorder wait follows Git's executable-bit evidence for a ${change} change`,
        { skip: process.platform === "win32" },
        async () => {
            const f = await fixture(false, true);
            return await withRetainedPlanFixture(f.projectRoot, async () => {
                try {
                    const path = "docs/plans/rewrite.md";
                    const file = join(f.entry.path, path);
                    const evidence = {
                        projectRoot: f.projectRoot,
                        executionCwd: f.entry.path,
                        executionBranch: f.entry.branch,
                        sealedExecutionCommit: f.attempt.validatedCommit,
                    };
                    assert(await checkoutExecutionDocuments.matchesSealedRecordingEvidence(evidence, path));
                    const ignored = change === "unstaged with core.filemode disabled";
                    await git(f.entry.path, ["config", "core.filemode", change === "unstaged" ? "true" : "false"]);
                    if (change === "committed" || change === "staged") {
                        await git(f.entry.path, ["update-index", "--chmod=+x", path]);
                        if (change === "committed") await git(f.entry.path, ["commit", "-m", "Make Plan executable"]);
                    } else {
                        await fsChmod(file, 0o755);
                    }
                    assertEquals(
                        await checkoutExecutionDocuments.matchesSealedRecordingEvidence(evidence, path),
                        ignored,
                    );
                    if (ignored) {
                        assertEquals(await git(f.entry.path, ["status", "--porcelain", "--", path]), "");
                    }
                    const mode = (await fsStat(file)).mode;
                    const head = await git(f.entry.path, ["rev-parse", "HEAD"]);
                    const index = await git(f.entry.path, ["write-tree"]);
                    const revalidation = await openPublication(f.projectRoot).revalidate(f.entry.planName);
                    if (ignored) assertEquals(revalidation, null);
                    else assert(revalidation);
                    assertEquals((await fsStat(file)).mode, mode);
                    assertEquals(await git(f.entry.path, ["rev-parse", "HEAD"]), head);
                    assertEquals(await git(f.entry.path, ["write-tree"]), index);
                } finally {
                    await f.cleanup();
                }
            });
        },
    );
}

test(
    "Recorder wait respects Git's ignored modes on unrelated files",
    { skip: process.platform === "win32" },
    async () => {
        const f = await fixture(false, true);
        return await withRetainedPlanFixture(f.projectRoot, async () => {
            try {
                const file = join(f.entry.path, "feature.txt");
                await git(f.entry.path, ["config", "core.filemode", "false"]);
                await fsChmod(file, 0o755);
                assertEquals(await git(f.entry.path, ["status", "--porcelain", "--", "feature.txt"]), "");
                assertEquals(await openPublication(f.projectRoot).revalidate(f.entry.planName), null);
                assertEquals(await openPublication(f.projectRoot).revalidate(f.entry.planName), null);
                assertEquals((await fsStat(file)).mode & 0o777, 0o755);
            } finally {
                await f.cleanup();
            }
        });
    },
);

test(
    "prepared artifacts restart validation when Git honors the sealed Plan mode change",
    { skip: process.platform === "win32" },
    async () => {
        const f = await fixture();
        return await withRetainedPlanFixture(f.projectRoot, async () => {
            try {
                const cwd = f.entry.path;
                const path = "docs/plans/rewrite.md";
                const file = join(cwd, path);
                const feature = join(cwd, "feature.txt");
                const sealed = f.attempt.artifactCommit;
                assert(sealed);
                assertEquals(f.attempt.phase, "artifacts_committed");
                assertEquals(f.attempt.planPaths, [path]);
                assertEquals(await git(cwd, ["rev-parse", "HEAD"]), sealed);
                const index = await git(cwd, ["write-tree"]);
                const target = await git(f.projectRoot, ["rev-parse", "main"]);
                const publication = openPublication(f.projectRoot);
                await git(cwd, ["config", "core.filemode", "false"]);
                await fsChmod(feature, 0o755);
                assertEquals(await git(cwd, ["status", "--porcelain"]), "");
                assertEquals(await publication.revalidate(f.entry.planName), null);

                await fsChmod(file, 0o755);
                assertEquals(await git(cwd, ["status", "--porcelain"]), "");
                assertEquals(await publication.revalidate(f.entry.planName), null);
                assertEquals(await git(cwd, ["rev-parse", "HEAD"]), sealed);
                assertEquals(await git(cwd, ["write-tree"]), index);
                assertEquals((await fsStat(file)).mode & 0o777, 0o755);

                await git(cwd, ["config", "core.filemode", "true"]);
                // Only the Plan now differs, so an unrelated file cannot cause revalidation.
                await fsChmod(feature, 0o644);
                assertEquals(await git(cwd, ["status", "--porcelain", "--", path]), `M ${path}`);
                const archive = await publication.revalidate(f.entry.planName);
                assert(archive);
                assertStringIncludes(await fsReadFile(join(archive, "publication.json"), "utf8"), sealed);
                assertEquals(
                    await fsReadFile(join(archive, "checkout/repair.txt"), "utf8"),
                    "preserve unfinished repair\n",
                );
                assertEquals((await fsStat(file)).mode & 0o777, 0o755);
                assertEquals((await fsStat(feature)).mode & 0o777, 0o644);
                assertEquals(await fsReadFile(feature, "utf8"), "validated implementation\n");
                assertEquals(await git(cwd, ["rev-parse", "HEAD"]), sealed);
                assertEquals(await git(cwd, ["write-tree"]), index);
                assertEquals(await git(f.projectRoot, ["rev-parse", "main"]), target);
                const plan = await checkoutPlanDocuments.open(cwd).load(f.entry.planName);
                assertEquals(plan?.attrs.status, "implemented");
                assertEquals(plan?.attrs.validatedCommit, undefined);
                assertEquals((await findById(f.projectRoot, f.entry.id))?.publication, undefined);
            } finally {
                await f.cleanup();
            }
        });
    },
);

test("publication recovery also handles pruned pre-rewrite commits", async () => {
    const f = await fixture();
    return await withRetainedPlanFixture(f.projectRoot, async () => {
        try {
            await f.rewrite();
            // The fixture must remove even entries written in the current clock second.
            await git(f.projectRoot, ["reflog", "expire", "--expire=all", "--expire-unreachable=all", "--all"]);
            await git(f.projectRoot, ["gc", "--prune=now"]);
            await assertRejects(() => git(f.projectRoot, ["cat-file", "-e", f.attempt.artifactCommit!]));
            assert(await openPublication(f.projectRoot).revalidate(f.entry.planName));
            assertEquals(
                (await checkoutPlanDocuments.open(f.entry.path).load(f.entry.planName))?.attrs.status,
                "implemented",
            );
        } finally {
            await f.cleanup();
        }
    });
});

for (const boundary of ["intent", "preserved_checkout", "plan_reset"]) {
    test(`fresh process resumes publication revalidation after ${boundary}`, async () => {
        const f = await fixture();
        return await withRetainedPlanFixture(f.projectRoot, async () => {
            try {
                await f.rewrite();
                const attempt = {
                    ...f.attempt,
                    revision: f.attempt.revision + 1,
                    revalidation: {
                        sourceHead: await git(f.entry.path, ["rev-parse", "HEAD"]),
                        archiveRoot: `${f.attempt.publicationRoot}.saved-test`,
                    },
                };
                await updatePublication(f.projectRoot, f.entry.id, f.attempt.revision, attempt);
                assertEquals(await openPublication(f.projectRoot).resume(attempt).reconcile(), attempt);
                await assertRejects(() =>
                    openPublication(f.projectRoot).resume(attempt).advance("target_integrated", {
                        targetBaseCommit: f.entry.baseCommit,
                        integrationCommit: f.attempt.artifactCommit,
                    }),
                );
                if (boundary !== "intent") {
                    await fsMkdir(attempt.revalidation.archiveRoot);
                    await fsWriteFile(
                        join(attempt.revalidation.archiveRoot, "publication.json"),
                        `${JSON.stringify(attempt, null, 2)}\n`,
                    );
                    await fsRename(attempt.publicationRoot, join(attempt.revalidation.archiveRoot, "checkout"));
                }
                if (boundary === "plan_reset") {
                    const plan = await checkoutPlanDocuments.open(f.entry.path).load(f.entry.planName);
                    assert(plan);
                    await seedPlanState(
                        f.entry.path,
                        f.entry.planName,
                        { status: "implemented" },
                        {},
                        {
                            expectedRevision: plan.revision,
                        },
                    );
                }
                const moduleUrl = import.meta.resolve("@runwield/workflow/publication-runtime");
                const output = await captureForegroundProcess(process.execPath, {
                    args: runtimeSourceArgs([
                        "eval",
                        `import { openPublication } from ${JSON.stringify(
                            moduleUrl,
                        )}; import { withRetainedPlanFixture } from ${JSON.stringify(new URL("../../../src/shared/testing/retained-plan-fixture.ts", import.meta.url).href)}; const [root, name] = (await import("node:process")).argv.slice(2); await withRetainedPlanFixture(root, () => openPublication(root).revalidate(name));`,
                        f.projectRoot,
                        f.entry.planName,
                    ]),
                    cwd: getCwd(),
                });
                assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
                assertEquals(
                    (await checkoutPlanDocuments.open(f.entry.path).load(f.entry.planName))?.attrs.status,
                    "implemented",
                );
                assertEquals((await findById(f.projectRoot, f.entry.id))?.publication, undefined);
                assertEquals(
                    await fsReadFile(join(attempt.revalidation.archiveRoot, "checkout/repair.txt"), "utf8"),
                    "preserve unfinished repair\n",
                );
                await assertRejects(() =>
                    retirePublicationForRevalidation(f.projectRoot, f.entry.id, attempt.revision),
                );
            } finally {
                await f.cleanup();
            }
        });
    });
}

test("an integration that may already have been pushed is never retired for source drift", async () => {
    const f = await fixture();
    return await withRetainedPlanFixture(f.projectRoot, async () => {
        try {
            const integrated = await openPublication(f.projectRoot).resume(f.attempt).advance("target_integrated", {
                targetBaseCommit: f.entry.baseCommit,
                integrationCommit: f.attempt.artifactCommit,
            });
            await f.rewrite();
            assertEquals(await openPublication(f.projectRoot).revalidate(f.entry.planName), null);
            assertEquals((await findById(f.projectRoot, f.entry.id))?.publication, integrated);
        } finally {
            await f.cleanup();
        }
    });
});

test("validation overrides stale delivery claims and reruns CI after a rewrite", async () => {
    const f = await fixture();
    return await withRetainedPlanFixture(f.projectRoot, async () => {
        try {
            await f.rewrite();
            const plan = await checkoutPlanDocuments.open(f.entry.path).load(f.entry.planName);
            assert(plan);
            const checkpoint = makeValidationCheckpoint({
                attemptId: f.entry.id,
                generation: "running-owner",
                status: "reviewed",
                phase: "delivery",
                state: "running",
                ownerPid: process.pid,
                ownerHostname: "test-host",
            });
            await seedPlanState(
                f.entry.path,
                f.entry.planName,
                { validationCheckpoint: checkpoint },
                {},
                {
                    expectedRevision: plan.revision,
                },
            );
            const hostedSession = makeRecordedSession("publication-revalidation", makeUi());
            hostedSession.setActiveExecutionWorkflow({
                planName: f.entry.planName,
                triageMeta: plan.attrs,
                executionAgent: "engineer",
                projectRoot: f.projectRoot,
                executionCwd: f.entry.path,
                executionMode: "worktree",
                worktreeId: f.entry.id,
                worktreeBranch: f.entry.branch,
                worktreeBaseBranch: "main",
            });
            let checks = 0;
            const result = await runValidationPhase({
                hostedSession,
                planName: f.entry.planName,
                planContent: plan.markdown,
                triageMeta: plan.attrs,
                continuationPhase: "delivery",
                validationCheckpoint: checkpoint,
                localCI: {
                    run: () => {
                        checks += 1;
                        return Promise.resolve({ kind: "completed", exitCode: 0, output: "passed" });
                    },
                },
                semanticReviewPort: NO_ISOLATED_AGENT_PORT,
            });
            assertEquals(result.kind, "paused");
            assertEquals(checks, 1);
            const current = await checkoutPlanDocuments.open(f.entry.path).load(f.entry.planName);
            assertEquals(current?.attrs.status, "implemented");
            assertEquals(current?.attrs.validationCheckpoint?.generation, "running-owner");
            assertEquals(current?.attrs.humanReviewDecision, null);
        } finally {
            await f.cleanup();
        }
    });
});

type ReviewedFixtureOptions = { identity?: boolean; running?: boolean };

async function reviewedFixture(options: ReviewedFixtureOptions = {}) {
    const projectRoot = await repository.checkout();
    return await withRetainedPlanFixture(projectRoot, async () => {
        const worktreeRoot = await fsMkdtemp(join(tmpdir(), "reviewed-revalidation-"));
        const entry = await createTestWorktreeAttempt({
            projectRoot,
            worktreeRoot,
            planName: "rewrite",
            planId: "rewrite-plan",
        });
        await fsWriteFile(join(entry.path, "feature.txt"), "reviewed implementation\n");
        const plan = await checkoutPlanDocuments.open(entry.path).load(entry.planName);
        assert(plan);
        const checkpoint = makeValidationCheckpoint({
            attemptId: entry.id,
            generation: "reviewed-generation",
            status: "reviewed",
            phase: "delivery",
            state: options.running ? "running" : "paused",
            ...(options.running
                ? { ownerPid: process.pid, ownerHostname: "test-host", lastSettledOperationId: "done" }
                : {}),
            ...(options.identity === false
                ? {}
                : {
                      candidateIdentity: candidateIdentity(
                          await getWorktreeReviewDiff(entry.path, entry.baseBranch),
                          entry.planName,
                      ),
                  }),
        });
        await seedPlanState(
            entry.path,
            entry.planName,
            {
                status: "reviewed",
                validationCheckpoint: checkpoint,
                humanReviewDecision: "changes_requested",
                validationCiAttempts: 2,
                validationSemanticRounds: 3,
            },
            {},
            { expectedRevision: plan.revision },
        );
        return {
            projectRoot,
            entry,
            checkpoint,
            async cleanup() {
                await fsRm(worktreeRoot, { recursive: true });
                await fsRm(projectRoot, { recursive: true });
            },
        };
    });
}

for (const running of [false, true]) {
    test(`changed reviewed candidate resets stale evidence${running ? " without releasing its running owner" : ""}`, async () => {
        const f = await reviewedFixture({ running });
        return await withRetainedPlanFixture(f.projectRoot, async () => {
            try {
                assertEquals((await findById(f.projectRoot, f.entry.id))?.publication, undefined);
                await fsWriteFile(join(f.entry.path, "feature.txt"), "changed implementation\n");
                assertEquals(await openPublication(f.projectRoot).revalidateReviewedCandidate(f.entry.planName), true);
                const plan = await checkoutPlanDocuments.open(f.entry.path).load(f.entry.planName);
                assertEquals(plan?.attrs.status, "implemented");
                assertEquals(plan?.attrs.validationPhase, "mechanical");
                assertEquals(plan?.attrs.humanReviewDecision, null);
                assertEquals(plan?.attrs.validationCiAttempts, 0);
                assertEquals(plan?.attrs.validationSemanticRounds, 0);
                if (running) {
                    const checkpoint = plan?.attrs.validationCheckpoint;
                    assertEquals(checkpoint?.state, "running");
                    assertEquals(checkpoint?.nextPhase, "mechanical");
                    assertEquals(checkpoint?.generation, f.checkpoint.generation);
                    assertEquals(checkpoint?.ownerPid, f.checkpoint.ownerPid);
                    assertEquals(checkpoint?.ownerHostname, f.checkpoint.ownerHostname);
                    assertEquals(checkpoint?.lastSettledOperationId, "done");
                    assertEquals(checkpoint?.candidateIdentity, undefined);
                } else {
                    assertEquals(plan?.attrs.validationCheckpoint, null);
                }
                assertEquals(await fsReadFile(join(f.entry.path, "feature.txt"), "utf8"), "changed implementation\n");
            } finally {
                await f.cleanup();
            }
        });
    });
}

test("unchanged reviewed candidate and edits to any Plan document keep their review", async () => {
    const f = await reviewedFixture();
    return await withRetainedPlanFixture(f.projectRoot, async () => {
        try {
            assertEquals(await openPublication(f.projectRoot).revalidateReviewedCandidate(f.entry.planName), false);
            const original = await checkoutPlanDocuments.open(f.entry.path).load(f.entry.planName);
            assert(original);
            await seedPlan(f.entry.path, "rewrite", "# Changed Plan prose\n", original.attrs, {
                expectedRevision: original.revision,
            });
            await seedPlan(f.entry.path, "epic/other", "# Sibling Plan\n", { status: "draft" });
            assertEquals(await openPublication(f.projectRoot).revalidateReviewedCandidate(f.entry.planName), false);
            const plan = await checkoutPlanDocuments.open(f.entry.path).load(f.entry.planName);
            assertEquals(plan?.attrs.status, "reviewed");
            assertEquals(plan?.attrs.validationCheckpoint, f.checkpoint);
            assertEquals(plan?.attrs.humanReviewDecision, "changes_requested");
        } finally {
            await f.cleanup();
        }
    });
});

test("reviewed checkpoints without a candidate identity retain legacy continuation", async () => {
    const f = await reviewedFixture({ identity: false });
    return await withRetainedPlanFixture(f.projectRoot, async () => {
        try {
            await fsWriteFile(join(f.entry.path, "feature.txt"), "changed implementation\n");
            assertEquals(await openPublication(f.projectRoot).revalidateReviewedCandidate(f.entry.planName), false);
            const plan = await checkoutPlanDocuments.open(f.entry.path).load(f.entry.planName);
            assertEquals(plan?.attrs.status, "reviewed");
            assertEquals(plan?.attrs.validationCheckpoint, f.checkpoint);
        } finally {
            await f.cleanup();
        }
    });
});

test("a confirmed child deviation after sealing survives publication revalidation with its Epic projection", async () => {
    const f = await fixture(true);
    return await withRetainedPlanFixture(f.projectRoot, async () => {
        const hostedSession = new HostedSession({
            id: "late-child-deviation",
            cwd: f.projectRoot,
            interactionAdapter: {
                supportsInteraction: () => true,
                requestInteraction: () => ({ outcome: "accepted", value: true }),
            },
        });
        hostedSession.setActiveExecutionWorkflow({
            planName: f.entry.planName,
            triageMeta: { classification: "PLANNED_CHANGE" },
            executionAgent: "engineer",
            projectRoot: f.projectRoot,
            executionCwd: f.entry.path,
            executionMode: "worktree",
            worktreeId: f.entry.id,
            worktreeBranch: f.entry.branch,
            executionStarted: true,
        });
        try {
            const tool = createPlanDeviationTool({ hostedSession });
            type DeviationContext = Parameters<typeof tool.execute>[4];
            const result = await tool.execute(
                "late-confirmation",
                {
                    supersededRequirement: "Ship all outcomes.",
                    replacementRequirement: "Ship the selected outcome only.",
                },
                undefined,
                undefined,
                {} as DeviationContext,
            );
            assertEquals(result.details?.decision, "recorded");
            const epicBefore = (await checkoutPlanDocuments.open(f.entry.path).load("epic"))!.markdown;
            assertStringIncludes(epicBefore, "Replacement requirement: Ship the selected outcome only.");
            await assertRejects(() =>
                assertPreMergeCandidateUnchanged({
                    worktreePath: f.entry.path,
                    sealedExecutionCommit: f.attempt.artifactCommit!,
                    allowedPlanPaths: [],
                }),
            );
            assert(await openPublication(f.projectRoot).revalidate(f.entry.planName));
            const child = (await checkoutPlanDocuments.open(f.entry.path).load(f.entry.planName))!;
            assertEquals(child.attrs.status, "implemented");
            assertEquals(child.attrs.planDeviations?.[0].id, "late-confirmation");
            assertEquals((await checkoutPlanDocuments.open(f.entry.path).load("epic"))?.markdown, epicBefore);
            assertEquals((await findById(f.projectRoot, f.entry.id))?.publication, undefined);
        } finally {
            hostedSession.dispose();
            await f.cleanup();
        }
    });
});

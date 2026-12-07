import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { test } from "node:test";
import { rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertEquals, assertRejects } from "../../assertions.ts";

import { defineGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { publishExecutionWorktreeIsolated } from "@runwield/workflow/isolated-publication";
import { createTestWorktreeAttempt } from "../../../src/shared/worktree-test-helpers.ts";
import { openPublication } from "@runwield/workflow/publication-runtime";

const planId = "11111111-1111-4111-8111-111111111111";
const planPath = "docs/plans/demo.md";
const repository = defineGitFixture(async (root) => {
    return await withRetainedPlanFixture(root, async () => {
        await seedPlan(root, "demo", "# Reviewed proposal\n", {
            planId,
            classification: "PLANNED_CHANGE",
            status: "reviewed",
        });
        await git(root, ["add", "."]);
        await git(root, ["commit", "-m", "Reviewed Plan"]);
    });
});

async function deliveredAttempt(root: string, savePublishedReceipt = true) {
    const remote = join(root, ".git", "authority-remote.git");
    await git(root, ["clone", "--bare", ".", remote]);
    await git(root, ["remote", "add", "origin", remote]);
    const base = await git(root, ["rev-parse", "HEAD"]);
    const entry = await createTestWorktreeAttempt({
        projectRoot: root,
        worktreeRoot: join(root, ".git", "authority-worktrees"),
        planName: "demo",
        planId,
    });
    await writeFile(join(entry.path, "implementation.md"), "delivered proposal\n");
    await git(entry.path, ["add", "implementation.md"]);
    await git(entry.path, ["commit", "-m", "validated proposal and artifacts"]);
    const artifactCommit = await git(entry.path, ["rev-parse", "HEAD"]);
    let attempt = await openPublication(root).attempt(entry.id).start({
        planName: "demo",
        targetBranch: "main",
        executionBranch: entry.branch,
        executionCwd: entry.path,
        validatedCommit: artifactCommit,
        targetHeadAtSeal: base,
    });
    attempt = await openPublication(root)
        .resume(attempt)
        .advance("artifacts_committed", {
            artifactCommit,
            planPaths: [planPath],
        });
    const delivered = await publishExecutionWorktreeIsolated({
        projectRoot: root,
        executionCwd: entry.path,
        executionBranch: entry.branch,
        targetBranch: "main",
        planName: "demo",
        sealedExecutionCommit: artifactCommit,
        allowedPlanPaths: [planPath],
        publicationRoot: attempt.publicationRoot,
        onIntegrated: async (evidence) => {
            attempt = await openPublication(root).resume(attempt).advance("target_integrated", evidence);
        },
        onPublished: savePublishedReceipt
            ? async (evidence) => {
                  attempt = await openPublication(root).resume(attempt).advance("target_published", evidence);
              }
            : undefined,
    });
    return { attempt, commit: delivered.publicationCommit };
}

test("retained remote publication verifies its saved authority when current branch policy is broken", async () => {
    const root = await repository.checkout();
    return await withRetainedPlanFixture(root, async () => {
        try {
            const { attempt, commit } = await deliveredAttempt(root);
            assertEquals(attempt.phase, "target_published");
            await git(root, ["config", "branch.main.remote", "missing"]);
            const refs = await git(root, ["show-ref"]);
            const index = await git(root, ["ls-files", "--stage"]);
            const verified = await openPublication(root).resume(attempt).reconcile();
            assertEquals(verified.phase, "publication_verified");
            assertEquals(verified.upstreamRemote, "origin");
            assertEquals(verified.publishedCommit, commit);
            assertEquals(
                (await openPublication(root).attempt(attempt.attemptId).load())?.phase,
                "publication_verified",
            );
            assertEquals(await git(root, ["show-ref"]), refs);
            assertEquals(await git(root, ["ls-files", "--stage"]), index);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

test("lost saved remote authority cannot be replaced by local target history", async () => {
    const root = await repository.checkout();
    return await withRetainedPlanFixture(root, async () => {
        try {
            const { attempt, commit } = await deliveredAttempt(root);
            await git(root, ["fetch", "origin", "main"]);
            await git(root, ["merge", "--ff-only", commit]);
            await git(root, ["remote", "remove", "origin"]);
            await git(root, ["config", "branch.main.remote", "."]);
            assertEquals(await openPublication(root).resume(attempt).reconcile(), attempt);
            await assertRejects(
                () => openPublication(root).resume(attempt).verify(),
                Error,
                "Publication could not be verified on its target.",
            );
            assertEquals((await openPublication(root).attempt(attempt.attemptId).load())?.phase, "target_published");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

test("only real cleanup can record completion and prune a published worktree", async () => {
    const root = await repository.checkout();
    return await withRetainedPlanFixture(root, async () => {
        try {
            const { attempt } = await deliveredAttempt(root);
            const publication = openPublication(root);
            await assertRejects(
                () =>
                    Reflect.apply(publication.resume(attempt).advance, undefined, [
                        "publication_verified",
                        { verifiedAt: new Date().toISOString() },
                    ]),
                Error,
                "must be recorded by verification or cleanup",
            );
            const verified = await publication.resume(attempt).verify();
            const actions = publication.resume(verified);
            await assertRejects(
                () =>
                    Reflect.apply(actions.advance, undefined, [
                        "cleanup_complete",
                        { cleanedAt: new Date().toISOString() },
                    ]),
                Error,
                "must be recorded by verification or cleanup",
            );
            assertEquals(await publication.attempt(attempt.attemptId).load(), verified);
            assertEquals((await stat(verified.executionCwd)).isDirectory(), true);
            assertEquals(
                await git(root, ["rev-parse", `refs/heads/${verified.executionBranch}`]),
                verified.artifactCommit,
            );
            const cleanup = await actions.cleanup();
            assertEquals(cleanup.complete, true);
            assertEquals(cleanup.attempt.phase, "cleanup_complete");
            assertEquals(await publication.attempt(attempt.attemptId).load(), null);
            await assertRejects(() => stat(verified.executionCwd), Error);
            assertEquals(await git(root, ["branch", "--list", verified.executionBranch]), "");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

test("unpublished integration still requires a valid current publication policy", async () => {
    const root = await repository.checkout();
    return await withRetainedPlanFixture(root, async () => {
        try {
            const { attempt } = await deliveredAttempt(root, false);
            assertEquals(attempt.phase, "target_integrated");
            await git(root, ["config", "branch.main.remote", "missing"]);
            await assertRejects(
                () => openPublication(root).resume(attempt).reconcile(),
                Error,
                "Publication remote missing is unavailable",
            );
            assertEquals((await openPublication(root).attempt(attempt.attemptId).load())?.phase, "target_integrated");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

import { projects } from "@runwield/projects";
import { deepEqual, equal, notEqual, ok, rejects, throws } from "node:assert/strict";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { PlanAccessMismatchError, RetainedCheckoutSourceUnavailableError } from "@runwield/plans/store-errors";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { addEntry } from "@runwield/project-runtime/test-fixtures";
import { readImportedExecutionPlanSnapshot } from "./execution-git-snapshot.ts";
import { writeControllerState } from "./workflow-controller.ts";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import {
    currentRetainedCheckoutSource,
    hasRetainedCheckoutSource,
    validatedRetainedCheckoutSource,
    withRetainedCheckoutSource,
    withoutRetainedCheckoutSource,
} from "@runwield/plans/retained-checkout";

const fixture = defineCommittedGitFixture();
const mismatch = /Retained checkout source belongs to another Project or repository/;

test("retained scope verifies Project, repository and personal owner across checkout aliases", async () => {
    const root = await fixture.checkout();
    const foreignRoot = await fixture.checkout();
    const linkedRoot = `${root}-linked`;
    try {
        equal(validatedRetainedCheckoutSource(root), undefined);
        equal(hasRetainedCheckoutSource(root), false);
        const original = await projects.checkout.admit(root);
        const foreign = await projects.checkout.admit(foreignRoot);
        if (original.kind !== "existing" || foreign.kind !== "existing") throw new Error("Expected admitted Projects.");
        const identity = original.identity;
        const nested = join(linkedRoot, "nested");
        await git(root, ["worktree", "add", "-b", "linked", linkedRoot]);
        await mkdir(nested);
        const linked = await projects.checkout.admit(nested);
        if (linked.kind !== "existing") throw new Error("Expected an admitted linked checkout.");
        notEqual(linked.identity.checkoutId, identity.checkoutId);

        await withRetainedCheckoutSource(identity, async () => {
            equal(currentRetainedCheckoutSource(), identity);
            equal(validatedRetainedCheckoutSource(nested), identity);
            equal(hasRetainedCheckoutSource(linkedRoot), true);
            throws(() => hasRetainedCheckoutSource(foreignRoot), PlanAccessMismatchError);
            const missing = join(root, "missing");
            throws(
                () => validatedRetainedCheckoutSource(missing),
                (error) =>
                    error instanceof RetainedCheckoutSourceUnavailableError &&
                    error.cause instanceof Error &&
                    "code" in error.cause &&
                    error.cause.code === "ENOENT",
            );
            await mkdir(missing);
            equal(validatedRetainedCheckoutSource(missing), identity);

            await withRetainedCheckoutSource(foreign.identity, async () => {
                await Promise.resolve();
                equal(validatedRetainedCheckoutSource(foreignRoot), foreign.identity);
                throws(() => validatedRetainedCheckoutSource(root), mismatch);
            });
            await rejects(
                withoutRetainedCheckoutSource(async () => {
                    await Promise.resolve();
                    equal(currentRetainedCheckoutSource(), undefined);
                    equal(validatedRetainedCheckoutSource(root), undefined);
                    throw new Error("Canonical operation failed.");
                }),
                /Canonical operation failed/,
            );
            equal(currentRetainedCheckoutSource(), identity);
        });
        equal(currentRetainedCheckoutSource(), undefined);

        const resume = Promise.withResolvers<void>();
        const concurrent = [identity, foreign.identity].map((source) => {
            const ready = Promise.withResolvers<void>();
            const done = withRetainedCheckoutSource(source, async () => {
                ready.resolve();
                await resume.promise;
                equal(currentRetainedCheckoutSource(), source);
                equal(validatedRetainedCheckoutSource(source.checkoutRoot), source);
            });
            return { ready: ready.promise, done };
        });
        await Promise.all(concurrent.map(({ ready }) => ready));
        resume.resolve();
        await Promise.all(concurrent.map(({ done }) => done));
        equal(currentRetainedCheckoutSource(), undefined);

        for (const stale of [
            { ...identity, projectId: foreign.identity.projectId },
            { ...identity, repositoryId: foreign.identity.repositoryId },
            { ...identity, personalOwner: { ...identity.personalOwner, identity: foreignRoot } },
        ]) {
            await withRetainedCheckoutSource(stale, async () => {
                await Promise.resolve();
                throws(() => validatedRetainedCheckoutSource(root), mismatch);
            });
        }
    } finally {
        await Promise.all([root, foreignRoot, linkedRoot].map((path) => rm(path, { recursive: true, force: true })));
    }
});

const snapshotFixture = defineCommittedGitFixture({
    "docs/plans/demo.md":
        "---\nplanId: retained-demo\nclassification: PLANNED_CHANGE\nstatus: implemented\n" +
        "failureReason: Original failure in Git.\n---\n# Demo\n",
});

test("passive retained execution snapshots project the controller while imported evidence stays raw", async () => {
    const root = await snapshotFixture.checkout();
    try {
        const identity = { planId: "retained-demo", planName: "demo" };
        const baseBranch = await git(root, ["branch", "--show-current"]);
        const baseCommit = await git(root, ["rev-parse", "HEAD"]);
        const attempt = {
            ...identity,
            id: "retained-attempt",
            path: join(root, "missing-execution"),
            branch: "worktree/retained-demo",
            baseBranch,
            baseRef: `refs/heads/${baseBranch}`,
            baseCommit,
            status: "completed" as const,
            createdAt: "2026-12-05T00:00:00.000Z",
            updatedAt: "2026-12-05T00:00:00.000Z",
        };
        await git(root, ["branch", attempt.branch, baseCommit]);
        await addEntry(root, attempt);
        const saved = await writeControllerState(root, identity, { failureReason: "Failure saved by the controller." });
        const { primary } = resolveProjectRuntimeLayout(root);
        const controllerPath = join(primary.controllerPlansDir, `${identity.planId}.json`);
        const controllerBytes = await readFile(controllerPath);
        const registryBytes = await readFile(primary.worktreeRegistryPath);
        const refs = await git(root, ["show-ref"]);
        const worktrees = await git(root, ["worktree", "list", "--porcelain"]);

        const projected = await checkoutPlanLocations.readMissingExecutionPlan(root, attempt);
        const raw = await readImportedExecutionPlanSnapshot(root, attempt);

        ok(projected);
        ok(raw);
        equal(projected.markdown, raw.markdown);
        equal(projected.revision, raw.revision);
        equal(projected.controllerRevision, saved.revision);
        equal(projected.attrs.failureReason, "Failure saved by the controller.");
        equal(projected.attrs.worktreeId, attempt.id);
        deepEqual(projected.readAvailability, { kind: "ready" });
        equal(raw.controllerRevision, 0);
        equal(raw.attrs.failureReason, "Original failure in Git.");
        equal(raw.attrs.worktreeId, undefined);
        deepEqual(await readFile(controllerPath), controllerBytes);
        deepEqual(await readFile(primary.worktreeRegistryPath), registryBytes);
        equal(await git(root, ["show-ref"]), refs);
        equal(await git(root, ["worktree", "list", "--porcelain"]), worktrees);
        await rejects(lstat(attempt.path), { code: "ENOENT" });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

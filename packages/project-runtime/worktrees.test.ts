import { getRunWieldRuntimeDir } from "./legacy-paths.ts";
import { normalizePlanId } from "@runwield/plan-storage-format";
import { projects, type ProjectLaunchContext } from "@runwield/projects";
import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { lstat, mkdtemp, mkdir, readFile, realpath, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { defineCommittedGitFixture, defineGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { enter, resolveProjectRuntimeLayout } from "./layout.ts";
import { addEntry, findById, updateEntry } from "./registry-driver.ts";
import { captureWorktreeProjectContext } from "./worktree-project-context.ts";
import {
    candidateIdentity,
    captureWorktreeTree,
    getWorktreeReviewDiff,
    isReviewedWorktreeTree,
} from "./git-snapshot.ts";
import { openCheckoutWorktrees } from "./worktrees.ts";
import type { WorktreeRegistryEntry } from "./registry-inspection.ts";
import { recoverDetachedCheckout } from "./retained-worktrees.ts";

const fixture = defineCommittedGitFixture();
const emptyGit = defineGitFixture(async () => {});
const planId = normalizePlanId("stable-plan")!;

async function openFixture(repo = fixture) {
    const root = await realpath(await repo.checkout());
    const home = await realpath(await mkdtemp(join(tmpdir(), "worktree-owner-")));
    const context: ProjectLaunchContext = {
        executionAccountHome: home,
        personalOwner: { kind: "execution-account", identity: home },
    };
    const admission = await projects.checkout.admit(root, { context });
    if (admission.kind !== "existing") throw new Error("Could not admit the test checkout.");
    return {
        identity: admission.identity,
        root,
        home,
        cleanup: async () => {
            await rm(home, { recursive: true, force: true });
            await rm(root, { recursive: true, force: true });
        },
    };
}

test("opening and reading worktrees on an empty Git repository creates no runtime files", async () => {
    const repository = await openFixture(emptyGit);
    try {
        const { identity, root } = repository;
        const worktrees = openCheckoutWorktrees(identity);
        const attempt = worktrees.forAttempt("empty-repo");
        deepEqual(await worktrees.inspect(), { version: 2, entries: [], integrityIssues: [] });
        deepEqual(await worktrees.activity([planId]), new Map());
        equal(await attempt.read(), null);
        deepEqual(await attempt.inspectGit(), { kind: "missing" });
        await rejects(readFile(join(root, ".gitignore")), { code: "ENOENT" });
        const layout = resolveProjectRuntimeLayout(root, { context: identity });
        await rejects(readFile(layout.primary.worktreeRegistryPath), { code: "ENOENT" });
        await rejects(readFile(layout.primary.worktreeRegistryLockPath), { code: "ENOENT" });
        await rejects(readFile(layout.primary.layoutMarkerPath), { code: "ENOENT" });
    } finally {
        await repository.cleanup();
    }
});

test("two worktrees share one registry and delayed planning does not change execution", async () => {
    const repository = await openFixture();
    try {
        const { identity, root } = repository;
        const worktrees = openCheckoutWorktrees(identity);
        const attempt = worktrees.forAttempt("first");
        await mkdir(join(root, ".wld"), { recursive: true });
        await writeFile(join(root, ".wld", "settings.json"), '{"verification_command":"bun run check"}');
        const request = { planId, planName: "first-plan", targetBranch: "main", purpose: "planning" as const };
        const first = await attempt.prepare(request);
        equal(first.status, "planning");
        equal(
            await readFile(join(first.path, ".wld", "settings.json"), "utf8"),
            '{"verification_command":"bun run check"}',
        );
        const secondPlanId = normalizePlanId("second-plan")!;
        const second = await worktrees.forAttempt("second").prepare({
            ...request,
            planId: secondPlanId,
            planName: "second-plan",
            purpose: "execution",
        });
        const promoted = await attempt.prepare({ ...request, purpose: "execution" });
        await git(root, ["commit", "--allow-empty", "-m", "Advance target"]);
        const delayed = await attempt.prepare(request);
        equal(delayed.status, "active");
        equal(delayed.path, first.path);
        equal(delayed.baseCommit, first.baseCommit);
        equal(delayed.baseTree, promoted.baseTree);
        const checkout = await projects.checkout.admit(second.path, { context: identity });
        if (checkout.kind !== "existing") throw new Error("Could not admit the linked checkout.");
        const activity = await openCheckoutWorktrees(checkout.identity).activity([planId, secondPlanId]);
        deepEqual(activity.get(planId), promoted);
        deepEqual(activity.get(secondPlanId), second);
    } finally {
        await repository.cleanup();
    }
});

test("recovers interrupted creation only when the Git checkout carries its saved reservation", async () => {
    const repository = await openFixture();
    try {
        const { identity, root, home } = repository;
        const id = "interrupted";
        const creationLockToken = crypto.randomUUID();
        const planName = "interrupted-plan";
        const branch = `worktree/${planName}-${id}`;
        const parent = join(home, "test-worktrees");
        const path = join(parent, `${basename(root)}-${planName}-${id}`);
        const baseCommit = await git(root, ["rev-parse", "HEAD"]);
        const baseTree = await git(root, ["rev-parse", "HEAD^{tree}"]);
        await projects.launch.withContext(identity, async () => {
            await enter(identity);
            await addEntry(root, {
                id,
                planId,
                planName,
                path,
                branch,
                baseRef: "refs/heads/main",
                baseBranch: "main",
                baseCommit,
                baseTree,
                status: "planning",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                creationLockToken,
                creationContext: await captureWorktreeProjectContext(root, baseCommit),
            });
        });
        await git(root, ["branch", branch, baseCommit]);
        await git(root, ["worktree", "add", path, branch]);
        const attempt = openCheckoutWorktrees(identity).forAttempt(id);
        equal((await attempt.recover()).kind, "blocked");
        await git(root, ["worktree", "remove", path]);
        await git(root, [
            "worktree",
            "add",
            "--lock",
            "--reason",
            `RunWield creation ${creationLockToken}`,
            path,
            branch,
        ]);
        const recovery = await attempt.recover();
        equal(recovery.kind, "recovered");
        const entry = await attempt.read();
        equal(entry?.status, "planning");
        equal(entry?.path, path);
        const attached = await attempt.inspectGit();
        equal(attached.kind, "attached");
        if (attached.kind === "attached") ok(attached.checkoutId);
        ok(!(await git(root, ["worktree", "list", "--porcelain"])).includes(creationLockToken));
        ok(!Object.hasOwn(entry!, "creationContext"));
        equal((await attempt.recover()).kind, "unchanged");
    } finally {
        await repository.cleanup();
    }
});

test("settles a checkpoint after Git commits and preserves dirty files on retry", async () => {
    const repository = await openFixture();
    try {
        const { identity, root } = repository;
        const attempt = openCheckoutWorktrees(identity).forAttempt("checkpoint");
        const entry = await attempt.prepare({
            planId,
            planName: "checkpoint-plan",
            targetBranch: "main",
            purpose: "execution",
        });
        const request = { phase: "implementation" as const, planId, planDescription: "Implement request" };
        await writeFile(join(entry.path, "README.md"), "Implementation.\n");
        const first = await attempt.checkpoint(request);
        ok(first.commit);
        ok(first.tree);
        // Recreate the registry state from before its completion write.
        await projects.launch.withContext(identity, async () => {
            const saved = await findById(root, entry.id);
            const receipt = saved?.checkpoints?.implementation;
            if (!receipt) throw new Error("The implementation checkpoint has no durable receipt.");
            const { token, before, requestDigest } = receipt;
            await updateEntry(root, entry.id, {
                checkpoints: { implementation: { token, before, requestDigest } },
                implementationCommit: undefined,
            });
        });
        await writeFile(join(entry.path, "README.md"), "Unrelated edit after the checkpoint.\n");
        const repeated = await attempt.checkpoint(request);
        deepEqual(repeated, { ...first, outcome: "already_recorded" });
        equal(await git(entry.path, ["rev-parse", "HEAD"]), first.commit);
        equal(await readFile(join(entry.path, "README.md"), "utf8"), "Unrelated edit after the checkpoint.\n");
    } finally {
        await repository.cleanup();
    }
});

test("a recovered validation candidate keeps its original commit and target", async () => {
    const repository = await openFixture();
    try {
        const { identity, root } = repository;
        const attempt = openCheckoutWorktrees(identity).forAttempt("sealed-candidate");
        const entry = await attempt.prepare({
            planId,
            planName: "candidate",
            targetBranch: "main",
            purpose: "execution",
        });
        const request = {
            phase: "candidate" as const,
            planId,
            checkpointId: "review-generation",
            mergeTargetRef: entry.baseCommit,
        };
        const path = join(entry.path, "README.md");
        await writeFile(path, "Reviewed implementation.\n");
        const first = await attempt.checkpoint(request);
        ok(first.commit);
        equal(first.targetCommit, entry.baseCommit);
        await projects.launch.withContext(identity, async () => {
            const saved = await findById(root, entry.id);
            const receipt = saved?.checkpoints?.["candidate:review-generation"];
            if (!receipt) throw new Error("The candidate checkpoint has no durable receipt.");
            const { commit: _commit, tree: _tree, ...pending } = receipt;
            await updateEntry(root, entry.id, { checkpoints: { "candidate:review-generation": pending } });
        });
        await writeFile(path, "Unreviewed edit after the checkpoint.\n");
        await git(root, ["commit", "--allow-empty", "-m", "Move the target"]);
        const repeated = await attempt.checkpoint({
            ...request,
            targetBranch: "main",
            mergeTargetRef: await git(root, ["rev-parse", "HEAD"]),
        });
        deepEqual(repeated, { ...first, outcome: "already_recorded" });
        equal(await git(entry.path, ["rev-parse", "HEAD"]), first.commit);
        equal(await readFile(path, "utf8"), "Unreviewed edit after the checkpoint.\n");

        const target = await git(root, ["rev-parse", "HEAD"]);
        const reviewedIdentity = candidateIdentity(await getWorktreeReviewDiff(entry.path, "main"), entry.planName);
        const reReviewed = await attempt.checkpoint({
            ...request,
            targetBranch: "main",
            mergeTargetRef: target,
            reviewedIdentity,
        });
        equal(reReviewed.outcome, "recorded");
        ok(reReviewed.commit && reReviewed.commit !== first.commit);
        equal(reReviewed.targetCommit, target);
    } finally {
        await repository.cleanup();
    }
});

test("re-review in a running generation records a new candidate and preserves the original receipt", async () => {
    const repository = await openFixture();
    try {
        const { identity, root } = repository;
        const attempt = openCheckoutWorktrees(identity).forAttempt("changed-candidate");
        const entry = await attempt.prepare({
            planId,
            planName: "candidate",
            targetBranch: "main",
            purpose: "execution",
        });
        const request = {
            phase: "candidate" as const,
            planId,
            checkpointId: "review-generation",
            targetBranch: "main",
            mergeTargetRef: entry.baseCommit,
        };
        const path = join(entry.path, "README.md");
        await writeFile(path, "Original reviewed implementation.\n");
        const ignore = join(entry.path, ".gitignore");
        await writeFile(ignore, "user-defined.ignore\n");
        const ownedLog = join(entry.path, ".wld", "debug", "session.log");
        await mkdir(dirname(ownedLog), { recursive: true });
        await writeFile(ownedLog, "RunWield log before the managed exclude was applied.\n");
        const priorHead = await git(entry.path, ["rev-parse", "HEAD"]);
        const reviewed = await captureWorktreeTree(entry.path);
        const originalIdentity = candidateIdentity(await getWorktreeReviewDiff(entry.path, "main"), entry.planName);
        equal(
            await git(entry.path, ["show", `${reviewed}:.wld/debug/session.log`]),
            "RunWield log before the managed exclude was applied.",
        );
        const first = await attempt.checkpoint({ ...request, reviewedIdentity: originalIdentity });
        ok(first.tree);
        ok(await isReviewedWorktreeTree(entry.path, reviewed, first.tree, priorHead));
        await rejects(git(entry.path, ["show", `${first.tree}:.wld/debug/session.log`]));
        // Passing the reviewed tree as the prior state proves that file was already tracked.
        equal(await isReviewedWorktreeTree(entry.path, reviewed, first.tree, reviewed), false);
        const custom = join(entry.path, ".wld", "debug-notes.txt");
        await writeFile(custom, "User notes.\n");
        const withUserNotes = await captureWorktreeTree(entry.path);
        equal(await isReviewedWorktreeTree(entry.path, withUserNotes, first.tree, priorHead), false);
        await rm(custom);
        const managed = await readFile(ignore, "utf8");
        ok(managed.startsWith("user-defined.ignore\n"));
        await writeFile(ignore, managed + "unreviewed.ignore\n");
        equal(
            await isReviewedWorktreeTree(entry.path, reviewed, await captureWorktreeTree(entry.path), priorHead),
            false,
        );
        await writeFile(ignore, managed);
        await writeFile(path, "New reviewed implementation.\n");
        await rejects(
            attempt.checkpoint({ ...request, reviewedIdentity: originalIdentity }),
            /differs from the approved review/,
        );
        equal(await git(entry.path, ["rev-parse", "HEAD"]), first.commit);
        equal(await readFile(path, "utf8"), "New reviewed implementation.\n");
        await projects.launch.withContext(identity, async () => {
            const saved = await findById(root, entry.id);
            deepEqual(
                Object.values(saved?.checkpoints ?? {}).map(({ commit }) => commit),
                [first.commit],
            );
        });
        const nextIdentity = candidateIdentity(await getWorktreeReviewDiff(entry.path, "main"), entry.planName);
        const next = await attempt.checkpoint({ ...request, reviewedIdentity: nextIdentity });
        equal(next.commit, await git(entry.path, ["rev-parse", "HEAD"]));
        ok(first.commit && first.commit !== next.commit);
        await git(root, ["commit", "--allow-empty", "-m", "Move the target"]);
        await rejects(
            attempt.checkpoint({ ...request, reviewedIdentity: originalIdentity }),
            /differs from the approved review/,
        );
        const repeated = await attempt.checkpoint({
            ...request,
            mergeTargetRef: await git(root, ["rev-parse", "HEAD"]),
            reviewedIdentity: nextIdentity,
        });
        deepEqual(repeated, { ...next, outcome: "already_recorded" });
        await projects.launch.withContext(identity, async () => {
            const saved = await findById(root, entry.id);
            const receipts = Object.values(saved?.checkpoints ?? {});
            deepEqual(
                receipts.map(({ commit }) => commit),
                [first.commit, next.commit],
            );
            equal(saved?.checkpoints?.["candidate:review-generation"]?.targetCommit, first.targetCommit);
        });
    } finally {
        await repository.cleanup();
    }
});

test("re-review after a rejected Git commit records a distinct candidate in the same generation", async () => {
    const repository = await openFixture();
    try {
        const { identity, root, home } = repository;
        const attempt = openCheckoutWorktrees(identity).forAttempt("rejected-candidate");
        const entry = await attempt.prepare({
            planId,
            planName: "candidate",
            targetBranch: "main",
            purpose: "execution",
        });
        const request = {
            phase: "candidate" as const,
            planId,
            checkpointId: "review-generation",
            targetBranch: "main",
            mergeTargetRef: entry.baseCommit,
        };
        const key = "candidate:review-generation";
        const checkpoints = () =>
            projects.launch.withContext(identity, async () => (await findById(root, entry.id))?.checkpoints);
        const hooks = join(home, "hooks");
        await mkdir(hooks);
        await git(root, ["config", "core.hooksPath", hooks]);
        const preCommit = join(hooks, "pre-commit");
        await writeFile(preCommit, "#!/bin/sh\nprintf '%s\\n' 'Fixture rejected commit' >&2\nexit 1\n", {
            mode: 0o700,
        });
        const file = join(entry.path, "README.md");
        await writeFile(file, "Originally approved implementation.\n");
        const firstReview = candidateIdentity(await getWorktreeReviewDiff(entry.path, "main"), entry.planName);
        await rejects(attempt.checkpoint({ ...request, reviewedIdentity: firstReview }), /Fixture rejected commit/);
        const first = (await checkpoints())?.[key];
        ok(first?.reviewBaseTree && first.inputTree);
        equal(first.commit, undefined);
        equal(await git(entry.path, ["rev-parse", "HEAD"]), first.before);

        await writeFile(file, "Reviewed implementation after repair.\n");
        await rejects(attempt.checkpoint({ ...request, reviewedIdentity: firstReview }), /checkout files changed/);
        deepEqual(await checkpoints(), { [key]: first });

        const nextReview = candidateIdentity(await getWorktreeReviewDiff(entry.path, "main"), entry.planName);
        await rejects(attempt.checkpoint({ ...request, reviewedIdentity: nextReview }), /Fixture rejected commit/);
        const pending = await checkpoints();
        deepEqual(pending?.[key], first);
        const nextKey = Object.keys(pending ?? {}).find((name) => name.startsWith(key + ":"));
        ok(nextKey);
        const next = pending?.[nextKey];
        ok(next?.reviewBaseTree && next.token !== first.token);
        equal(next.commit, undefined);

        await rm(preCommit);
        const result = await attempt.checkpoint({ ...request, reviewedIdentity: nextReview });
        equal(result.outcome, "recorded");
        ok(result.commit);
        equal(await git(entry.path, ["show", result.commit + ":README.md"]), "Reviewed implementation after repair.");
        deepEqual(await checkpoints(), {
            [key]: first,
            [nextKey]: { ...next, commit: result.commit, tree: result.tree },
        });
    } finally {
        await repository.cleanup();
    }
});

for (const historical of [true, false]) {
    const registration = historical ? "historical" : "checked";
    test(`a ${registration} pending candidate can be replaced only after review of Git hook edits`, async () => {
        const repository = await openFixture();
        try {
            const { identity, root, home } = repository;
            const attempt = openCheckoutWorktrees(identity).forAttempt("historical-pending-candidate");
            const entry = await attempt.prepare({
                planId,
                planName: "candidate",
                targetBranch: "main",
                purpose: "execution",
            });
            const request = {
                phase: "candidate" as const,
                planId,
                checkpointId: "review-generation",
                mergeTargetRef: entry.baseCommit,
            };
            const key = "candidate:review-generation";
            const checkpoints = () =>
                projects.launch.withContext(identity, async () => (await findById(root, entry.id))?.checkpoints);
            const hooks = join(home, "hooks");
            await mkdir(hooks);
            await git(root, ["config", "core.hooksPath", hooks]);
            const preCommit = join(hooks, "pre-commit");
            await writeFile(preCommit, "#!/bin/sh\nprintf '%s\\n' 'Fixture rejected commit' >&2\nexit 1\n", {
                mode: 0o700,
            });
            await writeFile(join(entry.path, "README.md"), "Historically pending implementation.\n");
            const priorReview = candidateIdentity(await getWorktreeReviewDiff(entry.path, "main"), entry.planName);
            const firstRequest = historical
                ? request
                : { ...request, targetBranch: "main", reviewedIdentity: priorReview };
            await rejects(attempt.checkpoint(firstRequest), /Fixture rejected commit/);
            const original = (await checkpoints())?.[key];
            ok(original);
            equal(original.targetCommit, entry.baseCommit);
            equal(Boolean(original.reviewBaseTree), !historical);
            equal(original.targetBranch, historical ? undefined : "main");

            await rm(preCommit);
            await git(root, ["commit", "--allow-empty", "-m", "Move the target"]);
            const target = await git(root, ["rev-parse", "HEAD"]);
            const reviewedIdentity = historical
                ? candidateIdentity(await getWorktreeReviewDiff(entry.path, "main"), entry.planName)
                : priorReview;
            await writeFile(
                preCommit,
                "#!/bin/sh\nprintf '%s\\n' 'Unreviewed commit-hook edit.' > README.md\ngit add -- README.md\n",
                { mode: 0o700 },
            );
            await rejects(
                attempt.checkpoint({ ...request, targetBranch: "main", mergeTargetRef: target, reviewedIdentity }),
                /differs from the approved review/,
            );
            const head = await git(entry.path, ["rev-parse", "HEAD"]);
            equal(await git(entry.path, ["show", head + ":README.md"]), "Unreviewed commit-hook edit.");
            const checked = (await checkpoints())?.[key];
            ok(checked?.reviewBaseTree);
            deepEqual(checked, { ...original, reviewBaseTree: checked.reviewBaseTree, rejectedCommit: head });
            await rejects(attempt.checkpoint(request), /differs from the approved review/);
            equal((await attempt.recover()).kind, "unchanged");
            deepEqual(await checkpoints(), { [key]: checked });

            await rm(preCommit);
            if (historical) {
                await mkdir(join(entry.path, "docs", "plans"), { recursive: true });
                await writeFile(join(entry.path, "docs", "plans", "candidate.md"), "# Reviewed Git hook edit\n");
            }
            const retry = { ...request, targetBranch: "main", mergeTargetRef: target };
            await rejects(attempt.checkpoint(retry), /differs from the approved review/);
            // Older builds could leave the checked receipt pending after refusing this Git marker.
            await projects.launch.withContext(identity, async () => {
                const { rejectedCommit: _rejectedCommit, ...pending } = checked;
                await updateEntry(root, entry.id, { checkpoints: { [key]: pending } });
            });
            if (historical) {
                equal((await attempt.recover()).kind, "recovered");
            } else {
                const path = join(entry.path, "README.md");
                const userEdit = "New dirty edit without review.\n";
                await writeFile(path, userEdit);
                await rejects(attempt.checkpoint(retry), /differs from the approved review/);
                equal(await git(entry.path, ["rev-parse", "HEAD"]), head);
                equal(await readFile(path, "utf8"), userEdit);
                deepEqual(await checkpoints(), { [key]: checked });
                await writeFile(path, "Unreviewed commit-hook edit.\n");
            }
            await rejects(attempt.checkpoint({ ...retry, reviewedIdentity }), /differs from the approved review/);
            deepEqual(await checkpoints(), { [key]: checked });
            const freshReview = candidateIdentity(await getWorktreeReviewDiff(entry.path, "main"), entry.planName);
            ok(freshReview !== reviewedIdentity);
            const accepted = await attempt.checkpoint({ ...retry, reviewedIdentity: freshReview });
            equal(accepted.outcome, "recorded");
            equal(accepted.targetCommit, target);
            equal(accepted.commit, await git(entry.path, ["rev-parse", "HEAD"]));
            ok(accepted.commit && accepted.tree);
            if (!historical) equal(accepted.commit, head);
            equal(await git(entry.path, ["show", accepted.commit + ":README.md"]), "Unreviewed commit-hook edit.");

            const finished = await checkpoints();
            deepEqual(finished?.[key], checked);
            const resumedKey = Object.keys(finished ?? {}).find((name) => name.startsWith(key + ":"));
            ok(resumedKey);
            const resumed = finished?.[resumedKey];
            ok(resumed?.reviewBaseTree && resumed.token !== original.token);
            equal(resumed.rejectedCommit, undefined);
            equal(resumed.commit, accepted.commit);
            equal(resumed.tree, accepted.tree);
            equal(resumed.targetCommit, target);
            deepEqual(await attempt.checkpoint({ ...retry, reviewedIdentity: freshReview }), {
                ...accepted,
                outcome: "already_recorded",
            });
            await rejects(attempt.checkpoint({ ...retry, reviewedIdentity }), /differs from the approved review/);
            equal((await attempt.recover()).kind, "unchanged");
            deepEqual(await checkpoints(), finished);
        } finally {
            await repository.cleanup();
        }
    });
}

test("recovers Git-proven moved locations while preserving an unexpected replacement directory", async () => {
    const repository = await openFixture();
    try {
        const { identity, root, home } = repository;
        const attempt = openCheckoutWorktrees(identity).forAttempt("relocate");
        const entry = await attempt.prepare({
            planId,
            planName: "relocate-plan",
            targetBranch: "main",
            purpose: "execution",
        });
        const plansDir = join(entry.path, "docs", "plans");
        await mkdir(plansDir, { recursive: true });
        await writeFile(
            join(plansDir, "relocate-plan.md"),
            `---\nplanId: ${planId}\nworktreeId: ${entry.id}\n---\n# Plan\n`,
        );
        const moved = join(home, "moved");
        await git(root, ["worktree", "move", entry.path, moved]);
        await mkdir(entry.path);
        await writeFile(join(entry.path, "unrelated.txt"), "Preserve me.");
        equal((await attempt.inspectGit()).kind, "unattached");
        equal((await attempt.recover()).kind, "blocked");
        equal(await readFile(join(entry.path, "unrelated.txt"), "utf8"), "Preserve me.");
        await rm(entry.path, { recursive: true });
        const recovered = await attempt.recover();
        equal(recovered.kind, "recovered");
        equal((await attempt.read())?.path, moved);
    } finally {
        await repository.cleanup();
    }
});

test("legacy recovery requires one attached Plan with matching attempt and base evidence", async () => {
    const repository = await openFixture();
    try {
        const { identity, root, home } = repository;
        const attemptId = "legacy-attempt";
        const branch = `runwield/worktree/legacy-plan-${attemptId}`;
        const path = join(home, "legacy-worktree");
        const base = await git(root, ["rev-parse", "HEAD"]);
        await git(root, ["worktree", "add", "-b", branch, path, base]);
        const plans = join(path, "docs", "plans");
        await mkdir(plans, { recursive: true });
        const document = `---
planId: ${planId}
worktreeId: ${attemptId}
worktreeBranch: ${branch}
worktreeBaseBranch: main
worktreeBaseCommit: ${base}
---
# Plan
`;
        await writeFile(join(plans, "legacy.md"), document);
        await writeFile(join(plans, "duplicate.md"), document);
        const attempt = openCheckoutWorktrees(identity).forAttempt(attemptId);
        equal((await attempt.recover()).kind, "blocked");
        equal(await attempt.read(), null);
        await rm(join(plans, "duplicate.md"));
        const conflicting = document.replace(
            "---\n",
            `---\nworktreePath: ${JSON.stringify(join(home, "different-missing-checkout"))}\n`,
        );
        await writeFile(join(plans, "legacy.md"), conflicting);
        equal((await attempt.recover()).kind, "blocked");
        equal(await attempt.read(), null);
        equal(await readFile(join(plans, "legacy.md"), "utf8"), conflicting);
        await git(root, ["checkout", "-b", "diverged-base"]);
        await git(root, ["commit", "--allow-empty", "-m", "A base outside the attempt"]);
        const diverged = await git(root, ["rev-parse", "HEAD"]);
        await git(root, ["checkout", "main"]);
        await writeFile(join(plans, "legacy.md"), document.replace(base, diverged));
        equal((await attempt.recover()).kind, "blocked");
        equal(await attempt.read(), null);
        await writeFile(join(plans, "legacy.md"), document);
        equal((await attempt.recover()).kind, "recovered");
        equal((await attempt.read())?.planId, planId);
        const repeated = await attempt.checkpoint({ phase: "implementation", planId });
        deepEqual(repeated, { outcome: "already_recorded" });
        equal(await readFile(join(plans, "legacy.md"), "utf8"), document);
    } finally {
        await repository.cleanup();
    }
});

test("a retained registry awaiting migration never appears as an empty home registry", async () => {
    const repository = await openFixture(emptyGit);
    try {
        const { identity, root } = repository;
        const source = join(getRunWieldRuntimeDir(root), "internal", "worktrees.json");
        await mkdir(dirname(source), { recursive: true });
        const bytes = JSON.stringify({ version: 1, entries: [] });
        await writeFile(source, bytes);
        const worktrees = openCheckoutWorktrees(identity);
        equal((await worktrees.inspect()).readError?.name, "ProjectRuntimeReadPendingError");
        await rejects(worktrees.activity([planId]), { name: "ProjectRuntimeReadPendingError" });
        await rejects(worktrees.forAttempt("retained").read(), { name: "ProjectRuntimeReadPendingError" });
        equal(await readFile(source, "utf8"), bytes);
        await rejects(readFile(resolveProjectRuntimeLayout(root, { context: identity }).primary.worktreeRegistryPath), {
            code: "ENOENT",
        });
    } finally {
        await repository.cleanup();
    }
});

test("cleanup preserves a replacement reattached at the same branch and path", async () => {
    const repository = await openFixture();
    try {
        const { root, identity } = repository;
        const attempt = openCheckoutWorktrees(identity).forAttempt("replaced");
        const worktree = await attempt.prepare({
            planId,
            planName: "replace",
            purpose: "execution",
            targetBranch: "main",
        });
        await git(root, ["worktree", "remove", "--force", worktree.path]);
        await git(root, ["worktree", "add", worktree.path, worktree.branch]);
        const note = join(worktree.path, "notes.txt");
        await writeFile(note, "New checkout edits.\n");
        const result = await attempt.cleanup({ kind: "abandonment", planId });
        equal(result.worktree, "blocked");
        equal(result.branch, "blocked");
        equal((await attempt.inspectGit()).kind, "unattached");
        equal(await readFile(note, "utf8"), "New checkout edits.\n");
        equal(await git(root, ["rev-parse", worktree.branch]), worktree.baseCommit);
        equal((await attempt.read())?.id, worktree.id);
    } finally {
        await repository.cleanup();
    }
});

test("an older reservation cannot checkpoint a new registration at its former path", async () => {
    const repository = await openFixture();
    try {
        const { root, identity } = repository;
        const attempt = openCheckoutWorktrees(identity).forAttempt("older");
        const entry = await attempt.prepare({ planId, planName: "legacy", purpose: "execution", targetBranch: "main" });
        const registryPath = resolveProjectRuntimeLayout(root, { context: identity }).primary.worktreeRegistryPath;
        const registry: { version: number; entries: WorktreeRegistryEntry[] } = JSON.parse(
            await readFile(registryPath, "utf8"),
        );
        const original = registry.entries.find((row) => row.id === entry.id);
        ok(original?.checkoutId);
        delete original.checkoutId;
        await writeFile(registryPath, JSON.stringify(registry));
        await git(root, ["worktree", "remove", "--force", entry.path]);
        await git(root, ["worktree", "add", entry.path, entry.branch]);
        equal((await attempt.inspectGit()).kind, "unattached");
        equal((await projects.checkout.admit(entry.path, { context: identity })).kind, "existing");
        const note = join(entry.path, "unrelated");
        await writeFile(note, "Replacement checkout edits.\n");
        equal((await attempt.inspectGit()).kind, "unattached");
        await rejects(attempt.checkpoint({ phase: "implementation", planId }), /registrations/);
        equal(await git(entry.path, ["rev-parse", "HEAD"]), entry.baseCommit);
        equal(await readFile(note, "utf8"), "Replacement checkout edits.\n");
    } finally {
        await repository.cleanup();
    }
});

for (const location of ["physical path", "path alias", "relative Git path", "relative reftable path"] as const) {
    test(`deliberate rescue rebinds a missing worktree saved through a ${location}`, async (context) => {
        const repository = await openFixture();
        try {
            const { identity, root, home } = repository;
            const relative = location === "relative Git path" || location === "relative reftable path";
            if (relative) {
                const usage = await git(root, ["worktree", "add", "-h"]).catch((error) =>
                    error instanceof Error ? error.message : "",
                );
                if (!usage.includes("relative-paths")) {
                    context.skip("Git does not support relative worktrees.");
                    return;
                }
                await git(root, ["config", "worktree.useRelativePaths", "true"]);
            }
            if (location === "relative reftable path") {
                const usage = await git(root, ["refs", "migrate", "-h"]).catch((error) =>
                    error instanceof Error ? error.message : "",
                );
                if (!usage.includes("ref-format")) {
                    context.skip("Git does not support reftable migration.");
                    return;
                }
                await git(root, ["refs", "migrate", "--ref-format=reftable"]);
                equal(await git(root, ["rev-parse", "--show-ref-format"]), "reftable");
            }
            const originalRoot = join(home, "worktrees");
            const worktreeRoot = location === "path alias" ? join(home, "worktrees-alias") : originalRoot;
            const replacementRoot = join(home, "unrelated");
            await mkdir(originalRoot);
            await mkdir(replacementRoot);
            if (location === "path alias") await symlink(originalRoot, worktreeRoot, "dir");
            const attempt = openCheckoutWorktrees(identity).forAttempt("rescue");
            const entry = await attempt.prepare({
                planId,
                planName: "rescue",
                purpose: "execution",
                targetBranch: "main",
                worktreeRoot,
            });
            const original = await attempt.inspectGit();
            if (original.kind !== "attached") throw new Error("The original checkout is unavailable.");
            if (relative) {
                const admin = await git(entry.path, ["rev-parse", "--absolute-git-dir"]);
                equal(isAbsolute((await readFile(join(admin, "gitdir"), "utf8")).trimEnd()), false);
            }
            if (location === "relative Git path") {
                const include = join(root, ".git", "relative-worktrees-config");
                await writeFile(include, "[extensions]\n\trelativeWorktrees = true\n");
                await git(root, ["config", "--add", "include.path", include]);
                await git(root, ["config", "--unset", "extensions.relativeWorktrees"]);
                equal(await git(root, ["config", "--bool", "--get", "extensions.relativeWorktrees"]), "true");
                await rejects(git(root, ["config", "--local", "--bool", "--get", "extensions.relativeWorktrees"]));
            }
            const planPath = join(entry.path, "docs", "plans", "rescue.md");
            await mkdir(join(entry.path, "docs", "plans"), { recursive: true });
            await writeFile(
                planPath,
                `---\nplanId: ${planId}\nstatus: implemented\nworktreeId: ${entry.id}\n---\n# Rescue Plan\n`,
            );
            await git(entry.path, ["add", "docs/plans/rescue.md"]);
            await git(entry.path, ["commit", "-m", "Save execution evidence"]);
            const sourceCommit = await git(entry.path, ["rev-parse", "HEAD"]);
            await rm(entry.path, { recursive: true });
            const request = {
                ...entry,
                attemptId: entry.id,
                planId,
                sourceCommit,
                sourceRef: `refs/heads/${entry.branch}`,
                sourceKind: "recorded" as const,
            };

            if (location === "physical path") {
                const duplicate = join(replacementRoot, "second-checkout");
                const note = join(duplicate, "untracked-note");
                await git(root, ["worktree", "add", "--force", duplicate, entry.branch]);
                await writeFile(note, "Keep the other checkout's edits.\n");
                const registrations = await git(root, ["worktree", "list", "--porcelain"]);
                equal(
                    registrations.split("\n").filter((line) => line === `branch refs/heads/${entry.branch}`).length,
                    2,
                );
                await rejects(
                    recoverDetachedCheckout(identity, request),
                    /attached the execution branch to another checkout/,
                );
                await rejects(lstat(original.path), { code: "ENOENT" });
                equal(await git(root, ["worktree", "list", "--porcelain"]), registrations);
                equal(await git(duplicate, ["rev-parse", "HEAD"]), sourceCommit);
                equal(await readFile(note, "utf8"), "Keep the other checkout's edits.\n");
                await git(root, ["worktree", "remove", "--force", duplicate]);
            }

            if (location === "path alias") await rm(worktreeRoot);
            else await rmdir(worktreeRoot);
            await symlink(replacementRoot, worktreeRoot, "dir");
            await rejects(
                recoverDetachedCheckout(identity, request),
                /attached the execution branch to another checkout/,
            );
            await rejects(lstat(join(replacementRoot, basename(entry.path))), { code: "ENOENT" });
            await rejects(lstat(original.path), { code: "ENOENT" });
            equal(await git(root, ["rev-parse", entry.branch]), sourceCommit);

            await rm(worktreeRoot);
            if (location === "path alias") await symlink(originalRoot, worktreeRoot, "dir");
            await recoverDetachedCheckout(identity, request);
            const attachment = await attempt.inspectGit();
            if (attachment.kind !== "attached") throw new Error("The rescued checkout is unavailable.");
            equal(attachment.path, original.path);
            equal((await attempt.read())?.path, entry.path);
            equal(attachment.headCommit, sourceCommit);
            ok(attachment.checkoutId);
            ok(attachment.checkoutId !== original.checkoutId);
            equal((await attempt.recover()).kind, "unchanged");
        } finally {
            await repository.cleanup();
        }
    });
}

for (const conflict of ["content", "checkout path"] as const) {
    test(`a recorded branch with a conflicting Plan ${conflict} does not authorize reattachment`, async () => {
        const repository = await openFixture();
        try {
            const { root, identity } = repository;
            const attempt = openCheckoutWorktrees(identity).forAttempt("conflicting-rescue");
            await mkdir(join(root, "docs", "plans"), { recursive: true });
            await writeFile(
                join(root, "docs", "plans", "rescue.md"),
                `---\nplanId: ${planId}\nstatus: implemented\nworktreeId: conflicting-rescue\n---\n# Approved Plan\n`,
            );
            await git(root, ["add", "docs/plans/rescue.md"]);
            await git(root, ["commit", "-m", "Save the approved Plan"]);
            const worktree = await attempt.prepare({
                planId,
                planName: "rescue",
                purpose: "execution",
                targetBranch: "main",
            });
            await writeFile(
                join(worktree.path, "docs", "plans", "rescue.md"),
                conflict === "content"
                    ? "---\nplanId: other-plan\nstatus: implemented\n---\n# Different Plan\n"
                    : `---\nplanId: other-plan\nstatus: implemented\nworktreePath: ${join(root, "another-checkout")}\n---\n# Approved Plan\n`,
            );
            await git(worktree.path, ["add", "docs/plans/rescue.md"]);
            await git(worktree.path, ["commit", "-m", "Save conflicting Plan"]);
            const sourceCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
            await git(root, ["worktree", "remove", "--force", worktree.path]);

            await rejects(
                recoverDetachedCheckout(identity, {
                    ...worktree,
                    attemptId: worktree.id,
                    planId,
                    sourceRef: `refs/heads/${worktree.branch}`,
                    sourceKind: "recorded",
                }),
                /does not prove this Plan attempt/,
            );
            await rejects(readFile(join(worktree.path, "docs", "plans", "rescue.md")), { code: "ENOENT" });
            equal(await git(root, ["rev-parse", worktree.branch]), sourceCommit);
        } finally {
            await repository.cleanup();
        }
    });
}

test("conflicting retained controller evidence cannot be bypassed with an exact primary Plan pointer", async () => {
    const repository = await openFixture();
    try {
        const { root, identity } = repository;
        const attempt = openCheckoutWorktrees(identity).forAttempt("controller-conflict");
        await mkdir(join(root, "docs", "plans"), { recursive: true });
        await writeFile(
            join(root, "docs", "plans", "rescue.md"),
            `---\nplanId: ${planId}\nstatus: implemented\nworktreeId: controller-conflict\n---\n# Approved Plan\n`,
        );
        await git(root, ["add", "docs/plans/rescue.md"]);
        await git(root, ["commit", "-m", "Save the approved Plan"]);
        const worktree = await attempt.prepare({
            planId,
            planName: "rescue",
            purpose: "execution",
            targetBranch: "main",
        });
        await writeFile(
            join(worktree.path, "docs", "plans", "rescue.md"),
            "---\nplanId: stale-plan\nstatus: implemented\n---\n# Approved Plan\n",
        );
        await git(worktree.path, ["add", "docs/plans/rescue.md"]);
        await git(worktree.path, ["commit", "-m", "Save the stale-ID Plan copy"]);
        const sourceCommit = await git(worktree.path, ["rev-parse", "HEAD"]);
        await git(root, ["worktree", "remove", "--force", worktree.path]);

        const layout = resolveProjectRuntimeLayout(root, { context: identity });
        await mkdir(layout.primary.controllerPlansDir, { recursive: true });
        const controllerPath = join(layout.primary.controllerPlansDir, `${encodeURIComponent(planId)}.json`);
        const request = {
            ...worktree,
            attemptId: worktree.id,
            planId,
            sourceRef: `refs/heads/${worktree.branch}`,
            sourceKind: "recorded" as const,
        };
        for (const state of [
            { worktreeId: "another-attempt" },
            { documentWorktreeId: "another-attempt" },
            { worktreePath: join(root, "another-checkout") },
            { worktreeBranch: "worktree/other" },
            { worktreeBaseCommit: sourceCommit },
        ]) {
            const bytes = JSON.stringify({ version: 1, planId, planName: worktree.planName, state });
            await writeFile(controllerPath, bytes);
            await rejects(recoverDetachedCheckout(identity, request), /does not prove this Plan attempt/);
            equal(await readFile(controllerPath, "utf8"), bytes);
        }
        await rejects(readFile(join(worktree.path, "docs", "plans", "rescue.md")), { code: "ENOENT" });
        equal(await git(root, ["rev-parse", worktree.branch]), sourceCommit);
    } finally {
        await repository.cleanup();
    }
});

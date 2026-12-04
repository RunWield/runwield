import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizePlanId } from "@runwield/plan-storage-format";
import { projects, type ProjectLaunchContext } from "@runwield/projects";
import { defineGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { openCheckoutWorktrees } from "./worktrees.ts";
import { mergeExternalPublicationCheckout } from "./publication-git.ts";
import { checkoutWorktreeForPublication } from "./retained-worktrees.ts";
import { retireLostCheckout, restoreLostCheckoutRetirement } from "./retained-recovery.ts";
import { addEntry } from "./registry-driver.ts";

const repository = defineGitFixture(async (root) => {
    await writeFile(join(root, "file.txt"), "base\n");
    await git(root, ["add", "file.txt"]);
    await git(root, ["commit", "-m", "Create base"]);
});

const planId = normalizePlanId("stable-plan")!;

async function openFixture() {
    const root = await realpath(await repository.checkout());
    const home = await realpath(await mkdtemp(join(tmpdir(), "runwield-worktree-operations-")));
    const context: ProjectLaunchContext = {
        executionAccountHome: home,
        personalOwner: { kind: "execution-account", identity: home },
    };
    const admission = await projects.checkout.admit(root, { context });
    if (admission.kind !== "existing") throw new Error("Could not admit the test checkout.");
    const { identity } = admission;
    const attempt = openCheckoutWorktrees(identity).forAttempt("attempt");
    const execution = await attempt.prepare({
        planId,
        planName: "plan",
        purpose: "execution",
        targetBranch: "main",
    });
    return {
        execution,
        identity,
        root,
        attempt,
        async cleanup() {
            await rm(home, { recursive: true, force: true });
            await rm(root, { recursive: true, force: true });
        },
    };
}

async function commitFile(root: string, text: string): Promise<string> {
    await writeFile(join(root, "file.txt"), `${text}\n`);
    await git(root, ["add", "file.txt"]);
    await git(root, ["commit", "-m", text]);
    return (await git(root, ["rev-parse", "HEAD"])).trim();
}

test("retains a detached repair across reopened handles and checks the target before integrating it", async () => {
    const fixture = await openFixture();
    try {
        const { execution, identity, root, attempt } = fixture;
        await git(root, ["switch", "-c", "target"]);
        const targetCommit = await commitFile(root, "target");
        await git(root, ["switch", "main"]);
        await git(execution.path, ["add", ".gitignore"]);
        const sealedCommit = await commitFile(execution.path, "execution");
        const candidate = { targetBranch: "target", targetCommit, sealedCommit };
        const risk = await attempt.inspectIntegration(candidate);
        ok(risk.ok);
        ok(risk.warnings.some((warning) => warning.includes("possible conflicts")));

        const conflict = await attempt.integrate(candidate);
        equal(conflict.kind, "repair");
        if (conflict.kind !== "repair") throw new Error("Expected a repair checkout.");
        equal(conflict.detached, true);
        equal((await git(conflict.repairDirectory, ["rev-parse", "MERGE_HEAD"])).trim(), sealedCommit);
        await writeFile(join(conflict.repairDirectory, "file.txt"), "resolved\n");
        await git(conflict.repairDirectory, ["add", "file.txt"]);

        const resumed = openCheckoutWorktrees(identity).forAttempt("attempt");
        const repairCandidate = { ...candidate, integrationId: conflict.integrationId };
        await git(root, ["update-ref", "refs/heads/target", sealedCommit, targetCommit]);
        const changed = await resumed.integrate(repairCandidate);
        equal(changed.kind, "changed");
        equal(await readFile(join(conflict.repairDirectory, "file.txt"), "utf8"), "resolved\n");
        await git(root, ["update-ref", "refs/heads/target", targetCommit, sealedCommit]);

        const integrated = await resumed.integrate(repairCandidate);
        equal(integrated.kind, "integrated");
        if (integrated.kind !== "integrated") throw new Error("Expected the repaired merge.");
        equal(integrated.targetBefore, targetCommit);
        equal((await git(root, ["rev-parse", "target"])).trim(), integrated.targetAfter);
        equal((await git(root, ["show", "target:file.txt"])).trim(), "resolved");
        equal((await git(root, ["branch", "--show-current"])).trim(), "main");
        await rejects(readFile(join(conflict.repairDirectory, "file.txt")), { code: "ENOENT" });
        deepEqual(await resumed.integrate(repairCandidate), integrated);
        const changedReplay = await resumed.integrate({ ...repairCandidate, targetCommit: integrated.targetAfter });
        equal(changedReplay.kind, "changed");
        equal(await git(root, ["rev-parse", "target"]), integrated.targetAfter);

        await git(root, ["worktree", "add", "--detach", conflict.repairDirectory, integrated.targetAfter]);
        await rejects(resumed.integrate(repairCandidate), /original Git registration/);
        equal(await readFile(join(conflict.repairDirectory, "file.txt"), "utf8"), "resolved\n");
    } finally {
        await fixture.cleanup();
    }
});

test("a recreated detached checkout cannot resume or impersonate the saved repair", async () => {
    const fixture = await openFixture();
    try {
        const { execution, identity, root, attempt } = fixture;
        await git(root, ["switch", "-c", "target"]);
        const targetCommit = await commitFile(root, "target");
        await git(root, ["switch", "main"]);
        await git(execution.path, ["add", ".gitignore"]);
        const sealedCommit = await commitFile(execution.path, "execution");
        const candidate = { targetBranch: "target", targetCommit, sealedCommit };
        const repair = await attempt.integrate(candidate);
        if (repair.kind !== "repair") throw new Error("Expected a detached conflict.");
        const originalRegistration = await git(repair.repairDirectory, ["rev-parse", "--absolute-git-dir"]);
        await git(root, ["worktree", "remove", "--force", "--force", repair.repairDirectory]);
        await git(root, [
            "worktree",
            "add",
            "--detach",
            "--lock",
            "--reason",
            "independent work",
            repair.repairDirectory,
            targetCommit,
        ]);
        equal(await git(repair.repairDirectory, ["rev-parse", "--absolute-git-dir"]), originalRegistration);
        await writeFile(join(repair.repairDirectory, "user-file.txt"), "leave the replacement intact\n");

        const reopened = openCheckoutWorktrees(identity).forAttempt("attempt");
        const inspection = await reopened.inspectIntegration(candidate);
        equal(inspection.ok, false);
        equal(inspection.repairDirectory, undefined);
        ok(inspection.failures.some((failure) => failure.includes("original Git registration")));
        await rejects(
            reopened.integrate({ ...candidate, integrationId: repair.integrationId }),
            /original Git registration/,
        );
        equal(await git(root, ["rev-parse", "target"]), targetCommit);
        equal(await git(repair.repairDirectory, ["rev-parse", "HEAD"]), targetCommit);
        equal(await readFile(join(repair.repairDirectory, "user-file.txt"), "utf8"), "leave the replacement intact\n");
    } finally {
        await fixture.cleanup();
    }
});

test("recognizes the recorded primary merge and continues from its staged repair", async () => {
    const fixture = await openFixture();
    try {
        const { execution, identity, root, attempt } = fixture;
        await git(root, ["add", ".gitignore"]);
        const targetCommit = await commitFile(root, "primary target");
        await git(execution.path, ["add", ".gitignore"]);
        const sealedCommit = await commitFile(execution.path, "execution");
        const candidate = { targetBranch: "main", targetCommit, sealedCommit };
        const first = await attempt.integrate(candidate);
        equal(first.kind, "repair");
        if (first.kind !== "repair") throw new Error("Expected a repair checkout.");
        equal(first.detached, false);
        equal(first.repairDirectory, root);
        equal((await git(root, ["rev-parse", "HEAD"])).trim(), targetCommit);
        equal((await git(root, ["rev-parse", "MERGE_HEAD"])).trim(), sealedCommit);
        equal((await attempt.inspectIntegration(candidate)).repairDirectory, root);

        await writeFile(join(first.repairDirectory, "file.txt"), "repaired\n");
        await git(first.repairDirectory, ["add", "file.txt"]);
        const resumed = openCheckoutWorktrees(identity).forAttempt("attempt");
        const result = await resumed.integrate({ ...candidate, integrationId: first.integrationId });
        equal(result.kind, "integrated");
        if (result.kind !== "integrated") throw new Error("Expected the repaired merge.");
        equal(result.updatedPrimaryCheckout, true);
        equal((await git(root, ["rev-parse", "HEAD"])).trim(), result.targetAfter);
        equal(await readFile(join(root, "file.txt"), "utf8"), "repaired\n");
    } finally {
        await fixture.cleanup();
    }
});

test("recreation preserves an unmerged rescue branch and reuses its replacement reservation", async () => {
    const fixture = await openFixture();
    try {
        const { execution, identity, root, attempt } = fixture;
        const rescue = await commitFile(execution.path, "unique work");
        const request = {
            planId,
            planName: "plan",
            originalBranch: execution.branch,
            originalPath: execution.path,
            originalBaseCommit: execution.baseCommit,
            replacementAttemptId: "replacement",
            baseCommit: execution.baseCommit,
        };
        await rejects(attempt.recreate({ ...request, baseCommit: rescue }), /original recorded base/);
        equal((await git(execution.path, ["rev-parse", "HEAD"])).trim(), rescue);
        equal((await attempt.read())?.status, "active");
        const replacement = await attempt.recreate(request);
        equal(replacement.retiredBranch, "retained");
        equal((await git(root, ["rev-parse", execution.branch])).trim(), rescue);
        equal((await git(replacement.path, ["rev-parse", "HEAD"])).trim(), request.baseCommit);
        const reopened = openCheckoutWorktrees(identity).forAttempt("attempt");
        deepEqual(await reopened.recreate(request), replacement);
        await mkdir(execution.path);
        await writeFile(join(execution.path, "user-file"), "kept\n");
        await rejects(reopened.recreate(request), /attached execution worktree|reappeared/);
        equal(await readFile(join(execution.path, "user-file"), "utf8"), "kept\n");
    } finally {
        await fixture.cleanup();
    }
});

test("confirmed User Verified cleanup leaves an unmerged branch and refuses an unrelated path", async () => {
    const fixture = await openFixture();
    try {
        const { execution, root, attempt } = fixture;
        const branchHead = await commitFile(execution.path, "branch work");
        const decision = {
            kind: "user_verified",
            planId,
            acceptedRevision: "accepted",
            expected: { path: execution.path, branch: execution.branch, baseCommit: execution.baseCommit },
        } as const;
        const unauthorized = await attempt.cleanup(decision);
        equal(unauthorized.worktree, "blocked");
        const authorization = {
            planId,
            status: "abandoned",
            expectedStatus: "active",
            userVerifiedRevision: decision.acceptedRevision,
        } as const;
        const recorded = await attempt.recordOutcome(authorization);
        equal((await attempt.recordOutcome(authorization)).updatedAt, recorded.updatedAt);
        const stale = await attempt.cleanup({ ...decision, acceptedRevision: "superseded" });
        equal(stale.worktree, "blocked");
        equal((await attempt.read())?.status, "abandoned");
        equal((await git(execution.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(), execution.branch);
        await git(root, ["worktree", "move", execution.path, `${execution.path}-moved`]);
        await mkdir(execution.path);
        await writeFile(join(execution.path, "unrelated"), "keep this\n");
        const blocked = await attempt.cleanup(decision);
        equal(blocked.worktree, "blocked");
        equal(await readFile(join(execution.path, "unrelated"), "utf8"), "keep this\n");

        await rm(execution.path, { recursive: true });
        await git(root, ["worktree", "move", `${execution.path}-moved`, execution.path]);
        await writeFile(join(execution.path, "scratch"), "discarded\n");
        const cleaned = await attempt.cleanup(decision);
        equal(cleaned.worktree, "removed");
        equal(cleaned.branch, "retained");
        const repeated = await attempt.cleanup(decision);
        equal(repeated.worktree, "removed");
        equal(repeated.branch, "retained");
        equal((await git(root, ["rev-parse", execution.branch])).trim(), branchHead);
    } finally {
        await fixture.cleanup();
    }
});

test("an omitted publication attempt ID cannot bypass a registered checkout", async () => {
    const fixture = await openFixture();
    try {
        const { execution, root } = fixture;
        const request = {
            projectRoot: root,
            executionBranch: execution.branch,
            executionCwd: execution.path,
            planName: execution.planName,
        };
        await projects.launch.withContext(fixture.identity, async () => {
            const bound = await checkoutWorktreeForPublication(request);
            equal((await bound?.read())?.id, execution.id);
            await rejects(
                checkoutWorktreeForPublication({ ...request, executionAttemptId: "different" }),
                /registered execution worktree/,
            );
            await rejects(
                mergeExternalPublicationCheckout({
                    kind: "unregistered_checkout",
                    ...request,
                    targetBranch: "main",
                    preservePlanPaths: [],
                    targetCommit: execution.baseCommit,
                    sealedExecutionCommit: execution.baseCommit,
                }),
                /registered execution worktree/,
            );
        });
    } finally {
        await fixture.cleanup();
    }
});

test("a lost-checkout rollback leaves a newer User Verified authorization intact", async () => {
    const fixture = await openFixture();
    try {
        const { execution, root, attempt } = fixture;
        await git(root, ["worktree", "remove", "--force", execution.path]);
        await git(root, ["branch", "-D", execution.branch]);
        await projects.launch.withContext(fixture.identity, async () => {
            const retirement = await retireLostCheckout(root, {
                id: execution.id,
                planId,
                planName: execution.planName,
            });
            ok(retirement);
            await attempt.recordOutcome({ planId, status: "abandoned", userVerifiedRevision: "verified" });
            await rejects(restoreLostCheckoutRetirement(root, retirement), /newer record was kept/);
            equal((await attempt.read())?.status, "abandoned");
        });
    } finally {
        await fixture.cleanup();
    }
});

test("a dirty older checkout containing the Plan still needs its independent attempt binding", async () => {
    const fixture = await openFixture();
    try {
        const { identity, root } = fixture;
        const legacyPlanId = normalizePlanId("legacy-plan")!;
        const planPath = join("docs", "plans", "legacy.md");
        await mkdir(join(root, "docs", "plans"), { recursive: true });
        await writeFile(join(root, planPath), "---\nplanId: legacy-plan\n---\n# Legacy Plan\n");
        await git(root, ["add", planPath]);
        await git(root, ["commit", "-m", "Save the legacy Plan without a worktree binding"]);
        const baseCommit = await git(root, ["rev-parse", "HEAD"]);
        const path = join(identity.executionAccountHome, "retained");
        const branch = "worktree/retained";
        await git(root, ["worktree", "add", "-b", branch, path, baseCommit]);
        await projects.launch.withContext(identity, async () => {
            const checkout = await projects.checkout.admit(path);
            equal(checkout.kind, "existing");
            await addEntry(root, {
                id: "retained",
                planId: legacyPlanId,
                planName: "legacy",
                status: "completed",
                path,
                branch,
                baseBranch: "main",
                baseRef: "main",
                baseCommit,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            });
        });
        const note = join(path, "notes.txt");
        await writeFile(note, "Preserve work without an independent binding.\n");

        const attempt = openCheckoutWorktrees(identity).forAttempt("retained");
        equal((await attempt.inspectGit()).kind, "attached");
        const result = await attempt.cleanup({ kind: "abandonment", planId: legacyPlanId });
        equal(result.worktree, "blocked");
        ok(result.details.some((detail) => detail.includes("does not prove")));
        equal(await readFile(note, "utf8"), "Preserve work without an independent binding.\n");
    } finally {
        await fixture.cleanup();
    }
});

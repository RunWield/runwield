import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { planRevision, type Plan } from "@runwield/plan-store";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { finalizePlanImplementation } from "./implementation-checkpoint.ts";
import { loadPlanActionEvidence } from "./plan-actions.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { ValidationHostShutdown, type ValidationHostRequest } from "./host-contract.ts";
import { readValidationCheckpoint, type ValidationAttemptCheckpoint } from "./validation-attempt.ts";
import {
    readValidationHostRepairDiff,
    readValidationHostRequest,
    runValidationAttempt,
} from "./validation-supervisor.ts";
import { buildValidationUserMessage } from "./validation-user-messages.ts";
import { CI_REPAIR_CYCLES } from "./validation-policy.ts";
import { workflowSegmentHandoffs } from "./segment-handoff.ts";
import { planTriage } from "./state.ts";
import { workflowValidationCommand } from "./validation-command.ts";
import {
    choose,
    conflictRepairWithHook,
    directDelivery,
    finishRepair,
    gitExecutionFixture,
    gitValidationFixture,
    publicationHooks,
    request,
    reviewedPublication,
    verdict,
} from "../../test-support/fixtures/workflow-validation.ts";

test("CORE-PUB-23: source sealing publishes hook edits without another validation round", async (t) => {
    const { root, git, plans, plan, workspace, args } = await gitValidationFixture(t);
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    setExactProjectCustomSetting("codereview", "always", root);
    const gitDir = git(root, "rev-parse", "--absolute-git-dir");
    await workflowValidationCommand.save(
        root,
        'cat source.txt >> "$(git rev-parse --path-format=absolute --git-common-dir)/checked"',
    );
    const hooks = join(root, ".git", "hooks");
    git(root, "config", "core.hooksPath", hooks);
    await writeFile(
        join(hooks, "pre-commit"),
        "#!/bin/sh\nset -e\nprintf 'formatted\\n' > source.txt\ngit add source.txt\n",
        {
            mode: 0o755,
        },
    );
    await writeFile(join(workspace.path, "source.txt"), "unformatted\n");
    const first = request(await runValidationAttempt(args), "reviewer");
    const expectedTree = readValidationCheckpoint(await plans.get(plan.id))?.tree;
    const approve = (review: typeof first) =>
        runValidationAttempt({
            ...args,
            hostResume: {
                kind: "reviewer",
                identity: review.identity,
                outcome: { approved: true },
                coverage: [{ scope: "full", path: "source.txt", start: 0, end: Buffer.byteLength(review.fullDiff) }],
            },
        });
    const approveCodeReview = async (review: typeof first) => {
        const decision = request(await approve(review), "decision");
        assert.equal(decision.interaction.type, "code_review");
        return runValidationAttempt({
            ...args,
            hostResume: { kind: "decision", identity: decision.identity, answer: { outcome: "approved" } },
        });
    };
    assert.match(first.fullDiff, /\+unformatted/);
    const published = await approveCodeReview(first);
    assert.equal(published.kind, "verified", published.reason ?? "Expected verified delivery.");
    const saved = await plans.get(plan.id);
    assert.equal(saved.validationCounts?.ciRuns, 1);
    assert.equal(saved.validationCounts?.fullReviews, 1);
    assert.equal(readFileSync(join(gitDir, "checked"), "utf8"), "unformatted\n");
    const delivery = saved.state.publication;
    assert.ok(delivery.status === "published");
    assert.equal(git(root, "show", "main:source.txt"), "formatted");
    assert.deepEqual(delivery.hookAdjustments, [
        {
            site: "source_seal",
            files: ["source.txt"],
            expectedTree,
            committedTree: git(root, "rev-parse", `${delivery.commit}^{tree}`),
        },
    ]);
});

async function checkpointFixture(t: TestContext) {
    const fixture = await gitExecutionFixture(t);
    const { project, plan, args } = fixture;
    return {
        ...fixture,
        complete: (expectedPlanRevision?: string) =>
            finalizePlanImplementation({
                expectedPlanRevision,
                executionReport: "Updated source.txt.",
                executionContext: {
                    project,
                    writer: args.writer,
                    executionId: args.expectedExecutionId,
                    triageMeta: planTriage(plan),
                },
            }),
    };
}

test("CORE-VAL-23: a rejected implementation checkpoint preserves the attempt and hook output", async (t) => {
    const { root, git, workspace, plans, plan, complete } = await checkpointFixture(t);
    await publicationHooks(root, git)("pre-commit", "echo 'fix source.txt' >&2; exit 1");
    await writeFile(join(workspace.path, "source.txt"), "rejected\n");
    const head = git(workspace.path, "rev-parse", "HEAD");
    const outcome = await complete();
    assert.match(JSON.stringify(outcome), /fix source\.txt/);
    assert.equal(git(workspace.path, "rev-parse", "HEAD"), head);
    const saved = await plans.get(plan.id);
    assert.equal(saved.state.status, "in_progress");
    assert.equal(readValidationCheckpoint(saved)?.step, "checkpoint");
    assert.equal(readValidationCheckpoint(saved)?.nextPhase, "mechanical");
});

for (const restage of [true, false]) {
    test(`implementation checkpoint hook adjustment reaches a fast-forward publication receipt (${restage ? "re-staged" : "unstaged"})`, async (t) => {
        const { root, git, workspace, plans, plan, args, complete } = await checkpointFixture(t);
        await workflowExecutionPreferences.update(root, "project", {
            key: "autoMergePlansIntoTargetBranch",
            enabled: true,
        });
        await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: true });
        await workflowValidationCommand.save(root, "grep -qx formatted source.txt");
        const counter = join(root, ".git", "hook-count");
        await publicationHooks(root, git)(
            "pre-commit",
            `echo run >> '${counter}'; printf 'formatted\\n' > source.txt${restage ? "; git add source.txt" : ""}`,
        );
        await writeFile(join(workspace.path, "source.txt"), "unformatted\n");
        git(workspace.path, "add", "source.txt");
        const expectedTree = git(workspace.path, "write-tree");
        const implementation = await complete();
        assert.ok(implementation.implementationCommit);
        const adjustment = {
            site: "implementation_checkpoint",
            files: ["source.txt"],
            expectedTree,
            committedTree: git(workspace.path, "rev-parse", "HEAD^{tree}"),
        };
        assert.deepEqual(implementation.adjustment, adjustment);
        assert.deepEqual(await complete(), implementation);
        assert.equal(git(workspace.path, "rev-parse", "HEAD"), implementation.implementationCommit);
        const reviewer = request(await runValidationAttempt(args), "reviewer");
        const recorder = request(
            await runValidationAttempt({ ...args, hostResume: verdict(reviewer, { approved: true }) }),
            "recorder",
        );
        assert.match(recorder.prompt, new RegExp(`source\\.txt[^\n]*${expectedTree}[^\n]*${adjustment.committedTree}`));
        const saved = await plans.get(plan.id);
        assert.equal(saved.validationCounts?.ciRuns, 1);
        assert.equal(saved.validationCounts?.fullReviews, 1);
        assert.equal(git(root, "show", "main:source.txt"), "formatted");
        assert.equal(git(root, "rev-parse", "main"), implementation.implementationCommit);
        assert.equal(await readFile(counter, "utf8"), "run\n");
        assert.ok(saved.state.publication.status === "published");
        assert.deepEqual(saved.state.publication.hookAdjustments, [adjustment]);
    });
}

test("implementation checkpoint resumes an interrupted fold without running the hook twice", async (t) => {
    const { root, git, workspace, plans, plan, complete } = await checkpointFixture(t);
    const install = publicationHooks(root, git);
    const counter = join(root, ".git", "hook-count");
    await install("pre-commit", `echo run >> '${counter}'; printf 'formatted\\n' > source.txt`);
    await install(
        "reference-transaction",
        `
        [ "$1" = prepared ] || exit 0
        while read -r old new ref; do
            if [ "$(git show "$new:source.txt" 2>/dev/null || true)" = formatted ]; then
                echo 'interrupted fold' >&2
                exit 1
            fi
        done`,
    );
    await writeFile(join(workspace.path, "source.txt"), "unformatted\n");
    const issuedRevision = planRevision(await plans.get(plan.id));
    await assert.rejects(complete(issuedRevision), /interrupted fold/);
    const saved = await plans.get(plan.id);
    const checkpoint = readValidationCheckpoint(saved);
    assert.equal(saved.state.status, "in_progress");
    assert.equal(checkpoint?.step, "checkpoint");
    assert.equal(checkpoint?.nextPhase, "mechanical");
    assert.equal(checkpoint?.implementationCheckpoint?.fold?.commit, git(workspace.path, "rev-parse", "HEAD"));
    await install("reference-transaction", "exit 0");
    const resumed = await complete(issuedRevision);
    assert.equal(resumed.adjustment?.committedTree, git(workspace.path, "rev-parse", "HEAD^{tree}"));
    assert.equal(git(workspace.path, "show", "HEAD:source.txt"), "formatted");
    assert.equal(await readFile(counter, "utf8"), "run\n");
    assert.equal(readValidationCheckpoint(await plans.get(plan.id))?.implementationCheckpoint, undefined);
});

test("CORE-VAL-23: pending repair does not rerun hooks and drift re-enters the checkpoint before CI", async (t) => {
    const { root, git, workspace, plans, plan, args, complete } = await checkpointFixture(t);
    const counter = join(root, ".git", "hook-count");
    await publicationHooks(root, git)(
        "pre-commit",
        `echo run >> '${counter}'; grep -qx fixed source.txt || { echo 'fix source.txt' >&2; exit 1; }`,
    );
    await workflowValidationCommand.save(root, 'test "$(git show HEAD:source.txt)" = fixed');
    await writeFile(join(workspace.path, "source.txt"), "rejected\n");
    assert.ok((await complete()).hookRejected);
    let result = await runValidationAttempt(args);
    for (let index = 0; index < CI_REPAIR_CYCLES; index++) {
        const repair = request(result, "repair");
        const before = await plans.get(plan.id);
        const runs = await readFile(counter, "utf8");
        assert.match((await complete()).hookRejected?.output ?? "", /fix source/);
        assert.equal(await readFile(counter, "utf8"), runs);
        assert.deepEqual((await plans.get(plan.id)).validationCounts, before.validationCounts);
        result = await runValidationAttempt({
            ...args,
            hostResume: { kind: "task_completed", identity: repair.identity, report: "Retry." },
        });
    }
    assert.equal(request(result, "decision").identity.key, "ci_limit");
    const exhausted = await plans.get(plan.id);
    assert.equal(exhausted.state.status, "in_progress");
    assert.equal(exhausted.validationCounts?.ciRepairs, CI_REPAIR_CYCLES);
    assert.equal(exhausted.validationCounts?.ciRuns, 0);
    assert.ok((await complete()).hookRejected);
    assert.equal(await readFile(counter, "utf8"), "run\n".repeat(CI_REPAIR_CYCLES + 1));
    await writeFile(join(workspace.path, "source.txt"), "fixed\n");
    request(await runValidationAttempt(args), "reviewer");
    const checked = await plans.get(plan.id);
    assert.equal(checked.state.status, "implemented");
    assert.equal(checked.validationCounts?.ciRuns, 1);
    assert.equal(git(workspace.path, "show", "HEAD:source.txt"), "fixed");
});

test("publication Git errors report a pause without asking users to repair a hook", () => {
    for (const stage of ["candidate_checkpoint", "candidate_sealing"] as const) {
        const message = buildValidationUserMessage({ kind: "publication_blocked", stage, planName: "Example" });
        assert.match(message, /Example.*Git error/);
        assert.doesNotMatch(message, /fix|retry|hook/i);
    }
    assert.doesNotMatch(
        readFileSync(new URL("../session-runtime/active-agent-handler.ts", import.meta.url), "utf8"),
        /Workflow halted before validation because the implementation checkpoint failed/,
    );
});

test("a re-staging hook does not block publication of a conflict repair", async (t) => {
    const { root, git, repair, source, target, expectedTree, complete, saved } = await conflictRepairWithHook(
        t,
        "printf 'formatted\\n' > source.txt\ngit add source.txt",
    );
    const before = (await saved()).validationCounts;
    assert.equal(before?.ciRuns, 1);
    assert.equal(before?.fullReviews, 1);
    const recorder = request(await complete(repair), "recorder");
    const delivered = await saved();
    assert.equal(delivered.state.status, "verified");
    assert.equal(delivered.validationCounts?.ciRuns, before.ciRuns);
    assert.equal(delivered.validationCounts?.fullReviews, before.fullReviews);
    const commit = git(root, "rev-parse", "main");
    const committedTree = git(root, "rev-parse", "main^{tree}");
    assert.equal(git(root, "show", "-s", "--format=%P", commit), `${target} ${source}`);
    assert.equal(git(root, "show", "main:source.txt"), "formatted");
    assert.deepEqual(delivered.state.publication, {
        status: "published",
        landingBranch: "main",
        commit,
        hookAdjustments: [{ site: "repair_seal", files: ["source.txt"], expectedTree, committedTree }],
    });
    assert.match(
        recorder.prompt,
        new RegExp(`Published commit .*\\n[^\\n]*source\\.txt[^\\n]*${expectedTree}[^\\n]*${committedTree}`),
    );
});

for (const rejectAgain of [false, true]) {
    test(`CORE-PUB-25: a rejected repair seal ${rejectAgain ? "shares the publication repair limit" : "gives the Engineer the hook output"}`, async (t) => {
        const { root, git, repair, source, target, expectedTree, advance, complete, saved } =
            await conflictRepairWithHook(
                t,
                `
            ${rejectAgain ? "" : "test ! -f .wld/rejected || exit 0\nmkdir -p .wld\ntouch .wld/rejected"}
            printf 'formatter stdout\\n'
            printf 'lint failed on source.txt\\n' >&2
            printf 'hook touched the staged file\\n' > source.txt
            git add source.txt
            exit 1
        `,
            );
        const retry = request(await complete(repair), "repair");
        assert.equal(retry.cwd, repair.cwd);
        assert.notEqual(retry.repairGeneration, repair.repairGeneration);
        assert.match(retry.prompt, /formatter stdout/);
        assert.match(retry.prompt, /lint failed on source\.txt/);
        assert.doesNotMatch(retry.prompt, /conflict|remaining resolutions/i);
        const json = (await saved()).validationCheckpoint;
        assert.ok(json);
        const checkpoint: ValidationAttemptCheckpoint = JSON.parse(json);
        assert.equal(checkpoint.publicationRepair?.unresolvedCompletions, 1);
        assert.equal(git(retry.cwd, "write-tree"), expectedTree);
        assert.equal(git(retry.cwd, "rev-parse", "HEAD"), target);
        assert.equal(git(retry.cwd, "rev-parse", "MERGE_HEAD"), source);
        await writeFile(join(retry.cwd, "source.txt"), "fixed\n");
        git(retry.cwd, "add", "source.txt");
        const result = await complete(retry);
        if (rejectAgain) {
            assert.equal(result.kind, "paused");
            assert.match(result.reason ?? "", /Two publication repairs/);
            assert.equal((await advance()).reason, result.reason);
            assert.equal(git(root, "rev-parse", "main"), target);
        } else {
            request(result, "recorder");
            assert.equal((await saved()).state.status, "verified");
            assert.equal(git(root, "show", "main:source.txt"), "fixed");
        }
    });
}

test("CORE-PUB-23: a clean staging merge runs a pre-commit-only hook", async (t) => {
    const { root, git, target, source, install, approve, review, saved } = await reviewedPublication(
        t,
        "staging_merge",
    );
    const counter = join(root, ".git", "hook-runs");
    await install(
        "pre-commit",
        `printf 'run\\n' >> '${counter}'
printf 'formatted\\n' > source.txt
git add source.txt`,
    );
    request(await approve(review), "recorder");
    assert.equal(await readFile(counter, "utf8"), "run\n");
    assert.equal(git(root, "show", "main:source.txt"), "formatted");
    assert.equal(git(root, "show", "-s", "--format=%P", "main"), `${target} ${source}`);
    const publication = (await saved()).state.publication;
    assert.equal(publication.status, "published");
    assert.deepEqual(
        publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
        [{ site: "staging_merge", files: ["source.txt"] }],
    );
});

test("CORE-PUB-22: a clean staging merge runs pre-merge-commit and pre-commit once each", async (t) => {
    const { root, git, target, source, install, approve, review, saved } = await reviewedPublication(
        t,
        "staging_merge",
    );
    const hookNames = ["pre-merge-commit", "pre-commit"];
    for (const hook of hookNames) {
        const counter = join(root, ".git", `${hook}-runs`);
        await install(hook, `printf '1\\n' >> '${counter}'\nprintf '${hook}\\n' >> source.txt\ngit add source.txt`);
    }

    request(await approve(review), "recorder");
    assert.match(git(root, "show", "main:source.txt"), /\npre-merge-commit\npre-commit$/);
    assert.equal(git(root, "show", "-s", "--format=%P", "main"), `${target} ${source}`);
    const { publication } = (await saved()).state;
    assert.equal(publication.status, "published");
    assert.deepEqual(publication.hookAdjustments, [
        {
            site: "staging_merge",
            files: ["source.txt"],
            expectedTree: git(root, "merge-tree", "--write-tree", "--no-messages", target, source),
            committedTree: git(root, "rev-parse", "main^{tree}"),
        },
    ]);
    for (const hook of hookNames) assert.equal(await readFile(join(root, ".git", `${hook}-runs`), "utf8"), "1\n");
});

test("CORE-PUB-27: overlapping setup and hook edits publish in one commit", async (t) => {
    const { root, git, review, approve, install, saved } = await reviewedPublication(
        t,
        "staging_merge",
        "before\ntwo\nthree\nfour\nfive\nsix\n",
    );
    setExactProjectCustomSetting("worktree_setup_command", "printf 'setup-edit\\n' >> notes.txt", root);
    await install(
        "pre-commit",
        "grep -qx setup-edit notes.txt && printf 'hook-edit\\n' >> notes.txt && git add notes.txt",
    );
    request(await approve(review), "recorder");
    assert.match(git(root, "show", "main:notes.txt"), /^after\n[\s\S]*\nsetup-edit\nhook-edit$/);
    const publication = (await saved()).state.publication;
    assert.equal(publication.status, "published");
    const adjustments = publication.hookAdjustments;
    assert.deepEqual(
        adjustments?.map(({ site, files }) => ({ site, files })),
        [
            { site: "setup", files: ["notes.txt"] },
            { site: "staging_merge", files: ["notes.txt"] },
        ],
    );
    assert.equal(adjustments?.[0]?.committedTree, adjustments?.[1]?.expectedTree);
});

test("CORE-PUB-29: a moved landing branch after a failed publish merges again", async (t) => {
    const { root, git, target, source, review, approve, advance, install, saved } = await reviewedPublication(
        t,
        "staging_merge",
    );
    await directDelivery(root);
    const next = git(root, "commit-tree", `${target}^{tree}`, "-p", target, "-m", "New landing tip");
    await install(
        "pre-commit",
        `if test "$(git rev-parse main)" = ${target}; then git update-ref refs/heads/main ${next} ${target}; fi`,
    );
    const first = await approve(review);
    assert.equal(first.kind, "paused", first.reason ?? "Expected publication to stop at the moved ref.");
    assert.equal(git(root, "rev-parse", "main"), next);
    const staged = readValidationCheckpoint(await saved())?.stagingMerge;
    assert.ok(staged?.commit);
    const result = await advance();
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    assert.equal(git(root, "show", "-s", "--format=%P", "main"), `${next} ${source}`);
});

test("CORE-PUB-27: approved setup edits are recorded in the next commit", async (t) => {
    const { root, git, approve, review, saved, install } = await reviewedPublication(t, "staging_merge");
    setExactProjectCustomSetting("worktree_setup_command", "printf 'installed.txt\\n' >> .gitignore", root);
    await install("pre-commit", "grep -qx installed.txt .gitignore || exit 1\nprintf 'formatted\\n' > source.txt");
    const result = await approve(review);
    const plan = await saved();
    const publication = plan.state.publication;
    assert.ok(publication.status === "published", JSON.stringify(result));
    assert.match(git(root, "show", "main:.gitignore"), /installed\.txt/);
    assert.equal(git(root, "show", "main:source.txt"), "formatted");
    assert.deepEqual(
        publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
        [
            { site: "setup", files: [".gitignore"] },
            { site: "staging_merge", files: ["source.txt"] },
        ],
    );
    assert.equal(publication.hookAdjustments?.[0].committedTree, publication.hookAdjustments?.[1].expectedTree);
    assert.equal(plan.validationCounts?.ciRuns, 1);
    assert.equal(plan.validationCounts?.fullReviews, 1);
});

test("CORE-PUB-27: failed staging setup gives the repair turn the command output", async (t) => {
    const { root, git, approve, review, saved, advance } = await reviewedPublication(t, "staging_merge");
    const command = "test -f setup-fixed || { echo setup-out; echo setup-err >&2; exit 7; }";
    setExactProjectCustomSetting("worktree_setup_command", command, root);
    const repair = request(await approve(review), "repair");
    assert.ok(repair.prompt.includes(command));
    assert.match(repair.prompt, /^Setup output:\nsetup-out\n+setup-err$/m);
    assert.doesNotMatch(repair.prompt, /merge conflict/i);
    await writeFile(join(repair.cwd, "setup-fixed"), "repair landed\n");
    await advance({ kind: "task_completed", identity: repair.identity, report: "Added the file needed by setup." });
    assert.equal(git(root, "show", "main:setup-fixed"), "repair landed");
    const plan = await saved();
    assert.ok(plan.state.publication.status === "published");
    assert.deepEqual(
        plan.state.publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
        [{ site: "setup", files: ["setup-fixed"] }],
    );
    assert.equal(plan.validationCounts?.ciRuns, 1);
    assert.equal(plan.validationCounts?.fullReviews, 1);
});

test("CORE-PUB-27: a setup-only repair checkpoint resumes after Git starts the merge", async (t) => {
    const { root, git, approve, review, saved, advance, args, source, target } = await reviewedPublication(
        t,
        "staging_merge",
    );
    setExactProjectCustomSetting("worktree_setup_command", "test -f setup-fixed", root);
    const repair = request(await approve(review), "repair");
    await writeFile(join(repair.cwd, "setup-fixed"), "repaired setup\n");
    const sealed = await runValidationAttempt({
        ...args,
        hostResume: finishRepair(repair),
        singleStep: true,
    });
    assert.equal(sealed.continueValidation, true);
    const before = readValidationCheckpoint(await saved())?.stagingMerge;
    assert.equal(before?.setupAdjustment?.expectedTree, git(root, "rev-parse", `${target}^{tree}`));
    assert.deepEqual(before?.setupAdjustment?.files, ["setup-fixed"]);

    // Recreate the Git state after merge --no-commit but before RunWield applied the setup tree.
    git(repair.cwd, "restore", "--source=HEAD", "--staged", "--worktree", "--", "setup-fixed");
    git(repair.cwd, "merge", "--no-ff", "--no-commit", source);
    assert.notEqual(git(repair.cwd, "write-tree"), before?.setupAdjustment?.committedTree);
    request(await advance(), "recorder");
    assert.equal(git(root, "show", "main:source.txt"), "after");
    assert.equal(git(root, "show", "main:setup-fixed"), "repaired setup");
    const { publication } = (await saved()).state;
    assert.ok(publication.status === "published");
    assert.deepEqual(
        publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
        [{ site: "setup", files: ["setup-fixed"] }],
    );
});

test("CORE-PUB-27: staging setup retries use a repair-edited command", async (t) => {
    const { root, git, approve, review, saved, advance } = await reviewedPublication(t, "staging_merge");
    setExactProjectCustomSetting("worktree_setup_command", "echo broken setup >&2; exit 7", root);
    const first = request(await approve(review), "repair");
    const finish = (repair: typeof first) =>
        advance({ kind: "task_completed", identity: repair.identity, report: "Retry the setup command." });
    const second = request(await finish(first), "repair");
    assert.notEqual(second.repairGeneration, first.repairGeneration);
    assert.equal(second.cwd, first.cwd);
    assert.match(second.prompt, /broken setup/);
    const fixed = "printf 'local repair\\n' > installed.txt";
    setExactProjectCustomSetting("worktree_setup_command", fixed, second.cwd);
    await finish(second);
    assert.equal(git(root, "show", "main:installed.txt"), "local repair");
    assert.ok((await saved()).state.publication.status === "published");
});

test("CORE-PUB-27: repeated staging setup failures pause at the publication repair limit", async (t) => {
    const { root, git, approve, review, saved, advance } = await reviewedPublication(t, "staging_merge");
    const target = git(root, "rev-parse", "HEAD");
    setExactProjectCustomSetting("worktree_setup_command", "echo still broken >&2; exit 9", root);
    const first = request(await approve(review), "repair");
    const finish = (repair: typeof first) =>
        advance({ kind: "task_completed", identity: repair.identity, report: "Retry setup without edits." });
    const second = request(await finish(first), "repair");
    const stopped = await finish(second);
    assert.equal(stopped.kind, "paused");
    assert.equal(readValidationCheckpoint(await saved())?.publicationRepair?.unresolvedCompletions, 2);
    assert.equal(git(root, "rev-parse", "HEAD"), target);
    assert.equal(git(second.cwd, "rev-parse", "HEAD"), target);
});

async function reintegrationHook(
    t: TestContext,
    hook: string,
    hookName: "pre-commit" | "pre-merge-commit" = "pre-commit",
) {
    const fixture = await conflictRepairWithHook(t, "true");
    const { git, root, target, install } = fixture;
    // Move the landing tip during the repair commit, without changing the landing working files.
    const next = git(root, "commit-tree", `${target}^{tree}`, "-p", target, "-m", "New landing tip");
    // Only the hook under test should remain installed for the clean reintegration.
    await install(
        "pre-commit",
        `if test "$(git rev-parse HEAD)" = ${target}; then
            git update-ref refs/heads/main ${next} ${target}
            printf 'repair formatted\\n' > source.txt
            git add source.txt
            ${hookName === "pre-merge-commit" ? 'unlink "$0"' : ""}
        else
            ${hookName === "pre-commit" ? hook : "true"}
        fi`,
    );
    if (hookName === "pre-merge-commit") await install(hookName, hook);
    return { ...fixture, next };
}

test("CORE-PUB-26: a stray file does not block a saved reintegration commit", async (t) => {
    const { root, git, project, plan, args, repair, saved, advance } = await reintegrationHook(t, "true");
    const cancellation = new AbortController();
    const metadata = join(project.path, "plans", plan.name, plan.id + ".json");
    Object.defineProperty(cancellation.signal, "aborted", {
        get() {
            const savedPlan: Plan = JSON.parse(readFileSync(metadata, "utf8"));
            const checkpoint = readValidationCheckpoint(savedPlan);
            return checkpoint?.step === "publication_repair" && Boolean(checkpoint.publicationRepair?.commit);
        },
    });
    await assert.rejects(
        runValidationAttempt({
            ...args,
            runtime: { kind: "host", signal: cancellation.signal },
            hostResume: finishRepair(repair),
        }),
        ValidationHostShutdown,
    );
    const pending = readValidationCheckpoint(await saved())?.publicationRepair;
    assert.ok(pending?.commit);
    assert.equal(git(root, "rev-parse", "main"), pending.evidence.targetHead);
    await writeFile(join(repair.cwd, "stray.txt"), "reintegration stray\n");
    const result = await runValidationAttempt({ ...args, singleStep: true });
    assert.equal(result.continueValidation, true, result.reason ?? "Expected the seal to continue publication.");
    assert.equal(readValidationCheckpoint(await saved())?.publicationRepair?.unresolvedCompletions ?? 0, 0);
    const recorder = request(await advance(), "recorder");
    const verified = await advance({
        kind: "recorder",
        identity: recorder.identity,
        sections: JSON.stringify({ title: "Reintegrated publication", summary: "Landed the recorded resolution." }),
    });
    assert.equal(verified.kind, "verified", verified.reason ?? "Expected verified delivery.");
    assert.equal(verified.preservedFiles?.length, 1);
    assert.equal(await readFile(join(verified.preservedFiles![0]!, "stray.txt"), "utf8"), "reintegration stray\n");
    assert.equal(git(root, "rev-parse", "main"), pending.commit);
    assert.equal(git(root, "ls-tree", "main", "stray.txt"), "");
});

test("CORE-PUB-27: reintegration rebuilds after setup moves HEAD and records the retried setup edit", async (t) => {
    const integration = await reintegrationHook(
        t,
        "printf 'hook formatted\\n' > reformatted.txt; git add reformatted.txt",
    );
    const { root, git, complete, repair, saved, next } = integration;
    setExactProjectCustomSetting("worktree_setup_command", "git update-ref --no-deref HEAD HEAD^", root);
    const setupRepair = request(await complete(repair), "repair");
    assert.match(setupRepair.prompt, /moved Git HEAD/);
    assert.match(setupRepair.prompt, /staging-preserved/);
    assert.doesNotMatch(setupRepair.prompt, /merge conflict/i);
    const pending = readValidationCheckpoint(await saved())?.publicationRepair;
    assert.ok(pending?.evidence.previousRepairCommit);
    assert.equal(git(setupRepair.cwd, "rev-parse", "HEAD"), pending.evidence.previousRepairCommit);
    setExactProjectCustomSetting(
        "worktree_setup_command",
        "printf 'reintegrated\\n' > reintegration-lock.txt",
        setupRepair.cwd,
    );
    const recorder = request(await complete(setupRepair), "recorder");
    assert.equal(recorder.prompt.match(/Worktree setup adjusted reintegration-lock\.txt/g)?.length, 1);
    const { publication } = (await saved()).state;
    assert.ok(publication.status === "published");
    const adjustments = publication.hookAdjustments?.filter(
        ({ site }) => site === "setup" || site === "repair_reintegration",
    );
    assert.deepEqual(
        adjustments?.map(({ site, files }) => ({ site, files })),
        [
            { site: "setup", files: ["reintegration-lock.txt"] },
            { site: "repair_reintegration", files: ["reformatted.txt"] },
        ],
    );
    assert.equal(adjustments?.[0]?.committedTree, adjustments?.[1]?.expectedTree);
    assert.equal(git(root, "show", "main:reintegration-lock.txt"), "reintegrated");
    assert.equal(git(root, "show", "-s", "--format=%P", "main"), `${pending.evidence.previousRepairCommit} ${next}`);
});

test("a clean reintegration resumes between Git merge and commit", async (t) => {
    const { root, git, repair, saved, args, advance, next } = await reintegrationHook(t, "true");
    const sealed = await runValidationAttempt({
        ...args,
        hostResume: finishRepair(repair),
        singleStep: true,
    });
    assert.equal(sealed.continueValidation, true);
    const publish = await runValidationAttempt({ ...args, singleStep: true });
    assert.equal(publish.continueValidation, true);
    const pending = readValidationCheckpoint(await saved())?.publicationRepair;
    assert.ok(pending?.evidence.previousRepairCommit);
    assert.equal(pending.commit, undefined);
    // The next Git operation would start merging the new landing tip into the accepted repair.
    git(repair.cwd, "merge", "--no-ff", "--no-commit", next);
    request(await advance(), "recorder");
    assert.equal(git(root, "show", "-s", "--format=%P", "main"), `${pending.evidence.previousRepairCommit} ${next}`);
    assert.equal(git(root, "show", "main:source.txt"), "repair formatted");
});

test("CORE-PUB-23: interrupted reintegration records re-staged hook edits when setup is a no-op", async (t) => {
    const { root, git, repair, complete, advance, saved, install, next } = await reintegrationHook(
        t,
        "printf 'reintegration hook edit\\n' > source.txt; git add source.txt",
    );
    await install("post-commit", `if test "$(git rev-parse HEAD^2)" = ${next}; then kill -TERM "$PPID"; fi`);
    await complete(repair);
    const pending = readValidationCheckpoint(await saved())?.publicationRepair;
    assert.ok(pending?.evidence.previousRepairCommit);
    assert.equal(pending.commit, undefined);
    const committed = git(repair.cwd, "rev-parse", "HEAD");
    assert.equal(
        git(repair.cwd, "show", "-s", "--format=%P", committed),
        `${pending.evidence.previousRepairCommit} ${next}`,
    );

    const recorder = request(await advance(), "recorder");
    const { publication, adjustment } = assertPublishedHook(await saved(), "repair_reintegration");
    assert.equal(publication.commit, committed);
    assert.equal(adjustment.expectedTree, git(root, "rev-parse", `${pending.evidence.previousRepairCommit}^{tree}`));
    assert.equal(adjustment.committedTree, git(root, "rev-parse", "main^{tree}"));
    assert.match(
        recorder.prompt,
        new RegExp(`source\\.txt[^\n]*${adjustment.expectedTree}[^\n]*${adjustment.committedTree}`),
    );
    assert.equal(git(root, "show", "main:source.txt"), "reintegration hook edit");
});

test("CORE-PUB-27: reintegration recovers overlapping setup after Git commits", async (t) => {
    const { root, git, repair, complete, advance, saved, install } = await conflictRepairWithHook(t, "true");
    await writeFile(join(root, ".gitignore"), "landing-edit\n.ci-cache/\n.wld/\n");
    git(root, "commit", "-qam", "Advance landing before reintegration");
    const target = git(root, "rev-parse", "main");
    setExactProjectCustomSetting(
        "worktree_setup_command",
        "git rev-parse -q --verify MERGE_HEAD >/dev/null || printf 'setup-edit\\n' >> .gitignore",
        root,
    );
    await install(
        "post-commit",
        'if test "$(git rev-parse --abbrev-ref HEAD)" = HEAD && test "$(git rev-parse HEAD^2)" = "$(git rev-parse main)"; then kill -TERM "$PPID"; fi',
    );
    await complete(repair);
    const pending = readValidationCheckpoint(await saved())?.publicationRepair;
    assert.ok(pending?.evidence.previousRepairCommit);
    assert.equal(
        git(repair.cwd, "show", "-s", "--format=%P", "HEAD"),
        `${pending.evidence.previousRepairCommit} ${target}`,
    );
    assert.match(git(repair.cwd, "show", "HEAD:.gitignore"), /setup-edit/);
    assert.equal(git(root, "rev-parse", "main"), target);

    request(await advance(), "recorder");
    const { publication } = (await saved()).state;
    assert.ok(publication.status === "published");
    assert.equal(git(root, "show", "main:.gitignore"), "landing-edit\n.ci-cache/\n.wld/\nsetup-edit");
    assert.equal(git(root, "show", "main:source.txt"), "resolved");
    assert.deepEqual(
        publication.hookAdjustments?.map(({ site, files }) => ({ site, files })),
        [{ site: "setup", files: [".gitignore"] }],
    );
    assert.equal(publication.hookAdjustments?.[0]?.committedTree, git(root, "rev-parse", "main^{tree}"));
});

test("CORE-PUB-27: a second setup history move pauses after conflict repair enters reintegration", async (t) => {
    const { root, git, approve, review, saved, advance } = await reviewedPublication(t, "staging_merge");
    await writeFile(join(root, "source.txt"), "conflicting landing edit\n");
    git(root, "commit", "-qam", "Add landing conflict");
    setExactProjectCustomSetting(
        "worktree_setup_command",
        `if git rev-parse -q --verify MERGE_HEAD >/dev/null; then exit 0; fi
        if ! test -f setup-fixed || git rev-parse -q --verify HEAD^2 >/dev/null; then
            printf 'preserved\\n' > history-proof.txt
            git update-ref --no-deref HEAD HEAD^
        fi`,
        root,
    );
    const setup = request(await approve(review), "repair");
    assert.match(setup.prompt, /moved Git HEAD/);
    await writeFile(join(setup.cwd, "setup-fixed"), "fixed\n");
    const conflict = request(await advance(finishRepair(setup)), "repair");
    assert.match(conflict.prompt, /merge conflicts/);
    await writeFile(join(conflict.cwd, "source.txt"), "resolved\n");
    git(conflict.cwd, "add", "source.txt");
    git(root, "commit", "--allow-empty", "-qm", "Advance landing during conflict repair");
    const target = git(root, "rev-parse", "main");

    const stopped = await advance(finishRepair(conflict));
    assert.equal(stopped.kind, "paused");
    assert.match(stopped.reason ?? "", /moved Git history again.*staging-preserved/);
    const pending = readValidationCheckpoint(await saved())?.publicationRepair;
    assert.equal(pending?.setupHistoryRebuilds, 2);
    assert.ok(pending?.setupPreservedPath);
    assert.ok(stopped.reason?.includes(pending.setupPreservedPath));
    assert.equal(await readFile(join(pending.setupPreservedPath, "history-proof.txt"), "utf8"), "preserved\n");
    assert.equal(git(root, "rev-parse", "main"), target);
});

function assertPublishedHook(plan: Plan, site: string, files = ["source.txt"]) {
    assert.equal(plan.state.status, "verified");
    const publication = plan.state.publication;
    assert.ok(publication.status === "published");
    const adjustment = publication.hookAdjustments?.find((entry) => entry.site === site);
    assert.ok(adjustment);
    assert.notEqual(adjustment.expectedTree, adjustment.committedTree);
    assert.deepEqual(adjustment.files, files);
    assert.equal(plan.validationCounts?.ciRuns, 1);
    assert.equal(plan.validationCounts?.fullReviews, 1);
    return { publication, adjustment };
}

for (const site of ["staging_merge", "repair_reintegration"] as const) {
    test(`CORE-PUB-23: ${site} publishes re-staged hook edits with evidence`, async (t) => {
        const hook = "printf 'merge formatted\\n' > source.txt; git add source.txt";
        const integration = site === "repair_reintegration" ? await reintegrationHook(t, hook) : undefined;
        const staging = site === "staging_merge" ? await reviewedPublication(t, site) : undefined;
        if (staging) await staging.install("pre-commit", hook);
        const fixture = integration ?? staging;
        assert.ok(fixture);
        const recorder = request(
            integration ? await integration.complete(integration.repair) : await staging!.approve(staging!.review),
            "recorder",
        );
        const { root, git, saved, target, source } = fixture;
        const { publication, adjustment } = assertPublishedHook(await saved(), site);
        assert.equal(git(root, "show", "main:source.txt"), "merge formatted");
        assert.equal(adjustment.committedTree, git(root, "rev-parse", "main^{tree}"));
        assert.match(
            recorder.prompt,
            new RegExp(`source\\.txt[^\n]*${adjustment.expectedTree}[^\n]*${adjustment.committedTree}`),
        );
        const parents = git(root, "show", "-s", "--format=%P", "main").split(" ");
        if (integration) {
            assert.deepEqual(
                publication.hookAdjustments?.map(({ site }) => site),
                ["repair_seal", "repair_reintegration"],
            );
            assert.equal(parents[1], integration.next);
            assert.equal(git(root, "show", "-s", "--format=%P", parents[0]), `${target} ${source}`);
            assert.equal(git(root, "show", `${parents[0]}:source.txt`), "repair formatted");
        } else assert.deepEqual(parents, [target, source]);
    });
}

test("CORE-PUB-23: the source hook adjustment survives conflict repair and delivery confirmation", async (t) => {
    const { root, git, workspace, plan, saved, repair, args } = await conflictRepairWithHook(
        t,
        "true",
        "printf 'sealed by source hook\\n' > source.txt; git add source.txt",
    );
    assert.equal(git(workspace.path, "show", "HEAD:source.txt"), "sealed by source hook");
    assert.deepEqual(await readValidationHostRequest(args), repair);
    assert.match(await readValidationHostRepairDiff({ ...args, identity: repair.identity }), /\+resolved/);
    const evidence = await loadPlanActionEvidence(root, plan.id);
    assert.ok(evidence.kind === "success");
    const current = await saved();
    const continuation = workflowSegmentHandoffs.prepareValidationRepair({
        runwieldSessionId: "repair-session",
        planId: plan.id,
        planName: plan.name,
        approvedRevision: planRevision(current),
        approvedStatus: current.state.status,
        approvedMarkdown: current.body,
        preparedEvidence: evidence.evidence,
        activeWorkflow: {
            planName: plan.name,
            triageMeta: planTriage(current),
            executionAgent: "engineer",
            executionCwd: workspace.path,
            worktreeId: workspace.id,
        },
        executionOwner: "plan-engineer",
        repairGeneration: repair.repairGeneration,
        cwd: repair.cwd,
        step: "publication_repair",
    });
    assert.equal(
        await workflowSegmentHandoffs.prepareRepairTurn(root, continuation, args.writer, {
            assertLive() {},
            setupInteraction: {
                requestCommand: () => Promise.resolve(null),
                emitStatus() {},
                trackCancellation: () => () => {},
            },
        }),
        repair.cwd,
    );

    const sealed = await runValidationAttempt({ ...args, hostResume: finishRepair(repair), singleStep: true });
    assert.equal(sealed.continueValidation, true);
    const accepted = readValidationCheckpoint(await saved())?.publicationRepair?.commit;
    assert.ok(accepted);
    // Simulate the landing update succeeding before the publication receipt is written.
    git(root, "merge", "--ff-only", accepted);
    request(await runValidationAttempt(args), "recorder");
    const { publication, adjustment } = assertPublishedHook(await saved(), "source_seal");
    assert.equal(publication.commit, accepted);
    assert.equal(adjustment.committedTree, git(workspace.path, "rev-parse", "HEAD^{tree}"));
});

const unstagedHook = `printf '1\n' >> "$(git rev-parse --path-format=absolute --git-common-dir)/hook-counter"
printf 'hook changed\n' > source.txt`;

for (const site of ["source_seal", "staging_merge", "repair_reintegration", "repair_seal"] as const) {
    test(`CORE-PUB-24: ${site} folds unstaged hook edits without a second hook run`, async (t) => {
        let fixture;
        let parent;
        let secondParent;
        if (site === "source_seal" || site === "staging_merge") {
            const reviewed = await reviewedPublication(t, site);
            fixture = reviewed;
            await reviewed.install("pre-commit", unstagedHook);
            if (site === "staging_merge")
                await reviewed.install("post-commit", "printf 'post-commit file\\n' > post-commit.txt");
            request(await reviewed.approve(reviewed.review), "recorder");
            parent = site === "source_seal" ? reviewed.source : reviewed.target;
            secondParent = site === "source_seal" ? undefined : reviewed.source;
        } else if (site === "repair_reintegration") {
            const integration = await reintegrationHook(t, unstagedHook);
            fixture = integration;
            request(await integration.complete(integration.repair), "recorder");
            parent = integration.git(integration.root, "rev-parse", "main^1");
            assert.equal(
                integration.git(integration.root, "show", "-s", "--format=%P", parent),
                `${integration.target} ${integration.source}`,
            );
            assert.equal(integration.git(integration.root, "show", `${parent}:source.txt`), "repair formatted");
            secondParent = integration.next;
        } else {
            const repair = await conflictRepairWithHook(t, unstagedHook);
            fixture = repair;
            request(await repair.complete(repair.repair), "recorder");
            parent = repair.target;
            secondParent = repair.source;
        }
        const { git, root, saved } = fixture;
        const files = site === "staging_merge" ? ["post-commit.txt", "source.txt"] : ["source.txt"];
        assertPublishedHook(await saved(), site, files);
        if (site === "staging_merge") assert.equal(git(root, "show", "main:post-commit.txt"), "post-commit file");
        assert.equal(git(root, "show", "main:source.txt"), "hook changed");
        assert.equal(git(root, "show", "-s", "--format=%P", "main"), [parent, secondParent].filter(Boolean).join(" "));
        assert.equal(await readFile(join(root, ".git", "hook-counter"), "utf8"), "1\n");
    });
}

const rejectingHook = `printf 'hook stdout\n'; printf 'hook stderr\n' >&2
printf 'rejected change\n' > source.txt
git add source.txt
exit 1`;

function assertHookRepair(repair: Extract<ValidationHostRequest, { kind: "repair" }>, cwd: string) {
    assert.equal(repair.cwd, cwd);
    assert.match(repair.prompt, /hook stdout/);
    assert.match(repair.prompt, /hook stderr/);
    assert.doesNotMatch(repair.prompt, /conflict|remaining resolutions/i);
}

for (const exhaust of [false, true]) {
    test(`CORE-PUB-25: rejected source seal ${exhaust ? "honors the CI repair limit" : "starts CI repair in execution"}`, async (t) => {
        const { root, git, workspace, install, approve, approveCode, advance, review, saved } =
            await reviewedPublication(t, "source_seal");
        await install("pre-commit", rejectingHook);
        let outcome = await approve(review);
        for (let count = 0; ; count++) {
            const repair = request(outcome, "repair");
            assertHookRepair(repair, workspace.path);
            assert.equal(git(workspace.path, "show", ":source.txt"), "rejected change");
            if (!exhaust) await install("pre-commit", "true");
            await writeFile(join(workspace.path, "source.txt"), `fixed ${count}\n`);
            const checked = await advance(finishRepair(repair));
            if (exhaust && checked.hostRequest?.kind === "decision") {
                assert.equal(checked.hostRequest.identity.key, "semantic_limit");
                outcome = await approveCode(
                    request(await advance(choose(checked.hostRequest, "code_review")), "decision"),
                );
            } else {
                const newReview = request(checked, "reviewer");
                assert.match(newReview.fullDiff, new RegExp(`\\+fixed ${count}`));
                outcome = await approve(newReview);
            }
            if (!exhaust) {
                request(outcome, "recorder");
                assert.equal(git(root, "show", "main:source.txt"), "fixed 0");
                const plan = await saved();
                assert.equal(plan.state.status, "verified");
                assert.equal(plan.validationCounts?.ciRuns, 2);
                assert.equal(plan.validationCounts?.fullReviews, 2);
                break;
            }
            if (count === CI_REPAIR_CYCLES - 1) {
                assert.equal(request(outcome, "decision").identity.key, "ci_limit");
                assert.equal((await saved()).validationCounts?.ciRepairs, CI_REPAIR_CYCLES);
                break;
            }
        }
    });
}

for (const site of ["staging_merge", "repair_reintegration"] as const) {
    for (const hookName of ["pre-commit", "pre-merge-commit"] as const) {
        const rejection =
            hookName === "pre-commit"
                ? `CORE-PUB-25: rejected ${site}`
                : `CORE-PUB-22: rejected ${hookName} at ${site}`;
        test(`${rejection} gives staging repair the Git output and original index`, async (t) => {
            const integration =
                site === "repair_reintegration" ? await reintegrationHook(t, rejectingHook, hookName) : undefined;
            const staging = site === "staging_merge" ? await reviewedPublication(t, site) : undefined;
            if (staging) await staging.install(hookName, rejectingHook);
            const fixture = integration ?? staging;
            assert.ok(fixture);
            const { git, root, project, plan, advance, saved, install } = fixture;
            const repair = request(
                integration ? await integration.complete(integration.repair) : await staging!.approve(staging!.review),
                "repair",
            );
            const cwd = join(project.path, "staging", plan.id);
            assertHookRepair(repair, cwd);
            assert.equal(git(root, "rev-parse", "main"), integration?.next ?? fixture.target);
            const checkpoint = readValidationCheckpoint(await saved());
            assert.equal(checkpoint?.publicationRepair?.unresolvedCompletions ?? 0, 0);
            assert.equal(git(cwd, "ls-files", "-u"), "");
            assert.equal(await readFile(join(cwd, "source.txt"), "utf8"), "rejected change\n");
            const head = git(cwd, "rev-parse", "HEAD");
            const mergeHead = git(cwd, "rev-parse", "MERGE_HEAD");
            assert.equal(mergeHead, integration?.next ?? fixture.source);
            assert.equal(
                git(cwd, "write-tree"),
                git(cwd, "merge-tree", "--write-tree", "--no-messages", head, mergeHead),
            );
            await install(hookName, "true");
            await writeFile(join(cwd, "source.txt"), "repaired\n");
            git(cwd, "add", "source.txt");
            request(await advance(finishRepair(repair)), "recorder");
            assert.equal(git(root, "show", "main:source.txt"), "repaired");
            assert.equal(git(root, "show", "-s", "--format=%P", "main"), `${head} ${mergeHead}`);
            const published = await saved();
            assert.equal(published.state.status, "verified");
            assert.equal(published.validationCounts?.ciRuns, 1);
            assert.equal(published.validationCounts?.fullReviews, 1);
        });
    }
}

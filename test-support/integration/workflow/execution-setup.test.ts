import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { planFixtureJournalPath, recordPlanEvent, seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { chmod, mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { kill, platform } from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { defineCommittedGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { HostedSession } from "@runwield/session-runtime/host";

import { listEntries } from "@runwield/project-runtime/test-fixtures";
import { removeWorktreeGitArtifacts } from "@runwield/project-runtime/test-fixtures";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { transitionRecovery } from "@runwield/plans/transition-recovery";
import { workflowExecutionSetup } from "@runwield/workflow/execution-setup";
import {
    sessionExecutionPreparationHost,
    sessionExecutionSetupInteraction,
} from "@runwield/session-runtime/execution-setup";

import { createTestWorktreeAttempt } from "../../../src/shared/worktree-test-helpers.ts";
import { setExactProjectCustomSetting, getExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import {
    captureValidationSettingsWrite,
    recordValidationSettingsWrite,
    projectCommandSettingsContent,
} from "@runwield/project-runtime/worktree-project-context";

const repo = defineCommittedGitFixture();
const planName = "dependency-hook";

interface SavedSetupFixture {
    command: string;
    state: string;
    lifecyclePlan?: { path: string };
    checkpointTree?: string;
}

function setupReceiptPath(cwd: string): string {
    return join(resolveProjectRuntimeLayout(cwd).selected.internalRoot, "execution-setup.json");
}

// Recovery fixtures edit the on-disk receipt to recreate an actual interruption.
async function readSavedSetup(cwd: string): Promise<SavedSetupFixture> {
    return JSON.parse(await readFile(setupReceiptPath(cwd), "utf8"));
}

async function fixture(
    options: {
        failure?: boolean;
        pauseSetup?: boolean;
        mutation?: boolean;
        ignoredPlanMutation?: boolean;
        configured?: boolean;
        ignoredSettings?: boolean;
        hookFailure?: boolean;
        hookMutation?: boolean;
        hookFormat?: boolean;
        retainedPlan?: boolean;
    } = {},
) {
    const root = await repo.checkout({ prefix: "execution-setup-" });
    const setupProcessPrefix = join(root, ".git", "setup-process");
    await mkdir(join(root, ".hooks"));
    await mkdir(join(root, ".wld"), { recursive: true });
    await writeFile(join(root, ".gitignore"), "node_modules/\n" + (options.ignoredSettings ? ".wld/\n" : ""));
    await writeFile(
        join(root, ".wld/settings.json"),
        JSON.stringify(
            options.configured === false
                ? {}
                : {
                      worktree_setup_command: "bun setup.cjs",
                  },
        ),
    );
    await writeFile(
        join(root, "setup.cjs"),
        `const fs = require('node:fs');
fs.mkdirSync('node_modules', {recursive: true});
fs.appendFileSync('node_modules/runs', 'run\\n');
${options.failure ? "if (!fs.existsSync('node_modules/allow')) { console.error('bootstrap fixture failed'); process.exit(12); }" : ""}
${options.mutation ? "fs.writeFileSync('unrelated.txt', 'keep this output');" : ""}
${options.ignoredPlanMutation ? `fs.mkdirSync('docs/plans', {recursive:true}); fs.appendFileSync('docs/plans/${planName}.md', '\\nSetup changed the Plan');` : ""}
fs.writeFileSync('node_modules/hook.cjs', "require('node:fs').appendFileSync('node_modules/hook-runs', 'hook\\\\n')");
${
    options.pauseSetup
        ? `const marker = ${JSON.stringify(setupProcessPrefix)};
fs.writeFileSync(marker + '.started', String(process.pid));
const deadline = Date.now() + 60_000;
const waiting = setInterval(() => {
    if (fs.existsSync(marker + '.release')) {
        fs.writeFileSync(marker + '.completed', 'setup finished');
        clearInterval(waiting);
    } else if (Date.now() >= deadline) {
        process.exit(93);
    }
}, 20);`
        : ""
}
`,
    );
    await writeFile(
        join(root, ".hooks/pre-commit"),
        `#!/bin/sh
${
    options.hookFailure
        ? `if [ ! -f node_modules/allow-hook ]; then
${options.hookMutation ? "mkdir -p docs/plans; printf 'unrelated hook output\\n' > docs/plans/hook-output.md" : ""}
echo hook-fixture-failed >&2
exit 7
fi`
        : ""
}
${options.hookFormat ? "printf '\\n' >> docs/plans/dependency-hook.md\ngit add docs/plans/dependency-hook.md" : ""}
exec bun node_modules/hook.cjs
`,
    );
    await chmod(join(root, ".hooks/pre-commit"), 0o755);
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "fixture setup contract"]);
    await git(root, ["config", "core.hooksPath", ".hooks"]);
    const runWithPlan = async <T>(action: () => Promise<T>) =>
        options.retainedPlan ? await withRetainedPlanFixture(root, action) : await action();
    await runWithPlan(async () => {
        await seedPlan(root, planName, "# Dependency hook", {
            classification: "PLANNED_CHANGE",
            status: "draft",
            planId: "setup-plan",
            summary: "Dependency hook",
        });
        await checkoutPlanAccess.withWorkflow(root, planName, async () => {
            await recordPlanEvent({ cwd: root, planName, event: "review_approved", currentStatus: "draft" });
            await recordPlanEvent({ cwd: root, planName, event: "readiness_passed", currentStatus: "approved" });
        });
    });
    const session = new HostedSession({ id: "execution-setup-test", cwd: root });
    session.setInteractionAdapter({ requestInteraction: () => ({ outcome: "text", value: "bun setup.cjs" }) });
    const start = () =>
        runWithPlan(async () => {
            await startActiveExecutionWorkflow({
                planName,
                triageMeta: { classification: "PLANNED_CHANGE", planId: "setup-plan" },
                currentStatus: "ready_for_work",
                host: sessionExecutionPreparationHost(session),
            });
            const workflow = session.getActiveExecutionWorkflow();
            assert(workflow);
            return workflow;
        });
    const cleanup = async () => {
        session.dispose();
        for (const entry of await listEntries(root)) {
            await removeWorktreeGitArtifacts({ projectRoot: root, path: entry.path, force: true });
        }
        await rm(root, { recursive: true, force: true });
    };
    return { root, session, start, cleanup, setupProcessPrefix };
}

test("fresh execution bootstraps dependencies before hooks and never repeats preparation on resume", async () => {
    const f = await fixture();
    try {
        await writeFile(join(f.root, "user-staged.txt"), "keep staged");
        await git(f.root, ["add", "user-staged.txt"]);
        const originalIndex = await git(f.root, ["diff", "--cached"]);
        const workflow = await f.start();
        const cwd = workflow.executionCwd!;
        assert.equal(await readFile(join(cwd, "node_modules/runs"), "utf8"), "run\n");
        assert.equal(await readFile(join(cwd, "node_modules/hook-runs"), "utf8"), "hook\n");
        assert.equal((await checkoutPlanDocuments.open(cwd).load(planName))?.attrs.status, "in_progress");
        assert.equal(await workflowExecutionSetup.readStatus(cwd), "prepared");
        const head = await git(cwd, ["rev-parse", "HEAD"]);
        assert.equal(await git(cwd, ["rev-list", "--count", `${workflow.worktreeBaseCommit}..HEAD`]), "1");
        await f.start();
        assert.equal(await git(cwd, ["rev-parse", "HEAD"]), head);
        assert.equal(await readFile(join(cwd, "node_modules/runs"), "utf8"), "run\n");
        assert.equal(await git(f.root, ["diff", "--cached"]), originalIndex);
    } finally {
        await f.cleanup();
    }
});

test("failed bootstrap preserves its worktree and retries before execution or a preparation commit", async () => {
    const f = await fixture({ failure: true });
    try {
        const statuses: string[] = [];
        f.session.setEventSink((event) => {
            if (event.type === "system_status") statuses.push(event.message);
        });
        await assert.rejects(f.start, /bootstrap fixture failed/);
        assert(statuses.includes("Preparing worktree dependencies: bun setup.cjs"));
        assert(statuses.some((message) => message.includes("bootstrap fixture failed")));
        assert.equal(f.session.getActiveInteractions().size, 0);
        assert.equal(f.session.getActiveExecutionWorkflow(), null);
        const [attempt] = await listEntries(f.root);
        assert(attempt);
        assert.equal(attempt.status, "execution_failed");
        assert.equal(await git(attempt.path, ["rev-parse", "HEAD"]), attempt.baseCommit);
        assert.equal((await checkoutPlanDocuments.open(f.root).load(planName))?.attrs.status, "ready_for_work");
        assert.equal(await workflowExecutionSetup.readStatus(attempt.path), "pending");
        await writeFile(join(attempt.path, "node_modules/allow"), "retry");
        const workflow = await f.start();
        assert.equal(workflow.executionCwd, attempt.path);
        assert.equal(await readFile(join(attempt.path, "node_modules/runs"), "utf8"), "run\nrun\n");
        assert.equal(await git(attempt.path, ["rev-list", "--count", `${attempt.baseCommit}..HEAD`]), "1");
    } finally {
        await f.cleanup();
    }
});

test("setup output outside ignored dependencies is preserved and cannot be absorbed on retry", async () => {
    const f = await fixture({ mutation: true });
    try {
        await assert.rejects(f.start, /will not be committed as preparation/);
        const [attempt] = await listEntries(f.root);
        assert.equal(await readFile(join(attempt.path, "unrelated.txt"), "utf8"), "keep this output");
        await assert.rejects(f.start, /will not be committed as preparation/);
        assert.equal(await git(attempt.path, ["rev-parse", "HEAD"]), attempt.baseCommit);
        assert.equal(f.session.getActiveExecutionWorkflow(), null);
    } finally {
        await f.cleanup();
    }
});

test("unconfigured hooks require a setup answer and cancellation cannot start execution", async () => {
    const f = await fixture({ configured: false });
    try {
        f.session.setInteractionAdapter({ requestInteraction: () => ({ outcome: "canceled" }) });
        await assert.rejects(f.start, /setup was not confirmed/);
        assert.equal((await listEntries(f.root)).length, 0);
        f.session.setInteractionAdapter({ requestInteraction: () => ({ outcome: "text", value: "bun setup.cjs" }) });
        const workflow = await f.start();
        assert.equal(await workflowExecutionSetup.readStatus(workflow.executionCwd!), "prepared");
    } finally {
        await f.cleanup();
    }
});

test("a failed command correction is saved and included in the single preparation commit", async () => {
    const f = await fixture({ configured: false });
    try {
        f.session.setInteractionAdapter({
            requestInteraction: () => ({ outcome: "text", value: "bun missing-setup.cjs" }),
        });
        await assert.rejects(f.start, /Worktree setup failed/);
        const [attempt] = await listEntries(f.root);
        f.session.setInteractionAdapter({
            requestInteraction(request) {
                assert.equal(request.type, "text");
                assert.equal(request.defaultValue, "bun missing-setup.cjs");
                assert.equal(request.allowEmpty, true);
                return { outcome: "text", value: "bun setup.cjs" };
            },
        });
        const workflow = await f.start();
        assert.equal(workflow.executionCwd, attempt.path);
        assert.equal(await git(attempt.path, ["rev-list", "--count", `${attempt.baseCommit}..HEAD`]), "1");
        assert.equal((await readSavedSetup(attempt.path)).command, "bun setup.cjs");
        assert.equal(getExactProjectCustomSetting("worktree_setup_command", f.root), "bun setup.cjs");
        assert.equal(
            JSON.parse(await git(attempt.path, ["show", "HEAD:.wld/settings.json"])).worktree_setup_command,
            "bun setup.cjs",
        );
    } finally {
        await f.cleanup();
    }
});

test("an empty retry clears a failed setup command and resumes execution", async () => {
    const f = await fixture({ failure: true });
    try {
        await assert.rejects(f.start, /bootstrap fixture failed/);
        const [attempt] = await listEntries(f.root);
        assert.equal(await workflowExecutionSetup.readStatus(attempt.path), "pending");
        // The hook dependency was supplied outside setup, so the user can skip setup on retry.
        await writeFile(
            join(attempt.path, "node_modules/hook.cjs"),
            "require('node:fs').appendFileSync('node_modules/hook-runs', 'hook\\n');",
        );
        f.session.setInteractionAdapter({
            requestInteraction(request) {
                assert.equal(request.type, "text");
                assert.equal(request.defaultValue, "bun setup.cjs");
                assert.equal(request.allowEmpty, true);
                return { outcome: "text", value: "" };
            },
        });

        const workflow = await f.start();

        assert.equal(workflow.executionCwd, attempt.path);
        assert.equal(await workflowExecutionSetup.readStatus(attempt.path), "prepared");
        assert.equal(getExactProjectCustomSetting("worktree_setup_command", f.root), "");
        assert.equal(getExactProjectCustomSetting("worktree_setup_command", attempt.path), "");
        assert.equal(await readFile(join(attempt.path, "node_modules/runs"), "utf8"), "run\n");
        assert.equal(await readFile(join(attempt.path, "node_modules/hook-runs"), "utf8"), "hook\n");
        assert.equal(await git(attempt.path, ["rev-list", "--count", `${attempt.baseCommit}..HEAD`]), "1");
    } finally {
        await f.cleanup();
    }
});

test("a failed hook retries without duplicate commits after successful setup", async () => {
    const f = await fixture({ hookFailure: true });
    try {
        await assert.rejects(f.start, /hook-fixture-failed/);
        const [attempt] = await listEntries(f.root);
        assert.equal(await workflowExecutionSetup.readStatus(attempt.path), "ready");
        await writeFile(join(attempt.path, "node_modules/allow-hook"), "retry");
        const workflow = await f.start();
        assert(attempt.executionBaselineTree);
        assert.equal(workflow.baselineTree, attempt.executionBaselineTree);
        assert.equal(await git(attempt.path, ["rev-list", "--count", `${attempt.baseCommit}..HEAD`]), "1");
    } finally {
        await f.cleanup();
    }
});

test("a failing hook cannot have unrelated Plan output absorbed into retry preparation", async () => {
    const f = await fixture({ hookFailure: true, hookMutation: true });
    try {
        await assert.rejects(f.start, /hook-fixture-failed/);
        const [attempt] = await listEntries(f.root);
        await writeFile(join(attempt.path, "node_modules/allow-hook"), "retry");
        await assert.rejects(f.start, /will not be committed as preparation/);
        assert.equal(await git(attempt.path, ["rev-parse", "HEAD"]), attempt.baseCommit);
        assert.equal(
            await readFile(join(attempt.path, "docs/plans/hook-output.md"), "utf8"),
            "unrelated hook output\n",
        );
    } finally {
        await f.cleanup();
    }
});

test("an interrupted receipt after a formatting hook commit recovers without rerunning setup", async () => {
    const f = await fixture({ hookFormat: true });
    try {
        const workflow = await f.start();
        const cwd = workflow.executionCwd!;
        const receipt = await readSavedSetup(cwd);
        await writeFile(setupReceiptPath(cwd), JSON.stringify({ ...receipt, state: "ready" }));
        const head = await git(cwd, ["rev-parse", "HEAD"]);
        await f.start();
        assert.equal(await workflowExecutionSetup.readStatus(cwd), "prepared");
        assert.equal(await git(cwd, ["rev-parse", "HEAD"]), head);
        assert.equal(await readFile(join(cwd, "node_modules/runs"), "utf8"), "run\n");
    } finally {
        await f.cleanup();
    }
});

test("an interrupted lifecycle write is recognized without accepting unrelated Plan edits", async () => {
    const f = await fixture({ hookFailure: true, retainedPlan: true });
    try {
        await assert.rejects(f.start, /hook-fixture-failed/);
        const [attempt] = await listEntries(f.root);
        const receipt = await readSavedSetup(attempt.path);
        assert(receipt.lifecyclePlan);
        delete receipt.checkpointTree;
        await writeFile(setupReceiptPath(attempt.path), JSON.stringify(receipt));
        await writeFile(join(attempt.path, "node_modules/allow-hook"), "retry");
        await f.start();
        assert.equal(await git(attempt.path, ["rev-list", "--count", `${attempt.baseCommit}..HEAD`]), "1");
    } finally {
        await f.cleanup();
    }
});

test("a ready setup receipt cannot claim a new requirement added after the hook failed", async () => {
    const f = await fixture({ hookFailure: true, retainedPlan: true });
    try {
        await assert.rejects(f.start, /hook-fixture-failed/);
        const [attempt] = await listEntries(f.root);
        const cwd = attempt.path;
        const receipt = await readSavedSetup(cwd);
        assert.equal(receipt.state, "ready");
        assert(receipt.lifecyclePlan);
        const file = join(cwd, receipt.lifecyclePlan.path);
        const prose = (await readFile(file, "utf8")) + "\n## New requirement\n\nKeep a local backup after setup.\n";
        const head = await git(cwd, ["rev-parse", "HEAD"]);
        const index = await git(cwd, ["write-tree"]);
        const target = await git(f.root, ["rev-parse", "main"]);
        await writeFile(file, prose);
        await writeFile(join(cwd, "node_modules/allow-hook"), "retry");

        await assert.rejects(f.start, /will not be committed as preparation/);
        assert.equal(await readFile(file, "utf8"), prose);
        assert.equal(await git(cwd, ["rev-parse", "HEAD"]), head);
        assert.equal(await git(cwd, ["write-tree"]), index);
        assert.equal(await git(f.root, ["rev-parse", "main"]), target);
        assert.deepEqual(await readSavedSetup(cwd), receipt);
        assert.equal(await readFile(join(cwd, "node_modules/runs"), "utf8"), "run\n");
    } finally {
        await f.cleanup();
    }
});

test("an old setup receipt cannot accept a linked Plan", async () => {
    const f = await fixture({ hookFailure: true, retainedPlan: true });
    try {
        await assert.rejects(f.start, /hook-fixture-failed/);
        const [attempt] = await listEntries(f.root);
        const receipt = await readSavedSetup(attempt.path);
        assert(receipt.lifecyclePlan);
        delete receipt.checkpointTree;
        await writeFile(setupReceiptPath(attempt.path), JSON.stringify(receipt));
        const file = join(attempt.path, receipt.lifecyclePlan.path);
        const outside = join(f.root, "read-by-symlink.md");
        await rename(file, outside);
        await symlink(outside, file, "file");
        const bytes = await readFile(outside, "utf8");
        await writeFile(join(attempt.path, "node_modules/allow-hook"), "retry");
        await assert.rejects(f.start, /will not be committed as preparation|document path uses a symlink/i);
        assert.equal(await readFile(outside, "utf8"), bytes);
        assert.equal(await git(attempt.path, ["rev-parse", "HEAD"]), attempt.baseCommit);
    } finally {
        await f.cleanup();
    }
});

for (const change of ["staged", "unstaged", "unstaged ignored by Git"]) {
    test(
        `setup follows Git's executable-bit evidence for a ${change} Plan edit`,
        { skip: platform === "win32" },
        async () => {
            const f = await fixture({ hookFailure: true, retainedPlan: true });
            try {
                await assert.rejects(f.start, /hook-fixture-failed/);
                const [attempt] = await listEntries(f.root);
                const receipt = await readSavedSetup(attempt.path);
                assert(receipt.lifecyclePlan);
                delete receipt.checkpointTree;
                await writeFile(setupReceiptPath(attempt.path), JSON.stringify(receipt));
                const path = receipt.lifecyclePlan.path;
                const file = join(attempt.path, path);
                const bytes = await readFile(file, "utf8");
                const ignored = change === "unstaged ignored by Git";
                await git(attempt.path, ["config", "core.filemode", ignored || change === "staged" ? "false" : "true"]);
                if (change === "staged") await git(attempt.path, ["update-index", "--chmod=+x", path]);
                else await chmod(file, 0o755);
                const mode = (await stat(file)).mode;
                const index = await git(attempt.path, ["write-tree"]);
                await writeFile(join(attempt.path, "node_modules/allow-hook"), "retry");
                if (ignored) {
                    const resumed = await f.start();
                    assert.equal(resumed.worktreeId, attempt.id);
                    assert.equal(await readFile(file, "utf8"), bytes);
                    assert.match(await git(attempt.path, ["ls-tree", "HEAD", "--", path]), /^100644 /);
                } else {
                    await assert.rejects(f.start, /will not be committed as preparation/);
                    assert.equal(await git(attempt.path, ["rev-parse", "HEAD"]), attempt.baseCommit);
                    assert.equal(await git(attempt.path, ["write-tree"]), index);
                    assert.equal(await readFile(file, "utf8"), bytes);
                }
                assert.equal((await stat(file)).mode, mode);
            } finally {
                await f.cleanup();
            }
        },
    );
}

test("a configured generated hook directory requires confirmation even before hooks exist", async () => {
    const f = await fixture({ configured: false });
    try {
        await git(f.root, ["config", "core.hooksPath", "node_modules/generated-hooks"]);
        f.session.setInteractionAdapter({ requestInteraction: () => ({ outcome: "canceled" }) });
        await assert.rejects(f.start, /setup was not confirmed/);
        assert.equal(f.session.getActiveExecutionWorkflow(), null);
        assert.equal((await listEntries(f.root)).length, 0);
    } finally {
        await f.cleanup();
    }
});

test("interrupted preparation checkpoint journals require the retained commit", async () => {
    const f = await fixture();
    try {
        const workflow = await f.start();
        const executionCwd = workflow.executionCwd!;
        const preparationCommit = await git(executionCwd, ["rev-parse", "HEAD"]);
        const tree = await git(executionCwd, ["rev-parse", "HEAD^{tree}"]);
        const divergent = await git(executionCwd, ["commit-tree", tree, "-m", "Unrelated history"]);
        const descendant = await git(executionCwd, ["commit-tree", tree, "-p", preparationCommit, "-m", "Later work"]);
        await git(executionCwd, ["update-ref", "HEAD", descendant, preparationCommit]);
        const transitionId = "test-preparation-checkpoint";
        const path = planFixtureJournalPath(f.root, transitionId);
        await mkdir(join(path, ".."), { recursive: true });
        for (const [commit, branch, expected] of [
            [preparationCommit, undefined, true],
            [preparationCommit, workflow.worktreeBranch, true],
            [descendant, workflow.worktreeBranch, true],
            [divergent, workflow.worktreeBranch, false],
            [preparationCommit, "unrelated", false],
            ["0000000000000000000000000000000000000000", workflow.worktreeBranch, false],
        ] as const) {
            await writeFile(
                path,
                JSON.stringify({
                    transitionId,
                    planName,
                    operation: "execution_preparation",
                    state: "needs_recovery",
                    completedEffects: [
                        {
                            effect: "execution_preparation_checkpoint_settled",
                            proof: {
                                worktreeId: workflow.worktreeId,
                                preparationCommit: commit,
                                worktreeBranch: branch,
                            },
                        },
                    ],
                }),
            );
            const { remaining } = await transitionRecovery.reconcile(f.root, { apply: false, planName });
            assert.equal(remaining[0]?.effects?.[0].verdict.settled, expected);
        }
    } finally {
        await f.cleanup();
    }
});

test("Stop while accepting the setup command cannot launch bootstrap", async () => {
    const f = await fixture({ configured: false });
    try {
        f.session.subscribeRuntimeEvents((event) => {
            if (event.type === "interaction_resolved") f.session.cancelActiveInteractions();
        });
        await assert.rejects(f.start, /setup canceled/);
        assert.equal(f.session.getActiveExecutionWorkflow(), null);
        assert.equal(f.session.getActiveInteractions().size, 0);
        assert.equal((await listEntries(f.root)).length, 0);
    } finally {
        await f.cleanup();
    }
});

async function waitForSetupCondition(check: () => Promise<boolean> | boolean, timeoutMs: number, message: string) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        await sleep(20);
    }
    assert.fail(message);
}

test("Stop terminates running worktree setup before it can finish", async () => {
    const f = await fixture({ pauseSetup: true });
    const marker = f.setupProcessPrefix;
    const started = f.start();
    const settled = started.catch(() => undefined);
    try {
        let setupPid = 0;
        await waitForSetupCondition(
            async () => {
                setupPid = Number(
                    await Bun.file(`${marker}.started`)
                        .text()
                        .catch(() => ""),
                );
                return Number.isSafeInteger(setupPid) && setupPid > 0;
            },
            60_000,
            "setup process did not report that it started",
        );
        assert.equal(f.session.getActiveInteractions().size, 1);
        f.session.cancelActiveInteractions();
        await assert.rejects(started, /Worktree setup canceled/);
        // A surviving process would finish as soon as the gate opens.
        await writeFile(`${marker}.release`, "");
        await waitForSetupCondition(
            () => {
                try {
                    kill(setupPid, 0);
                    return false;
                } catch (error) {
                    if (error instanceof Error && "code" in error && error.code === "ESRCH") return true;
                    throw error;
                }
            },
            5_000,
            "setup process stayed alive after Stop",
        );
        assert.equal(await Bun.file(`${marker}.completed`).exists(), false);
        assert.equal(f.session.getActiveInteractions().size, 0);
        assert.equal(f.session.getActiveExecutionWorkflow(), null);
        const [attempt] = await listEntries(f.root);
        assert.equal(await workflowExecutionSetup.readStatus(attempt.path), "pending");
        assert.equal(await git(attempt.path, ["rev-parse", "HEAD"]), attempt.baseCommit);
    } finally {
        f.session.cancelActiveInteractions();
        await writeFile(`${marker}.release`, "");
        await settled;
        await f.cleanup();
    }
});

test("declaring existing setup still preserves a failed hook for command-based recovery", async () => {
    const f = await fixture({ configured: false });
    try {
        f.session.setInteractionAdapter({ requestInteraction: () => ({ outcome: "text", value: "" }) });
        await assert.rejects(f.start, /hook.cjs/);
        const [attempt] = await listEntries(f.root);
        assert(attempt);
        assert.equal(await workflowExecutionSetup.readStatus(attempt.path), "ready");
        f.session.setInteractionAdapter({ requestInteraction: () => ({ outcome: "text", value: "bun setup.cjs" }) });
        await f.start();
        assert.equal(await git(attempt.path, ["rev-list", "--count", `${attempt.baseCommit}..HEAD`]), "1");
    } finally {
        await f.cleanup();
    }
});

test("a confirmed setup command is reused by older and fresh worktrees while preserving verification", async () => {
    const f = await fixture({ configured: false });
    try {
        const older = await createTestWorktreeAttempt({ projectRoot: f.root, planName: "older" });
        setExactProjectCustomSetting("verification_command", "bun run ci", f.root);
        const workflow = await f.start();
        assert.equal(getExactProjectCustomSetting("worktree_setup_command", f.root), "bun setup.cjs");
        assert.equal(getExactProjectCustomSetting("verification_command", f.root), "bun run ci");
        assert.equal(getExactProjectCustomSetting("verification_command", workflow.executionCwd!), "bun run ci");
        const fresh = await createTestWorktreeAttempt({ projectRoot: f.root, planName: "fresh" });
        f.session.setInteractionAdapter({
            requestInteraction: () => {
                throw new Error("Saved setup must not prompt again");
            },
        });
        for (const entry of [older, fresh]) {
            await workflowExecutionSetup.prepare(entry.path, {
                interaction: sessionExecutionSetupInteraction(f.session),
            });
            assert.equal((await readSavedSetup(entry.path)).command, "bun setup.cjs");
            assert.equal(await readFile(join(entry.path, "node_modules/runs"), "utf8"), "run\n");
        }
    } finally {
        await f.cleanup();
    }
});

test("an explicit checkout setup override wins over the saved project default", async () => {
    const f = await fixture({ configured: false });
    try {
        const entry = await createTestWorktreeAttempt({ projectRoot: f.root, planName: "override" });
        setExactProjectCustomSetting("worktree_setup_command", "bun missing.cjs", f.root);
        setExactProjectCustomSetting("worktree_setup_command", "", entry.path);
        f.session.setInteractionAdapter({
            requestInteraction: () => {
                throw new Error("Explicit override must not prompt");
            },
        });
        await workflowExecutionSetup.prepare(entry.path, { interaction: sessionExecutionSetupInteraction(f.session) });
        assert.equal((await readSavedSetup(entry.path)).command, "");
        assert.equal(getExactProjectCustomSetting("worktree_setup_command", f.root), "bun missing.cjs");
    } finally {
        await f.cleanup();
    }
});

test("saving setup cannot adopt unrelated settings edits in an existing worktree", async () => {
    const f = await fixture({ configured: false });
    try {
        const entry = await createTestWorktreeAttempt({ projectRoot: f.root, planName: "dirty-settings" });
        setExactProjectCustomSetting("theme", "personal-edit", entry.path);
        const before = await readFile(join(entry.path, ".wld/settings.json"), "utf8");
        await assert.rejects(
            () =>
                workflowExecutionSetup.prepare(entry.path, {
                    interaction: sessionExecutionSetupInteraction(f.session),
                }),
            /unrelated edits/,
        );
        assert.equal(await readFile(join(entry.path, ".wld/settings.json"), "utf8"), before);
        assert.equal(getExactProjectCustomSetting("worktree_setup_command", f.root), undefined);
        assert.equal(await workflowExecutionSetup.readStatus(entry.path), null);
    } finally {
        await f.cleanup();
    }
});

for (const phase of ["intent", "primary", "execution", "provenance", "unrelated-edit"] as const) {
    test(`interrupted setup command persistence recovers only its recorded settings write: ${phase}`, async () => {
        const f = await fixture({ configured: false });
        try {
            f.session.setInteractionAdapter({
                requestInteraction: () => ({ outcome: "text", value: "bun missing.cjs" }),
            });
            await assert.rejects(f.start, /Worktree setup failed/);
            const [entry] = await listEntries(f.root);
            const receipt = await readSavedSetup(entry.path);
            const command = "bun setup.cjs";
            const ownership = await captureValidationSettingsWrite(entry.path);
            const executionBefore = await readFile(join(entry.path, ".wld/settings.json"), "utf8");
            const settingsWrite = {
                ownership,
                executionBefore,
                executionAfter: projectCommandSettingsContent(executionBefore, command, "worktree_setup_command"),
                primaryAfter: projectCommandSettingsContent(ownership.before, command, "worktree_setup_command"),
            };
            await writeFile(setupReceiptPath(entry.path), JSON.stringify({ ...receipt, command, settingsWrite }));
            if (phase !== "intent") setExactProjectCustomSetting("worktree_setup_command", command, f.root);
            if (["execution", "provenance", "unrelated-edit"].includes(phase)) {
                setExactProjectCustomSetting("worktree_setup_command", command, entry.path);
            }
            if (phase === "provenance")
                await recordValidationSettingsWrite(ownership, command, "worktree_setup_command");
            if (phase === "unrelated-edit") {
                setExactProjectCustomSetting("theme", "user-edit", entry.path);
                await assert.rejects(f.start, /will not be committed as preparation/);
                assert.equal(getExactProjectCustomSetting("theme", entry.path), "user-edit");
                assert.equal(await git(entry.path, ["rev-parse", "HEAD"]), entry.baseCommit);
            } else {
                f.session.setInteractionAdapter({ requestInteraction: () => ({ outcome: "text", value: command }) });
                await f.start();
                assert.equal(await workflowExecutionSetup.readStatus(entry.path), "prepared");
                assert.equal(getExactProjectCustomSetting("worktree_setup_command", f.root), command);
                assert.equal(await git(entry.path, ["rev-list", "--count", `${entry.baseCommit}..HEAD`]), "1");
            }
        } finally {
            await f.cleanup();
        }
    });
}

test("ignored Plan and setup settings survive a postcommit receipt interruption without a duplicate commit", async () => {
    const f = await fixture({ configured: false, ignoredSettings: true });
    try {
        const planPath = `docs/plans/${planName}.md`;
        await writeFile(join(f.root, ".git", "info", "exclude"), `/${planPath}\n`);
        const workflow = await f.start();
        const cwd = workflow.executionCwd!;
        const receipt = await readSavedSetup(cwd);
        const head = await git(cwd, ["rev-parse", "HEAD"]);
        assert.equal((await checkoutPlanDocuments.open(cwd).load(planName))?.attrs.status, "in_progress");
        assert.equal(await git(cwd, ["ls-tree", "--name-only", "HEAD", planPath]), "");
        assert.equal(
            JSON.parse(await git(cwd, ["show", "HEAD:.wld/settings.json"])).worktree_setup_command,
            "bun setup.cjs",
        );
        await writeFile(setupReceiptPath(cwd), JSON.stringify({ ...receipt, state: "ready" }));
        f.session.setInteractionAdapter({
            requestInteraction: () => {
                throw new Error("A committed preparation must not rerun setup");
            },
        });
        await f.start();
        assert.equal(await git(cwd, ["rev-parse", "HEAD"]), head);
        assert.equal(await workflowExecutionSetup.readStatus(cwd), "prepared");
        assert.equal(await readFile(join(cwd, "node_modules/runs"), "utf8"), "run\n");
    } finally {
        await f.cleanup();
    }
});

test("setup writing ignored legacy Markdown preserves the canonical Plan", async () => {
    const f = await fixture({ ignoredPlanMutation: true });
    try {
        const planPath = `docs/plans/${planName}.md`;
        await writeFile(join(f.root, ".git", "info", "exclude"), `/${planPath}\n`);
        const workflow = await f.start();
        const cwd = workflow.executionCwd!;
        assert.match(await readFile(join(cwd, planPath), "utf8"), /Setup changed the Plan/);
        const plan = await checkoutPlanDocuments.open(cwd).load(planName);
        assert.equal(plan?.attrs.status, "in_progress");
        assert.doesNotMatch(plan.body, /Setup changed the Plan/);
        assert.equal(await git(cwd, ["ls-tree", "--name-only", "HEAD", planPath]), "");
    } finally {
        await f.cleanup();
    }
});

function startWithoutSession(cwd: string) {
    return startActiveExecutionWorkflow({
        cwd,
        planName,
        triageMeta: { classification: "PLANNED_CHANGE", planId: "setup-plan" },
        currentStatus: "ready_for_work",
    });
}

test("host-neutral execution prepares configured dependencies before commit hooks", async () => {
    const f = await fixture();
    try {
        const workflow = await startWithoutSession(f.root);
        assert(workflow.executionCwd);
        assert.equal(await readFile(join(workflow.executionCwd, "node_modules/runs"), "utf8"), "run\n");
        assert.equal(await readFile(join(workflow.executionCwd, "node_modules/hook-runs"), "utf8"), "hook\n");
        assert.equal(await workflowExecutionSetup.readStatus(workflow.executionCwd), "prepared");
    } finally {
        await f.cleanup();
    }
});

test("host-neutral execution pauses for an unconfigured hook prerequisite", async () => {
    const f = await fixture({ configured: false });
    try {
        await assert.rejects(() => startWithoutSession(f.root), /Git hooks require an approved worktree_setup_command/);
        assert.deepEqual(await listEntries(f.root), []);
        assert.equal((await checkoutPlanDocuments.open(f.root).load(planName))?.attrs.status, "ready_for_work");
    } finally {
        await f.cleanup();
    }
});

test("host-neutral execution cannot retry a failed command without confirmation", async () => {
    const f = await fixture({ failure: true });
    try {
        await assert.rejects(() => startWithoutSession(f.root), /bootstrap fixture failed/);
        const [attempt] = await listEntries(f.root);
        await writeFile(join(attempt.path, "node_modules/allow"), "retry");
        await assert.rejects(() => startWithoutSession(f.root), /Worktree setup retry needs confirmation/);
        assert.equal(await workflowExecutionSetup.readStatus(attempt.path), "pending");
        assert.equal(await readFile(join(attempt.path, "node_modules/runs"), "utf8"), "run\n");
        assert.equal(await git(attempt.path, ["rev-parse", "HEAD"]), attempt.baseCommit);
    } finally {
        await f.cleanup();
    }
});

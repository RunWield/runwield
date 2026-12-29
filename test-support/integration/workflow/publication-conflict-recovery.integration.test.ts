import assert from "node:assert/strict";
import { lstat, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { projectGit } from "@runwield/projects";
import { HostedSession } from "@runwield/session-runtime/host";
import { ensureRootAgentSession } from "@runwield/session-runtime/host/native-session";
import { runValidationLoop } from "@runwield/session-runtime/host/validation";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import { createInteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { planTriage } from "@runwield/workflow/state";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { git } from "../../git-test-fixture.ts";
import { beforeConflict } from "./testing/publication-conflict-fixture.ts";
import { makePublicationOutcomeFixture } from "./testing/publication-outcome-fixture.ts";
import {
    dependencyHook,
    installDependency,
    setupCommand,
    unexpectedSetup,
} from "./testing/publication-setup-fixture.ts";
import { complete, hostRequest } from "./testing/validation-host-fixture.ts";

test("two unresolved completions persist across processes without offering a third repair", async (t) => {
    const { repair, processTurn, store, planId, root, target, cwd } = await beforeConflict(t);
    const first = await processTurn(complete(repair));
    const second = hostRequest(first, "repair");
    assert.equal(second.cwd, repair.cwd);
    assert.notEqual(second.repairGeneration, repair.repairGeneration);
    assert.deepEqual(await processTurn(complete(repair)), first);
    const exhausted = await processTurn(complete(second));
    assert.equal(exhausted.kind, "paused");
    assert.match(exhausted.reason, /Two publication repairs/);
    assert.deepEqual(await processTurn(complete(second)), exhausted);
    const resumed = await processTurn();
    assert.equal(resumed.kind, "paused");
    assert.match(resumed.reason, /Two publication repairs/);
    assert.equal((await store.plans.get(planId)).state.publication.status, "failed");
    assert.equal(await git(root, ["rev-parse", "main"]), target);
    assert.match(await git(repair.cwd, ["ls-files", "-u"]), /implementation.ts/);

    await writeFile(join(cwd, "implementation.ts"), "export const value = 4; // new candidate after repair limit\n");
    const reviewer = hostRequest(await processTurn(), "reviewer");
    assert.match(reviewer.fullDiff, /new candidate after repair limit/);
    assert.equal((await store.plans.get(planId)).validationCounts?.ciRuns, 2);
    assert.equal(await git(root, ["rev-parse", "main"]), target);
});

test("CORE-PUB-12: publication retries only the accepted merge commit after a push rejection", async (t) => {
    const { repair, root, processTurn, bare, source, target, store, planId } = await beforeConflict(t, true);
    assert.ok(bare);
    await writeFile(join(repair.cwd, "implementation.ts"), "export const value = 3; // committed resolution\n");
    await git(repair.cwd, ["add", "implementation.ts"]);
    await git(repair.cwd, ["commit", "--no-edit"]);
    const resolved = await git(repair.cwd, ["rev-parse", "HEAD"]);
    setExactProjectCustomSetting("worktree_setup_command", unexpectedSetup, root);
    const hook = join(bare, "hooks", "pre-receive");
    await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o700 });

    const result = await processTurn(complete(repair));
    assert.equal(result.kind, "paused", JSON.stringify(result));
    assert.match(result.reason, /pre-receive hook declined/);
    assert.equal(await git(root, ["--git-dir", bare, "rev-parse", "main"]), target);
    assert.equal(await git(repair.cwd, ["rev-parse", "HEAD"]), resolved);
    assert.equal((await store.plans.get(planId)).state.status, "reviewed");
    await rm(hook);

    const replacementBody = "export const value = 4; // replacement resolution\n";
    await writeFile(join(repair.cwd, "implementation.ts"), replacementBody);
    await git(repair.cwd, ["add", "implementation.ts"]);
    await git(repair.cwd, ["commit", "--amend", "--no-edit"]);
    const replacement = await git(repair.cwd, ["rev-parse", "HEAD"]);
    assert.notEqual(replacement, resolved);
    assert.equal(await git(repair.cwd, ["show", "-s", "--format=%P", replacement]), `${target} ${source}`);
    const refused = await processTurn();
    assert.equal(refused.kind, "paused");
    assert.match(refused.reason, /staging checkout is no longer at the accepted repair commit/);
    assert.equal(await git(root, ["--git-dir", bare, "rev-parse", "main"]), target);
    assert.equal(await readFile(join(repair.cwd, "implementation.ts"), "utf8"), replacementBody);

    await git(repair.cwd, ["checkout", "--detach", resolved]);
    const recorder = hostRequest(await processTurn(), "recorder");
    assert.match(recorder.prompt, new RegExp(resolved));
    assert.equal(await git(root, ["--git-dir", bare, "rev-parse", "main"]), resolved);
    assert.equal((await store.plans.get(planId)).state.status, "verified");
    await assert.rejects(readFile(join(repair.cwd, "setup-must-not-run")), { code: "ENOENT" });
});

test("CORE-VAL-24: a changed source leaves a staged publication repair available without publishing", async (t) => {
    const { repair, root, cwd, processTurn, target, store, planId, project } = await beforeConflict(t);
    const resolved = "export const value = 3; // resolved\n";
    await writeFile(join(repair.cwd, "implementation.ts"), resolved);
    await git(repair.cwd, ["add", "implementation.ts"]);
    await writeFile(join(cwd, "implementation.ts"), "replaced implementation\n");
    const reviewer = hostRequest(await processTurn(complete(repair)), "reviewer");
    const preserved = join(project.path, "staging-preserved", planId);
    const [saved] = await readdir(preserved);
    assert.ok(saved);
    const checkout = join(preserved, saved, "checkout");
    assert.equal(await git(checkout, ["show", ":implementation.ts"]), resolved.trim());
    assert.match(reviewer.fullDiff, /\+replaced implementation/);
    assert.equal((await store.plans.get(planId)).validationCounts?.ciRuns, 2);
    assert.equal(await git(root, ["rev-parse", "main"]), target);
});

test("publication carries staged conflict resolutions forward when the remote landing branch advances", async (t) => {
    const { repair, root, cwd, processTurn, bare, landing, source, target, store, planId } = await beforeConflict(
        t,
        true,
    );
    assert.ok(bare);
    const resolved = "export const value = 3; // resolved\n";
    await writeFile(join(repair.cwd, "implementation.ts"), resolved);
    await git(repair.cwd, ["add", "implementation.ts"]);
    await git(repair.cwd, ["commit", "--no-edit"]);
    const firstRepair = await git(repair.cwd, ["rev-parse", "HEAD"]);
    assert.equal(await git(repair.cwd, ["show", "-s", "--format=%P", firstRepair]), `${target} ${source}`);
    setExactProjectCustomSetting("worktree_setup_command", installDependency, root);
    await git(root, ["config", "core.hooksPath", join(root, ".git", "hooks")]);
    for (const hook of ["pre-merge-commit", "pre-commit"]) {
        await writeFile(
            join(root, ".git", "hooks", hook),
            `#!/bin/sh\nset -eu\ngrep -qx installed .wld/dependency\ngit rev-parse HEAD > "$(git rev-parse --path-format=absolute --git-common-dir)/${hook}-base"\n`,
            { mode: 0o700 },
        );
    }
    await writeFile(join(landing, "upstream.txt"), "new upstream content\n");
    await git(landing, ["add", "upstream.txt"]);
    await git(landing, ["commit", "-m", "Advance the landing branch"]);
    const newerTarget = await git(landing, ["rev-parse", "HEAD"]);
    await git(landing, ["push", "origin", "main"]);

    hostRequest(await processTurn(complete(repair)), "recorder");
    const commit = await git(root, ["--git-dir", bare, "rev-parse", "main"]);
    assert.equal(await git(root, ["show", "-s", "--format=%P", commit]), `${firstRepair} ${newerTarget}`);
    await git(root, ["merge-base", "--is-ancestor", source, commit]);
    for (const hook of ["pre-merge-commit", "pre-commit"]) {
        assert.equal((await readFile(join(root, ".git", `${hook}-base`), "utf8")).trim(), firstRepair);
    }
    await assert.rejects(lstat(repair.cwd), { code: "ENOENT" });
    assert.equal(await git(root, ["--git-dir", bare, "show", "main:implementation.ts"]), resolved.trim());
    assert.equal(await git(root, ["--git-dir", bare, "show", "main:upstream.txt"]), "new upstream content");
    assert.equal(await readFile(join(root, "implementation.ts"), "utf8"), "unsaved primary edits\n");
    assert.equal(await git(cwd, ["rev-parse", "HEAD"]), source);
    assert.equal((await store.plans.get(planId)).state.publication.status, "published");
});

test("overlapping landing changes reopen the publication repair with the previous resolution intact", async (t) => {
    const { repair, root, processTurn, source, store, planId } = await beforeConflict(t);
    const resolved = "export const value = 3; // first resolution";
    const stageFile = join(repair.cwd, "implementation.ts");
    await writeFile(stageFile, `${resolved}\n`);
    await git(repair.cwd, ["add", "implementation.ts"]);
    await writeFile(join(root, "implementation.ts"), "export const value = 4; // newer landing\n");
    await git(root, ["commit", "-am", "Advance the landing branch with an overlapping edit"]);
    const newerTarget = await git(root, ["rev-parse", "HEAD"]);

    const next = hostRequest(await processTurn(complete(repair)), "repair");
    assert.equal(next.cwd, repair.cwd);
    assert.notEqual(next.repairGeneration, repair.repairGeneration);
    assert.equal(await git(root, ["rev-parse", "main"]), newerTarget);
    assert.equal(await git(next.cwd, ["show", ":2:implementation.ts"]), resolved);
    assert.equal(await git(next.cwd, ["rev-parse", "MERGE_HEAD"]), newerTarget);
    assert.deepEqual(hostRequest(await processTurn(), "repair"), next);

    const final = "export const value = 5; // both resolutions";
    await writeFile(stageFile, `${final}\n`);
    await git(next.cwd, ["add", "implementation.ts"]);
    hostRequest(await processTurn(complete(next)), "recorder");
    const commit = await git(root, ["rev-parse", "main"]);
    await git(root, ["merge-base", "--is-ancestor", newerTarget, commit]);
    await git(root, ["merge-base", "--is-ancestor", source, commit]);
    assert.equal(await git(root, ["show", "main:implementation.ts"]), final);
    assert.equal((await store.plans.get(planId)).state.publication.status, "published");
});

test("a live Session publishes a merge committed by its independent publication repair Agent", async () => {
    await withRuntimeCommandFixture("live-publication-repair-", async ({ projectRoot, setModelResponseFactories }) => {
        const fixture = await makePublicationOutcomeFixture(projectRoot);
        const { project, plans, planId, executionCwd } = fixture;
        const stage = join(project.path, "staging", planId);
        const hosted = new HostedSession({ id: crypto.randomUUID(), cwd: project.root });
        try {
            const plan = await plans.get(planId);
            const writer = await plans.lock(planId, "Validation");
            hosted.setActiveExecutionWorkflow({ ...fixture.state, writer });
            await ensureRootAgentSession({ hostedSession: hosted, agentName: "engineer", cwd: executionCwd });
            await writeFile(join(project.root, "feature.txt"), "landing feature\n");
            await git(project.root, ["commit", "-am", "Independent landing edit"]);
            const target = await git(project.root, ["rev-parse", "HEAD"]);
            const source = await git(executionCwd, ["rev-parse", "HEAD"]);
            setExactProjectCustomSetting("worktree_setup_command", installDependency, project.root);
            await writeFile(join(project.root, ".git", "hooks", "pre-commit"), dependencyHook, { mode: 0o700 });
            setExactProjectCustomSetting("verification_command", "true", executionCwd);
            setExactProjectCustomSetting("codereview", "none", project.root);
            setExactProjectCustomSetting("generateManualQaChecklist", true, project.root);
            await workflowExecutionPreferences.update(project.root, "project", {
                key: "autoGenerateWorkRecords",
                enabled: false,
            });
            let repairPrompt = "";
            setModelResponseFactories([
                () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "feature.txt" })),
                () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                (context) => {
                    repairPrompt = JSON.stringify(context);
                    return fauxAssistantMessage(
                        fauxToolCall("bash", {
                            command:
                                "git rev-parse --verify MERGE_HEAD && printf 'resolved feature\n' > feature.txt && git add feature.txt && git commit --no-edit",
                        }),
                    );
                },
                async () => {
                    assert.equal(await readFile(join(stage, ".wld", "dependency"), "utf8"), "installed\n");
                    assert.equal(
                        (await readFile(join(stage, ".wld", "hook-git-dir"), "utf8")).trim(),
                        await git(stage, ["rev-parse", "--absolute-git-dir"]),
                    );
                    return fauxAssistantMessage(
                        fauxToolCall("task_completed", { message: "Resolved and committed the merge." }),
                    );
                },
                () =>
                    fauxAssistantMessage(
                        fauxToolCall("manual_qa_completed", { checklistMarkdown: "- [ ] Read feature.txt." }),
                    ),
            ]);
            const result = await runValidationLoop({
                hostedSession: hosted,
                planName: plan.name,
                planContent: plan.body,
                triageMeta: planTriage(plan),
                git: projectGit,
                localCI: sessionMechanicalValidation,
            });
            assert.equal(result.kind, "verified", JSON.stringify(result));
            assert.ok(repairPrompt.includes(stage));
            await assert.rejects(lstat(stage), { code: "ENOENT" });
            assert.equal(await git(project.root, ["show", "-s", "--format=%P", "main"]), `${target} ${source}`);
            assert.equal(await readFile(join(project.root, "feature.txt"), "utf8"), "resolved feature\n");
            assert.equal(await readFile(join(executionCwd, "feature.txt"), "utf8"), "delivered feature\n");
        } finally {
            await hosted.dispose();
            await git(project.root, ["worktree", "remove", "--force", stage]).catch(() => {});
            await fixture.dispose();
        }
    });
});

test("an ordinary reply to a saved publication repair prepares staging before the Agent can commit", async () => {
    await withRuntimeCommandFixture("saved-publication-reply-", async ({ projectRoot, setModelResponseFactories }) => {
        const fixture = await makePublicationOutcomeFixture(projectRoot);
        const { project, plans, planId, executionCwd } = fixture;
        const stage = join(project.path, "staging", planId);
        const store = openLocalFileSessionStore();
        const runtime = createInteractiveSessionRuntime({ sessionStore: store });
        try {
            const plan = await plans.get(planId);
            await writeFile(join(project.root, "feature.txt"), "landing feature\n");
            await git(project.root, ["commit", "-am", "Independent landing edit"]);
            const target = await git(project.root, ["rev-parse", "HEAD"]);
            const source = await git(executionCwd, ["rev-parse", "HEAD"]);
            setExactProjectCustomSetting("verification_command", setupCommand(""), project.root);
            setExactProjectCustomSetting("codereview", "none", project.root);
            setModelResponseFactories([
                () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "feature.txt" })),
                () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                () => fauxAssistantMessage("Which version of feature.txt should I keep?"),
            ]);
            const { sessionId } = await runtime.createSession({ cwd: project.root });
            const paused = await runtime.runValidation(sessionId, { planName: plan.name });
            assert.equal(paused?.kind, "paused", JSON.stringify(paused));
            assert.equal(await git(stage, ["rev-parse", "MERGE_HEAD"]), source);
            await assert.rejects(readFile(join(stage, ".wld", "dependency")), { code: "ENOENT" });

            await writeFile(join(stage, "feature.txt"), "resolved feature\n");
            await git(stage, ["add", "feature.txt"]);
            setExactProjectCustomSetting("worktree_setup_command", installDependency, project.root);
            await writeFile(join(project.root, ".git", "hooks", "pre-commit"), dependencyHook, { mode: 0o700 });
            setModelResponseFactories([
                () => fauxAssistantMessage(fauxToolCall("bash", { command: "git commit --no-edit" })),
                () => fauxAssistantMessage("I worked on the merge."),
            ]);
            const reply = await runtime.promptUserTurn(sessionId, { initialRequest: "Commit the staged resolution." });
            assert.equal(reply.ok, true, JSON.stringify(reply));
            assert.equal(await git(stage, ["show", "-s", "--format=%P", "HEAD"]), `${target} ${source}`);
            assert.equal(
                (await readFile(join(stage, ".wld", "hook-git-dir"), "utf8")).trim(),
                await git(stage, ["rev-parse", "--absolute-git-dir"]),
            );
            assert.equal(await git(project.root, ["rev-parse", "main"]), target);
        } finally {
            await runtime.closeAllSessions();
            store.close();
            await git(project.root, ["worktree", "remove", "--force", stage]).catch(() => {});
            await fixture.dispose();
        }
    });
});

import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { projectGit } from "@runwield/projects";
import { HostedSession } from "@runwield/session-runtime/host";
import { ensureRootAgentSession } from "@runwield/session-runtime/host/native-session";
import { runValidationLoop } from "@runwield/session-runtime/host/validation";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { planTriage } from "@runwield/workflow/state";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { git } from "../../git-test-fixture.ts";
import { beforeConflict } from "./testing/publication-conflict-fixture.ts";
import { makePublicationOutcomeFixture } from "./testing/publication-outcome-fixture.ts";
import { complete, hostRequest } from "./testing/validation-host-fixture.ts";

test("two unresolved completions persist across processes without offering a third repair", async (t) => {
    const { repair, processTurn, store, planId, root, target } = await beforeConflict(t);
    const first = await processTurn(complete(repair));
    assert.equal(first.kind, "paused");
    const second = hostRequest(await processTurn(), "repair");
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
});

test("publication retries only the accepted merge commit after a push rejection", async (t) => {
    const { repair, root, processTurn, bare, source, target, store, planId } = await beforeConflict(t, true);
    assert.ok(bare);
    await writeFile(join(repair.cwd, "implementation.ts"), "export const value = 3; // committed resolution\n");
    await git(repair.cwd, ["add", "implementation.ts"]);
    await git(repair.cwd, ["commit", "--no-edit"]);
    const resolved = await git(repair.cwd, ["rev-parse", "HEAD"]);
    const hook = join(bare, "hooks", "pre-receive");
    await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o700 });

    const result = await processTurn(complete(repair));
    assert.equal(result.kind, "paused", JSON.stringify(result));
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
    assert.match(refused.reason, /accepted publication repair changed/);
    assert.equal(await git(root, ["--git-dir", bare, "rev-parse", "main"]), target);
    assert.equal(await readFile(join(repair.cwd, "implementation.ts"), "utf8"), replacementBody);

    await git(repair.cwd, ["checkout", "--detach", resolved]);
    const recorder = hostRequest(await processTurn(), "recorder");
    assert.match(recorder.prompt, new RegExp(resolved));
    assert.equal(await git(root, ["--git-dir", bare, "rev-parse", "main"]), resolved);
    assert.equal((await store.plans.get(planId)).state.status, "verified");
});

test("a changed source or landing ref leaves a staged publication repair available without publishing", async (t) => {
    const { repair, root, cwd, processTurn, target, store, planId } = await beforeConflict(t);
    const resolved = "export const value = 3; // resolved\n";
    await writeFile(join(repair.cwd, "implementation.ts"), resolved);
    await git(repair.cwd, ["add", "implementation.ts"]);
    await writeFile(join(cwd, "implementation.ts"), "replaced implementation\n");
    const staleSource = await processTurn(complete(repair));
    assert.equal(staleSource.kind, "paused");
    assert.match(staleSource.reason, /reviewed worktree changed/);
    assert.equal(await git(root, ["rev-parse", "main"]), target);
    assert.equal(await readFile(join(repair.cwd, "implementation.ts"), "utf8"), resolved);

    await git(cwd, ["restore", "implementation.ts"]);
    await git(root, ["commit", "--allow-empty", "-m", "Move the landing branch"]);
    const newerTarget = await git(root, ["rev-parse", "main"]);
    const staleLanding = await processTurn(complete(repair));
    assert.equal(staleLanding.kind, "paused");
    assert.match(staleLanding.reason, /landing branch changed/);
    assert.equal(await git(root, ["rev-parse", "main"]), newerTarget);
    assert.equal(await readFile(join(repair.cwd, "implementation.ts"), "utf8"), resolved);
    assert.equal((await store.plans.get(planId)).state.publication.status, "failed");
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
                () =>
                    fauxAssistantMessage(
                        fauxToolCall("task_completed", { message: "Resolved and committed the merge." }),
                    ),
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

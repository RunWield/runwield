import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { projects } from "@runwield/projects";
import { approvalHash } from "@runwield/plan-store";
import { appendExecutionWorkflowSnapshot, recordNormalizedWorkflowContext } from "@runwield/session-runtime/transcript";
import { parseRemoteSessionTranscript } from "@runwield/session-runtime/persistence/jsonl";
import { createValidationProgress, type ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { ok as assert } from "node:assert/strict";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { kill } from "node:process";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { getRemoteSessionOwner } from "@runwield/session-runtime/persistence/file-store";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { git } from "../../../../test-support/git-test-fixture.ts";
import {
    assertRemoteStorageAbsent,
    within,
    withRemoteWorkflowFixture,
    type RuntimeFixture,
} from "./testing/remote-runtime-test-fixture.ts";
import {
    ciRuns,
    executeDelivery,
    deliveryStore,
    finishFixturePlan,
    writeFixturePlan,
    planDelivery,
    prepareDelivery,
    readWorkflowResult,
    scriptReviewAndRecord,
    snapshotProjectTree,
} from "./testing/remote-runtime-workflows-fixture.ts";

for (const evidenceAvailable of [true, false]) {
    test(`reconnect checks an unsaved publication result without replay (${evidenceAvailable ? "confirmed" : "uncertain"} evidence)`, async () => {
        await withRemoteWorkflowFixture(async (f) => {
            const upstream = await prepareDelivery(f);
            const client = await f.start();
            await client.read();
            const id = await planDelivery(f, client);
            const execution = await executeDelivery(f, client);
            scriptReviewAndRecord(f);
            let interrupted = false;
            f.policy.before = (request, path) => {
                if (
                    path === "/session/request" &&
                    request.kind === "append" &&
                    request.contents.includes('"outcome":"verified"')
                ) {
                    interrupted = true;
                    return Promise.resolve(new Response("unsaved-publication-result", { status: 503 }));
                }
                return Promise.resolve(undefined);
            };
            await client.send({ kind: "workflow-validate" });
            await readWorkflowResult(client);
            assert(interrupted, "Refuse the append before the laptop owner saves it");
            const commands = await readFile(f.remoteCommandLog, "utf8");
            assertEquals(
                commands.split("\n").filter((line) => line.startsWith("push ")).length,
                1,
                "The publication already happened",
            );
            const saved = (await f.control.list(id))[0].contents || "";
            assert(
                !saved.includes('"outcome":"verified"'),
                "No successful publication result can be durable on the laptop",
            );
            assert(saved.includes("Implemented the remote change."));
            await f.dropConnection();
            await client.terminate();
            f.policy.before = undefined;
            const hiddenEvidence: Array<{ from: string; to: string }> = [];
            if (!evidenceAvailable) {
                const project = projects.inspect(f.remoteProject);
                assert(project);
                hiddenEvidence.push({
                    from: join(project.path, "plans", "remote-delivery"),
                    to: join(f.remoteHome, "unavailable-plan"),
                });
            }
            for (const item of hiddenEvidence) await rename(item.from, item.to);
            // Cleanup can finish before the terminal Session save. Keep Git registration intact for this crash window.
            if (execution.executionCwd !== f.remoteProject)
                await rename(execution.executionCwd!, join(f.remoteHome, "cleaned-execution"));
            const refs = await git(upstream, ["show-ref"]);
            const ci = await ciRuns(f);
            const models = f.modelRequests.length;
            const evidenceBefore = await readOnlyEvidenceSnapshot(f);
            const resumed = await f.start();
            await resumed.read();
            await resumed.send({ kind: "resume-command", sessionId: id });
            const loaded = await resumed.read();
            assertEquals(loaded.ok, true, loaded.error);
            assertEquals(loaded.savedId, id);
            await resumed.send({ kind: "local-recovery" });
            const local = await resumed.read();
            assertEquals(
                local.publicationPhase === "published",
                loaded.workflowContext?.validationProgress?.outcome === "verified",
                "Remote reconnect must agree with local publication recovery for the same evidence",
            );
            assertEquals(
                loaded.workflowContext?.validationProgress?.outcome,
                evidenceAvailable ? "verified" : "paused",
                JSON.stringify(loaded),
            );
            if (!evidenceAvailable) {
                const uncertainty = loaded.workflowContext?.validationProgress?.message;
                assert(uncertainty, JSON.stringify(loaded));
                assert(uncertainty.includes("uncertain"), JSON.stringify(loaded));
                assert(
                    loaded.notices?.some((notice) => notice.includes(uncertainty)),
                    "The restored conversation must show the full uncertain publication result",
                );
            }
            assertEquals(await ciRuns(f), ci, "Reconnect cannot replay CI");
            assertEquals(f.modelRequests.length, models, "Reconnect cannot replay review, repair, or Recorder");
            assertEquals(await git(upstream, ["show-ref"]), refs);
            const after = await readFile(f.remoteCommandLog, "utf8");
            assertEquals(
                after.split("\n").filter((line) => line.startsWith("push ")).length,
                1,
                "Reconnect cannot repeat push",
            );
            assertEquals(
                await readOnlyEvidenceSnapshot(f),
                evidenceBefore,
                "Reconnect cannot rewrite remote Plan, transition, publication, or Git evidence",
            );
            for (const item of hiddenEvidence) await rename(item.to, item.from);
            await resumed.send({ kind: "reload" });
            const checked = await resumed.read();
            assertEquals(checked.ok, true, checked.error);
            assertEquals(checked.workflowContext?.validationProgress?.outcome, "verified", JSON.stringify(checked));
            f.setModelMessages([
                fauxAssistantMessage(fauxText("Confirmed the recovered publication without repeating delivery.")),
            ]);
            await resumed.send({ kind: "turn", text: "Confirm the recovered publication. Do not repeat delivery." });
            const continued = await resumed.read();
            assertEquals(continued.ok, true, JSON.stringify(continued));
            assertEquals(await ciRuns(f), ci, "Confirmed publication must not repeat CI");
            assertEquals(f.modelRequests.length, models + 1, "Only the requested confirmation turn may run");
            assertEquals(await git(upstream, ["show-ref"]), refs);
            const continuedCommands = await readFile(f.remoteCommandLog, "utf8");
            assertEquals(continuedCommands.split("\n").filter((line) => line.startsWith("push ")).length, 1);
            await resumed.close();
            await assertRemoteStorageAbsent(f);
        });
    });
}

test("SSH reconnect releases a saved Git execution only for its current settled publication", async () => {
    await withRemoteWorkflowFixture(async (f) => {
        const upstream = await prepareDelivery(f);
        const targetRef = "refs/heads/main";
        const originalTarget = await git(upstream, ["rev-parse", targetRef]);
        const planName = "remote-delivery";
        const { plans } = deliveryStore(f);
        const draft = await plans.get(planName);
        const { id: planId } = await plans.approve(draft.id, approvalHash(draft.body));
        const checkout = join(f.remoteHome, "published-execution");
        const worktreeId = "published-git-attempt";
        await git(f.remoteProject, ["worktree", "add", "-b", worktreeId, checkout]);
        await writeFile(join(checkout, "sentinel.txt"), "remote implemented\n");
        await git(checkout, ["add", "sentinel.txt"]);
        await git(checkout, ["commit", "-m", "Publish the execution"]);
        const target = await git(checkout, ["rev-parse", "HEAD"]);
        await git(checkout, ["push", "origin", `HEAD:${targetRef}`]);
        assertEquals(await git(upstream, ["show", `${targetRef}:sentinel.txt`]), "remote implemented");
        const originalTree = await git(f.remoteProject, ["rev-parse", `${originalTarget}^{tree}`]);
        const delivered = await finishFixturePlan(
            f.remoteProject,
            planId,
            {
                mode: "worktree",
                baselineTree: originalTree,
                baseBranch: "main",
                baseCommit: originalTarget,
                landingBranch: "main",
                implementationCommit: target,
            },
            {
                status: "published",
                landingBranch: "main",
                commit: target,
                remote: { name: "origin", ref: targetRef },
            },
        );
        const execution: ActiveExecutionWorkflow = {
            planName,
            triageMeta: { planId, classification: "PLANNED_CHANGE" },
            executionAgent: "engineer",
            executionStarted: true,
            projectRoot: f.remoteProject,
            executionCwd: checkout,
            executionMode: "worktree",
            worktreeId,
            executionId: delivered.state.executionId,
        };
        await git(f.remoteProject, ["worktree", "remove", checkout]);

        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved Git execution history.")));
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Create the saved Git execution Session." });
        const created = await client.read();
        const id = created.savedId;
        assert(id);
        await client.close();
        const refs = await git(upstream, ["show-ref"]);
        const ci = await ciRuns(f);
        const models = f.modelRequests.length;

        const resumed = await f.start();
        await resumed.read();
        for (const savedAttemptId of [undefined, "unrelated-git-attempt"]) {
            await writeSavedDeliveryContext(f, id, execution, {
                ...execution,
                worktreeId: savedAttemptId,
                executionId: savedAttemptId,
            });
            const transcript = (await f.control.list(id))[0].contents;
            await resumed.send({ kind: "resume-command", sessionId: id });
            const withoutProof = await resumed.read();
            assertEquals(withoutProof.savedId, id, JSON.stringify(withoutProof));
            assertEquals(withoutProof.workflowContext?.validationProgress?.outcome, "verified");
            assertEquals(withoutProof.activeWorkflow, null, "An old snapshot cannot claim a Plan execution.");
            assertEquals((await f.control.list(id))[0].contents, transcript);
            assertEquals(await git(upstream, ["rev-parse", targetRef]), target);
        }

        await writeSavedDeliveryContext(f, id, execution, execution);
        const saved = (await f.control.list(id))[0].contents;
        await resumed.send({ kind: "resume-command", sessionId: id });
        const settled = await resumed.read();
        assertEquals(settled.savedId, id, JSON.stringify(settled));
        assertEquals(settled.activeWorkflow, null, JSON.stringify(settled));
        assertEquals((await f.control.list(id))[0].contents, saved);

        await git(upstream, ["update-ref", targetRef, originalTarget, target]);
        try {
            const before = (await f.control.list(id))[0].contents;
            await resumed.send({ kind: "resume-command", sessionId: id });
            const restored = await resumed.read();
            assertEquals(restored.savedId, id);
            assertEquals(restored.activeWorkflow, null, "A settled Plan cannot resume from an old Session snapshot.");
            assertEquals((await f.control.list(id))[0].contents, before);
            assertEquals(await git(upstream, ["rev-parse", targetRef]), originalTarget);
        } finally {
            await git(upstream, ["update-ref", targetRef, target, originalTarget]);
        }

        const nextPlan = await writeFixturePlan(
            f.remoteProject,
            {
                name: "remote-delivery-followup",
                body: "Follow up on the delivered change.",
                initialSettings: { classification: "PLANNED_CHANGE", targetBranch: "main" },
            },
            true,
        );
        const current = await startActiveExecutionWorkflow({ cwd: f.remoteProject, planId: nextPlan.id });
        assert(current.worktreeId && current.worktreeId !== execution.worktreeId);
        assert(current.executionCwd && current.executionCwd !== execution.executionCwd);
        await writeSavedDeliveryContext(f, id, execution, current);
        const executingTranscript = (await f.control.list(id))[0].contents;
        const executingEvidence = await readOnlyEvidenceSnapshot(f);
        await resumed.send({ kind: "resume-command", sessionId: id });
        const executing = await resumed.read();
        assertEquals(executing.savedId, id);
        assertEquals(executing.activeWorkflow?.worktreeId, current.worktreeId);
        assertEquals(executing.activeWorkflow?.executionCwd, current.executionCwd);
        assertEquals((await f.control.list(id))[0].contents, executingTranscript);
        assertEquals(await readOnlyEvidenceSnapshot(f), executingEvidence);
        assertEquals(await git(upstream, ["show-ref"]), refs);
        assertEquals(await ciRuns(f), ci);
        assertEquals(f.modelRequests.length, models);
        await resumed.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("SSH preserves the selected directory and Agent when a Session never owned execution", async () => {
    await withRemoteWorkflowFixture(async (f) => {
        const selected = join(f.remoteProject, "selected-directory");
        await mkdir(selected);
        await writeFile(
            join(f.resources, "agents", "conversation-agent.md"),
            "---\nname: Conversation Agent\ndescription: Ordinary test Agent\ntools: [write]\n---\nWrite the requested file.\n",
        );
        const client = await f.start(selected);
        await client.read();
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Ready in the selected directory.")));
        await client.send({ kind: "turn", agentName: "conversation-agent", text: "Start here." });
        const started = await client.read();
        const id = started.savedId;
        assert(id);
        assertEquals(started.activeAgent, "conversation-agent");
        // A copied null snapshot without any preceding owner is not an execution release.
        await writeSavedDeliveryContext(f, id, null, null);

        f.setModelMessages([
            fauxAssistantMessage(fauxToolCall("write", { path: "still-here.txt", content: "selected directory\n" })),
            fauxAssistantMessage(fauxText("Finished in the selected directory.")),
        ]);
        await client.send({ kind: "continue-turn", text: "Write still-here.txt in the selected directory." });
        const continued = await client.read();
        assertEquals(continued.ok, true, continued.error);
        assertEquals(continued.sessionId, started.sessionId);
        assertEquals(continued.activeAgent, "conversation-agent");
        assertEquals(await readFile(join(selected, "still-here.txt"), "utf8"), "selected directory\n");
        await client.close();
    });
});

/** Retain the old delivered footer next to the latest execution snapshot using the real laptop writer. */
async function writeSavedDeliveryContext(
    fixture: RuntimeFixture,
    sessionId: string,
    published: ActiveExecutionWorkflow | null,
    active: ActiveExecutionWorkflow | null,
) {
    const operation = await fixture.control.begin(sessionId);
    const owner = getRemoteSessionOwner(operation);
    let sequence = 0;
    const saved = owner.handle({ operation, sequence: sequence++, kind: "hydrate", contents: "" });
    const manager = SessionManager.inMemory(
        fixture.remoteProject,
        undefined,
        parseRemoteSessionTranscript(saved.contents),
    );
    const start = manager.getEntries().length;
    if (published) {
        recordNormalizedWorkflowContext(manager, {
            planId: published.triageMeta.planId,
            planName: published.planName,
            status: "verified",
            validationProgress: createValidationProgress({ outcome: "verified", stage: "terminal" }),
        });
    }
    appendExecutionWorkflowSnapshot(manager, active);
    for (const entry of manager.getEntries().slice(start)) {
        owner.handle({ operation, sequence: sequence++, kind: "append", contents: JSON.stringify(entry) + "\n" });
    }
    await fixture.control.checkpoint(operation);
}

test("transport loss during active validation resumes with uncertainty, without replaying CI or publication", async () => {
    await withRemoteWorkflowFixture(async (f) => {
        const upstream = await prepareDelivery(f);
        const started = join(f.remoteHome, "ci-started");
        const release = join(f.remoteHome, "ci-release");
        const pidFile = join(f.remoteHome, "ci-pid");
        await writeFile(
            join(f.remoteProject, ".wld/settings.json"),
            JSON.stringify({
                verification_command: `printf 'ci\\n' >> '${join(f.remoteHome, "ci.log")}'; printf '%s' \"$$\" > '${pidFile}'; touch '${started}'; while [ ! -e '${release}' ]; do sleep 0.01; done`,
                codereview: "none",
            }),
        );
        const client = await f.start();
        await client.read();
        const id = await planDelivery(f, client);
        const execution = await executeDelivery(f, client);
        scriptReviewAndRecord(f);
        await client.send({ kind: "workflow-validate" });
        async function waitForFile(path: string) {
            await within(
                (async () => {
                    while (
                        await readFile(path).then(
                            () => false,
                            () => true,
                        )
                    )
                        await new Promise((resolve) => setTimeout(resolve, 10));
                })(),
            );
        }
        async function stopCI() {
            const pid = await readFile(pidFile, "utf8").catch(() => "");
            if (pid) {
                const commandPid = Number(pid);
                assert(Number.isSafeInteger(commandPid) && commandPid > 1, "CI must record its own process group");
                try {
                    kill(-commandPid, "SIGKILL");
                } catch (error) {
                    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
                }
            }
        }
        try {
            await waitForFile(started);
            const before = await readFile(f.store.getCurrentSessionSegment(id)!.transcriptPath, "utf8");
            assert(before.includes('"ci":"running"'), "Disconnect must occur during CI, before any saved success");
            assert(!before.includes('"ci":"passed"'));
            await f.dropConnection(); // Close the real listener and release its laptop writer, not an orderly remote client close.
            await client.terminate();
        } finally {
            // Linux Bun kills CI with its parent; macOS can leave it running. Stop the fixture's
            // blocked command in either case. A killed command cannot acknowledge ci-finished.
            await stopCI();
            await writeFile(release, "release");
        }
        const refs = await git(upstream, ["show-ref"]);
        const models = f.modelRequests.length;
        const evidenceBefore = await readOnlyEvidenceSnapshot(f);
        const resumed = await f.start();
        await resumed.read();
        await resumed.send({ kind: "resume-command", sessionId: id });
        const loaded = await resumed.read();
        assertEquals(loaded.ok, true, loaded.error);
        assertEquals(loaded.workflowContext?.validationProgress?.outcome, "paused", JSON.stringify(loaded));
        const uncertainty = loaded.workflowContext?.validationProgress?.message;
        assert(uncertainty);
        assert(uncertainty.includes("uncertain"));
        assert(
            loaded.notices?.some((notice) => notice.includes(uncertainty)),
            "The restored conversation must show the full interrupted validation result",
        );
        assertEquals(await ciRuns(f), 1);
        assertEquals(f.modelRequests.length, models);
        assertEquals(await git(upstream, ["show-ref"]), refs);
        const commands = await readFile(f.remoteCommandLog, "utf8");
        assertEquals(commands.split("\n").filter((line) => line.startsWith("push ")).length, 0);
        assertEquals(await readOnlyEvidenceSnapshot(f), evidenceBefore);
        await resumed.send({ kind: "local-validation-recovery" });
        const local = await resumed.read();
        assertEquals(local.result?.kind, loaded.workflowContext?.validationProgress?.outcome, JSON.stringify(local));
        assert(local.result?.reason?.includes("Confirm takeover"), JSON.stringify(local));
        assertEquals(local.priorValidationCheckpoint, local.validationCheckpoint);
        assertEquals(await ciRuns(f), 1, "Local recovery cancels before external CI effects");
        assertEquals(f.modelRequests.length, models);
        const beforeRetry = f.controls.length;
        await resumed.send({ kind: "workflow-validate", confirmPlanTakeover: true });
        const continued = await readWorkflowResult(resumed);
        assertEquals(
            continued.result?.kind,
            "verified",
            JSON.stringify({
                result: continued.result,
                controls: f.controls.slice(beforeRetry).map(({ request }) => request.kind),
            }),
        );
        assertEquals(await ciRuns(f), 2, "Only the user-selected retry can rerun interrupted CI");
        const published = await readFile(f.remoteCommandLog, "utf8");
        assertEquals(published.split("\n").filter((line) => line.startsWith("push ")).length, 1);
        assertEquals(
            await git(upstream, ["show", `${execution.triageMeta?.deliveryBranch || "main"}:sentinel.txt`]),
            "remote implemented",
        );
        await resumed.close();
        await assertRemoteStorageAbsent(f);
    });
});

async function readOnlyEvidenceSnapshot(f: RuntimeFixture) {
    const project = projects.inspect(f.remoteProject);
    assert(project);
    return await Promise.all([
        snapshotProjectTree(f.remoteProject),
        snapshotProjectTree(project.path, ["sessions", ".plan-store/locks"]),
    ]);
}

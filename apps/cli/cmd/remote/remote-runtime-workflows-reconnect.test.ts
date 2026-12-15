import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { projects } from "@runwield/projects";
import { addEntry, pruneEntry } from "@runwield/project-runtime/test-fixtures";
import { openPublication } from "@runwield/workflow/publication-runtime";
import { appendExecutionWorkflowSnapshot, recordNormalizedWorkflowContext } from "@runwield/session-runtime/transcript";
import { parseRemoteSessionTranscript } from "@runwield/session-runtime/persistence/jsonl";
import { createValidationProgress, type ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { ok as assert } from "node:assert/strict";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { kill } from "node:process";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { getRemoteSessionOwner } from "@runwield/session-runtime/persistence/file-store";
import {
    recordPlanEvent,
    seedPlanController,
} from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { git } from "../../../../test-support/integration/workflow/validation-test-helpers.ts";
import {
    assertRemoteStorageAbsent,
    within,
    withRetainedRemoteRuntimeFixture,
    type RuntimeFixture,
} from "./testing/remote-runtime-test-fixture.ts";
import {
    ciRuns,
    executeDelivery,
    planDelivery,
    prepareDelivery,
    readWorkflowResult,
    scriptReviewAndRecord,
    snapshotProjectTree,
} from "./testing/remote-runtime-workflows-fixture.ts";

for (const evidenceAvailable of [true, false]) {
    test(`reconnect checks an unsaved publication result without replay (${evidenceAvailable ? "confirmed" : "uncertain"} evidence)`, async () => {
        await withRetainedRemoteRuntimeFixture(async (f) => {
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
                // Simulate inaccessible canonical delivery evidence, not a saved negative outcome.
                hiddenEvidence.push({
                    from: join(f.remoteProject, "docs/plans/remote-delivery.md"),
                    to: join(f.remoteHome, "lost-plan.md"),
                });
                const runtimeRoot = join(f.remoteHome, ".wld", "projects");
                for (const entry of await snapshotProjectTree(runtimeRoot)) {
                    if (
                        entry.kind === "file" &&
                        (entry.path.endsWith("worktrees.json") || entry.path.includes("/controller/plans/"))
                    )
                        hiddenEvidence.push({
                            from: join(runtimeRoot, entry.path),
                            to: join(f.remoteHome, `unavailable-${encodeURIComponent(entry.path)}`),
                        });
                }
            }
            for (const item of hiddenEvidence) await rename(item.from, item.to);
            // Cleanup can finish before the terminal Session save. Keep Git registration intact for this crash window.
            if (execution.executionCwd !== f.remoteProject)
                await rename(execution.executionCwd!, join(f.remoteHome, "cleaned-execution"));
            const refs = await git(upstream, ["show-ref"]);
            const ci = await ciRuns(f);
            const models = f.modelRequests.length;
            const evidenceBefore = await readOnlyEvidenceSnapshot(f.remoteProject, f.remoteHome);
            const resumed = await f.start();
            await resumed.read();
            await resumed.send({ kind: "resume-command", sessionId: id });
            const loaded = await resumed.read();
            assertEquals(loaded.ok, true, loaded.error);
            assertEquals(loaded.savedId, id);
            await resumed.send({ kind: "local-recovery" });
            const local = await resumed.read();
            assertEquals(
                ["publication_verified", "cleanup_complete"].includes(local.publicationPhase || ""),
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
                await readOnlyEvidenceSnapshot(f.remoteProject, f.remoteHome),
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
    await withRetainedRemoteRuntimeFixture(async (f) => {
        const upstream = await prepareDelivery(f);
        const targetRef = "refs/heads/main";
        const originalTarget = await git(upstream, ["rev-parse", targetRef]);
        const planName = "remote-delivery";
        const planId = "remote-delivery-plan";
        const checkout = join(f.remoteHome, "published-execution");
        const worktreeId = "published-git-attempt";
        await git(f.remoteProject, ["worktree", "add", "-b", worktreeId, checkout]);
        await mkdir(join(checkout, "docs/plans"), { recursive: true });
        const planMarkdown = await readFile(join(f.remoteProject, "docs/plans/remote-delivery.md"), "utf8");
        await writeFile(join(checkout, "docs/plans/remote-delivery.md"), planMarkdown);
        await writeFile(join(checkout, "sentinel.txt"), "remote implemented\n");
        await git(checkout, ["add", "docs/plans/remote-delivery.md", "sentinel.txt"]);
        await git(checkout, ["commit", "-m", "Publish the execution and Plan"]);
        const target = await git(checkout, ["rev-parse", "HEAD"]);
        await git(checkout, ["push", "origin", `HEAD:${targetRef}`]);
        assertEquals(await git(upstream, ["show", `${targetRef}:sentinel.txt`]), "remote implemented");
        const execution: ActiveExecutionWorkflow = {
            planName,
            triageMeta: { planId, classification: "PLANNED_CHANGE" },
            executionAgent: "engineer",
            executionStarted: true,
            projectRoot: f.remoteProject,
            executionCwd: checkout,
            executionMode: "worktree",
            worktreeId,
        };
        await git(f.remoteProject, ["worktree", "remove", checkout]);
        const onExecutionHost = <T>(run: () => Promise<T>) =>
            projects.launch.withContext(
                {
                    executionAccountHome: f.remoteHome,
                    personalOwner: { kind: "managed-remote", identity: f.homeDir },
                },
                () => withRetainedPlanFixture(f.remoteProject, run),
            );
        const verifiedAt = new Date().toISOString();
        await onExecutionHost(() =>
            seedPlanController(
                f.remoteProject,
                { planId, planName },
                {
                    executionMode: "worktree",
                    verifiedAt,
                    publicationReceipt: { validatedCommit: target, publishedCommit: target, targetBranch: "main" },
                    publicationObservation: {
                        attemptId: worktreeId,
                        eventId: "published-git-fixture",
                        coverage: "complete",
                    },
                },
            ),
        );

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
        const replacement = "replacement-git-attempt";
        await onExecutionHost(() =>
            addEntry(f.remoteProject, {
                id: replacement,
                planId,
                planName,
                path: checkout,
                branch: replacement,
                baseBranch: "main",
                baseRef: targetRef,
                baseCommit: originalTarget,
                status: "validated",
                createdAt: verifiedAt,
                updatedAt: verifiedAt,
                publication: {
                    version: 1,
                    revision: 1,
                    phase: "publication_verified",
                    planId,
                    planName,
                    attemptId: replacement,
                    targetBranch: "main",
                    executionBranch: replacement,
                    executionCwd: checkout,
                    publicationRoot: openPublication(f.remoteProject).attempt(replacement).stagingRoot(),
                    validatedCommit: target,
                    targetHeadAtSeal: originalTarget,
                    artifactCommit: originalTarget,
                    planPaths: [`docs/plans/${planName}.md`],
                    targetBaseCommit: originalTarget,
                    integrationCommit: target,
                    publicationMode: "remote",
                    upstreamRemote: "origin",
                    upstreamBranch: "main",
                    publishedCommit: target,
                    verifiedAt,
                    createdAt: verifiedAt,
                    updatedAt: verifiedAt,
                },
            }),
        );
        for (const savedAttemptId of [undefined, "unrelated-git-attempt"]) {
            await writeSavedDeliveryContext(f, id, execution, { ...execution, worktreeId: savedAttemptId }, "running");
            const transcript = (await f.control.list(id))[0].contents;
            await resumed.send({ kind: "resume-command", sessionId: id });
            const withoutProof = await resumed.read();
            assertEquals(withoutProof.savedId, id, JSON.stringify(withoutProof));
            assertEquals(withoutProof.workflowContext?.status, "verified");
            assertEquals(withoutProof.workflowContext?.validationProgress?.outcome, "paused");
            assert(withoutProof.activeWorkflow, "An unproven attempt must keep its execution owner");
            assertEquals(withoutProof.activeWorkflow.worktreeId, savedAttemptId);
            assertEquals(withoutProof.activeWorkflow.triageMeta.planId, execution.triageMeta.planId);
            assertEquals((await f.control.list(id))[0].contents, transcript);
            assertEquals(await git(upstream, ["rev-parse", targetRef]), target);
        }
        const replacementExecution = { ...execution, worktreeId: replacement };
        await writeSavedDeliveryContext(f, id, replacementExecution, replacementExecution, "running");
        const registeredTranscript = (await f.control.list(id))[0].contents;
        await resumed.send({ kind: "resume-command", sessionId: id });
        const registered = await resumed.read();
        assertEquals(registered.savedId, id, JSON.stringify(registered));
        assertEquals(registered.workflowContext?.validationProgress?.outcome, "verified");
        assertEquals(registered.activeWorkflow?.worktreeId, replacement);
        assertEquals((await f.control.list(id))[0].contents, registeredTranscript);
        // A saved verified phase is historical. Rewinding the isolated target removes current proof.
        await git(upstream, ["update-ref", targetRef, originalTarget, target]);
        try {
            await resumed.send({ kind: "resume-command", sessionId: id });
            const rewound = await resumed.read();
            assertEquals(rewound.savedId, id, JSON.stringify(rewound));
            assertEquals(rewound.workflowContext?.validationProgress?.outcome, "paused");
            assertEquals(rewound.activeWorkflow?.worktreeId, replacement);
            assertEquals((await f.control.list(id))[0].contents, registeredTranscript);
        } finally {
            await git(upstream, ["update-ref", targetRef, target, originalTarget]);
        }
        await onExecutionHost(() => pruneEntry(f.remoteProject, replacement));

        await writeSavedDeliveryContext(f, id, execution, execution, null);
        const legacyTranscript = (await f.control.list(id))[0].contents;
        await resumed.send({ kind: "resume-command", sessionId: id });
        const legacy = await resumed.read();
        assertEquals(legacy.savedId, id, JSON.stringify(legacy));
        assertEquals(legacy.workflowContext?.status, "verified");
        assertEquals((await f.control.list(id))[0].contents, legacyTranscript);

        await writeSavedDeliveryContext(f, id, execution, execution, "running");
        const saved = (await f.control.list(id))[0].contents;
        await resumed.send({ kind: "resume-command", sessionId: id });
        const settled = await resumed.read();
        assertEquals(settled.savedId, id, JSON.stringify(settled));
        assertEquals(settled.workflowContext?.validationProgress?.outcome, "verified");
        assertEquals(settled.activeWorkflow, null, JSON.stringify(settled));
        assertEquals((await f.control.list(id))[0].contents, saved);

        const scriptOrdinaryTurn = () =>
            f.setModelMessages([
                fauxAssistantMessage(fauxToolCall("write", { path: "turn-root.txt", content: "ordinary turn\n" })),
                fauxAssistantMessage(fauxText("Checked the active project.")),
            ]);
        scriptOrdinaryTurn();
        await resumed.send({ kind: "turn", text: "Write turn-root.txt in the current project." });
        const ordinary = await resumed.read();
        assertEquals(ordinary.ok, true, ordinary.error);
        assertEquals(ordinary.activeWorkflow, null);
        assertEquals(await readFile(join(f.remoteProject, "turn-root.txt"), "utf8"), "ordinary turn\n");
        assertEquals(f.modelRequests.length, models + 2);

        let executionSessionId: string | undefined;
        // Rewind between the prompt's synchronization and its owner admission. Its
        // hydrated Agent must use the checkout even after the idle view released it.
        await git(f.remoteProject, ["worktree", "add", checkout, worktreeId]);
        let synchronized = false;
        let rewound = false;
        f.policy.handle = (request, path, response) => {
            if (path === "/session/control" && request.kind === "list") synchronized = true;
            return Promise.resolve(response);
        };
        f.policy.before = async (request, path) => {
            if (path === "/session/control" && request.kind === "begin" && synchronized && !rewound) {
                await git(upstream, ["update-ref", targetRef, originalTarget, target]);
                rewound = true;
            }
            return undefined;
        };
        try {
            scriptOrdinaryTurn();
            await resumed.send({ kind: "turn", text: "Write turn-root.txt in the execution checkout." });
            const activeTurn = await resumed.read();
            assert(rewound, "Rewind the published target after synchronization and before hydration");
            assertEquals(activeTurn.ok, true, activeTurn.error);
            assertEquals(activeTurn.activeWorkflow?.worktreeId, worktreeId);
            assertEquals(activeTurn.activeAgent, "plan-engineer");
            executionSessionId = activeTurn.sessionId;
            assert(executionSessionId);
            const written = await readFile(join(checkout, "turn-root.txt"), "utf8").catch(() => null);
            if (!written) {
                const transcript = (await f.control.list(id))[0].contents;
                throw new Error(transcript?.split("\n").slice(-14).join("\n"));
            }
            assertEquals(written, "ordinary turn\n");
            assertEquals(f.modelRequests.length, models + 4);
        } finally {
            f.policy.before = undefined;
            f.policy.handle = undefined;
            await git(f.remoteProject, ["worktree", "remove", "--force", checkout]);
        }
        await git(upstream, ["update-ref", targetRef, target, originalTarget]);
        try {
            f.setModelMessages([
                fauxAssistantMessage(fauxToolCall("write", { path: "after-delivery.txt", content: "project root\n" })),
                fauxAssistantMessage(fauxText("Continued the conversation.")),
            ]);
            await resumed.send({ kind: "continue-turn", text: "Write after-delivery.txt in the current project." });
            const continued = await resumed.read();
            assertEquals(continued.sessionId, executionSessionId);
            assertEquals(continued.ok, true, continued.error);
            assertEquals(continued.activeWorkflow, null);
            assertEquals(continued.activeAgent, "remote-runtime");
            assertEquals(await readFile(join(f.remoteProject, "after-delivery.txt"), "utf8"), "project root\n");

            const prompts = join(f.remoteProject, ".wld", "prompts");
            await mkdir(prompts, { recursive: true });
            await writeFile(
                join(prompts, "after-publication.md"),
                "---\nagent: remote-runtime\n---\nRead the delivered change from the admitted primary checkout.\n",
            );
            let namedInput = "";
            f.setModelResponseFactory((context) => {
                namedInput = JSON.stringify(context.messages.findLast(({ role }) => role === "user"));
                return fauxAssistantMessage(fauxText("Confirmed the delivery."));
            });
            await resumed.send({ kind: "continue-turn", text: "/after-publication keep the delivery context" });
            const named = await resumed.read();
            assertEquals(named.sessionId, executionSessionId);
            assertEquals(named.savedId, id);
            assertEquals(named.ok, true, named.error);
            assertEquals(named.activeWorkflow, null);
            assertEquals(named.activeAgent, "remote-runtime");
            assertStringIncludes(namedInput, "Read the delivered change from the admitted primary checkout.");
            assertStringIncludes(namedInput, "keep the delivery context");
        } finally {
            await git(upstream, ["update-ref", targetRef, originalTarget, target]);
        }
        try {
            // Run another real execution turn while the same target is rewound, then
            // end it explicitly while its checkout is still present and writable.
            await git(f.remoteProject, ["worktree", "add", checkout, worktreeId]);
            try {
                scriptOrdinaryTurn();
                await resumed.send({ kind: "continue-turn", text: "Write turn-root.txt before clearing execution." });
                const running = await resumed.read();
                assertEquals(running.sessionId, executionSessionId);
                assertEquals(running.ok, true, running.error);
                assertEquals(running.activeWorkflow?.worktreeId, worktreeId);
                assertEquals(running.activeAgent, "plan-engineer");
                assertEquals(await readFile(join(checkout, "turn-root.txt"), "utf8"), "ordinary turn\n");

                await writeSavedDeliveryContext(f, id, execution, null);
                f.setModelMessages([
                    fauxAssistantMessage(fauxToolCall("write", { path: "after-clear.txt", content: "project only\n" })),
                    fauxAssistantMessage(fauxText("Continued after the clear.")),
                ]);
                await resumed.send({ kind: "continue-turn", text: "Write after-clear.txt in the current project." });
                const cleared = await resumed.read();
                assertEquals(cleared.sessionId, executionSessionId);
                assertEquals(cleared.ok, true, cleared.error);
                assertEquals(cleared.activeWorkflow, null);
                assertEquals(cleared.activeAgent, "remote-runtime");
                assertEquals(await readFile(join(f.remoteProject, "after-clear.txt"), "utf8"), "project only\n");
                assertEquals(await readFile(join(checkout, "after-clear.txt"), "utf8").catch(() => null), null);
            } finally {
                await git(f.remoteProject, ["worktree", "remove", "--force", checkout]);
            }

            await writeSavedDeliveryContext(f, id, execution, execution);
            const afterTurn = (await f.control.list(id))[0].contents;
            await resumed.send({ kind: "resume-command", sessionId: id });
            const stale = await resumed.read();
            assertEquals(stale.savedId, id);
            assertEquals(stale.activeWorkflow?.worktreeId, execution.worktreeId);
            assertEquals(stale.activeWorkflow?.triageMeta.planId, execution.triageMeta.planId);
            assertEquals((await f.control.list(id))[0].contents, afterTurn);
            await assertNewerClearWins(f, resumed, id, execution);
        } finally {
            if (rewound) await git(upstream, ["update-ref", targetRef, target, originalTarget]);
        }

        await onExecutionHost(() =>
            recordPlanEvent({
                cwd: f.remoteProject,
                planName: execution.planName,
                event: "review_reopened",
                currentStatus: "verified",
            }),
        );
        await writeSavedDeliveryContext(f, id, execution, execution);
        const reopenedTranscript = (await f.control.list(id))[0].contents;
        await resumed.send({ kind: "resume-command", sessionId: id });
        const reopened = await resumed.read();
        assertEquals(reopened.savedId, id);
        assertEquals(reopened.activeWorkflow?.worktreeId, execution.worktreeId);
        assertEquals(reopened.activeWorkflow?.triageMeta.planId, execution.triageMeta.planId);
        assertEquals((await f.control.list(id))[0].contents, reopenedTranscript);

        const current = await onExecutionHost(async () => {
            const cwd = f.remoteProject;
            const { planName } = execution;
            await recordPlanEvent({ cwd, planName, event: "review_approved", currentStatus: "draft" });
            await recordPlanEvent({ cwd, planName, event: "readiness_passed", currentStatus: "approved" });
            const plan = await checkoutPlanDocuments.open(cwd).load(planName);
            assert(plan);
            return await startActiveExecutionWorkflow({
                cwd,
                planName,
                currentStatus: "ready_for_work",
                triageMeta: plan.attrs,
            });
        });
        assert(current.worktreeId && current.worktreeId !== execution.worktreeId);
        assert(current.executionCwd && current.executionCwd !== execution.executionCwd);
        await writeSavedDeliveryContext(f, id, execution, current);
        const executingTranscript = (await f.control.list(id))[0].contents;
        const executingEvidence = await readOnlyEvidenceSnapshot(f.remoteProject, f.remoteHome);
        await resumed.send({ kind: "resume-command", sessionId: id });
        const executing = await resumed.read();
        assertEquals(executing.savedId, id);
        assertEquals(executing.activeWorkflow?.worktreeId, current.worktreeId);
        assertEquals(executing.activeWorkflow?.executionCwd, current.executionCwd);
        assertEquals((await f.control.list(id))[0].contents, executingTranscript);
        assertEquals(await readOnlyEvidenceSnapshot(f.remoteProject, f.remoteHome), executingEvidence);
        assertEquals(await git(upstream, ["show-ref"]), refs);
        assertEquals(await ciRuns(f), ci);
        assertEquals(f.modelRequests.length, models + 11);
        await resumed.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("SSH preserves the selected directory and Agent when a Session never owned execution", async () => {
    await withRetainedRemoteRuntimeFixture(async (f) => {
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

async function assertNewerClearWins(
    fixture: RuntimeFixture,
    client: Awaited<ReturnType<RuntimeFixture["start"]>>,
    sessionId: string,
    execution: ActiveExecutionWorkflow,
) {
    const binary = join(dirname(fixture.remoteCommandLog), "bin", "git");
    const script = await readFile(binary, "utf8");
    const entered = join(fixture.remoteHome, "old-proof-started");
    const release = join(fixture.remoteHome, "old-proof-release");
    await writeFile(
        binary,
        `#!/bin/sh
if [ "$1" = "ls-remote" ] && [ ! -e '${entered}' ]; then
    touch '${entered}'
    while [ ! -e '${release}' ]; do sleep 0.01; done
fi
${script.slice(script.indexOf("\n") + 1)}`,
    );
    try {
        // Both transcripts supersede the in-memory owner, and the older one is held
        // while it is checking Git. Neither can publish partial state.
        await writeSavedDeliveryContext(fixture, sessionId, execution, null);
        await client.send({ kind: "sync-start" });
        assertEquals((await client.read()).kind, "sync-started");
        const initialClear = await client.read();
        assertEquals(initialClear.kind, "sync");
        assertEquals(initialClear.activeWorkflow, null);

        await writeSavedDeliveryContext(fixture, sessionId, execution, execution);
        const olderGeneration = (await fixture.control.list(sessionId))[0].generation;
        await client.send({ kind: "sync-start" });
        assertEquals((await client.read()).kind, "sync-started");
        await within(
            (async () => {
                while (!(await readFile(entered).catch(() => null)))
                    await new Promise((resolve) => setTimeout(resolve, 10));
            })(),
        );

        await writeSavedDeliveryContext(fixture, sessionId, execution, null);
        const latest = (await fixture.control.list(sessionId))[0];
        assert((latest.generation ?? -1) > (olderGeneration ?? -1));
        await client.send({ kind: "sync-start" });
        const duringOldSync = await client.read();
        assertEquals(duringOldSync.kind, "sync-started");
        assertEquals(duringOldSync.activeWorkflow, null);
        const cleared = await client.read();
        assertEquals(cleared.kind, "sync");
        assertEquals(cleared.ok, true, cleared.error);
        assertEquals(cleared.activeWorkflow, null);

        await writeFile(release, "");
        const superseded = await client.read();
        assertEquals(superseded.kind, "sync");
        assertEquals(superseded.ok, true, superseded.error);
        assertEquals(superseded.activeWorkflow, null);
        assertEquals((await fixture.control.list(sessionId))[0].contents, latest.contents);
    } finally {
        await writeFile(release, "");
        await writeFile(binary, script);
    }
}

/** Retain the old delivered footer next to the latest execution snapshot using the real laptop writer. */
async function writeSavedDeliveryContext(
    fixture: RuntimeFixture,
    sessionId: string,
    published: ActiveExecutionWorkflow | null,
    active: ActiveExecutionWorkflow | null,
    outcome: "running" | "verified" | null = "verified",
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
            status: outcome === "verified" ? "verified" : "implemented",
            validationProgress: outcome
                ? createValidationProgress({ outcome, stage: outcome === "verified" ? "terminal" : "merge" })
                : undefined,
        });
    }
    appendExecutionWorkflowSnapshot(manager, active);
    for (const entry of manager.getEntries().slice(start)) {
        owner.handle({ operation, sequence: sequence++, kind: "append", contents: JSON.stringify(entry) + "\n" });
    }
    await fixture.control.checkpoint(operation);
}

test("transport loss during active validation resumes with uncertainty, without replaying CI or publication", async () => {
    await withRetainedRemoteRuntimeFixture(async (f) => {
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
        const evidenceBefore = await readOnlyEvidenceSnapshot(f.remoteProject, f.remoteHome);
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
        assertEquals(await readOnlyEvidenceSnapshot(f.remoteProject, f.remoteHome), evidenceBefore);
        await resumed.send({ kind: "local-validation-recovery" });
        const local = await resumed.read();
        assertEquals(local.result?.kind, loaded.workflowContext?.validationProgress?.outcome, JSON.stringify(local));
        const checkpoint = local.priorValidationCheckpoint;
        assert(checkpoint, JSON.stringify(local));
        assertEquals(checkpoint.state, "running");
        assertEquals(checkpoint.nextPhase, "mechanical");
        assertEquals(local.validationCheckpoint?.state, "paused");
        assertEquals(local.validationCheckpoint?.nextPhase, checkpoint.nextPhase);
        assertEquals(local.validationCheckpoint?.generation, checkpoint.generation);
        assertEquals(local.validationCheckpoint?.attemptId, checkpoint.attemptId);
        assertEquals(await ciRuns(f), 1, "Local recovery cancels before external CI effects");
        assertEquals(f.modelRequests.length, models);
        await resumed.send({ kind: "workflow-validate" });
        const continued = await readWorkflowResult(resumed);
        assertEquals(continued.result?.kind, "verified", JSON.stringify(continued));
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

async function readOnlyEvidenceSnapshot(project: string, home: string) {
    const trees = [];
    for (const root of [project, join(home, ".wld", "projects"), join(home, ".wld/worktrees")]) {
        trees.push({
            root,
            entries: await snapshotProjectTree(root).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") throw error;
                return [];
            }),
        });
    }
    return trees;
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { captureWorktreeTree, projects } from "@runwield/projects";
import { resolveSessionContinuation } from "@runwield/session-runtime/services";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { finishPlanPublication, publishValidatedPlan } from "@runwield/workflow/publication";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { configureFixtureIdentity, git } from "../../git-test-fixture.ts";
import { makeManagedSessionFixture } from "../session-runtime/testing/managed-session-fixture.ts";

for (const selection of ["publication", "manual Engineer"] as const) {
    const title =
        selection === "publication"
            ? "a published Session reconnects to the primary checkout after its worktree is removed"
            : "a later explicit Engineer selection reopens in the linked launch checkout after publication";
    test(title, async () => {
        await withRuntimeCommandFixture(
            "published-session-restart-",
            async ({ homeDir, projectRoot, alternateRoot, setModelResponseFactory }) => {
                await git(projectRoot, ["init", "-b", "main"]);
                await configureFixtureIdentity(projectRoot);
                await writeFile(join(projectRoot, ".gitignore"), ".wld/\n");
                await writeFile(join(projectRoot, "README.md"), "Before implementation\n");
                await git(projectRoot, ["add", "."]);
                await git(projectRoot, ["commit", "-m", "Project baseline"]);

                const launch = join(alternateRoot, "launch");
                await git(projectRoot, ["worktree", "add", "-b", "launch", launch]);
                const project = await projects.open(projectRoot);
                const { plans } = openPlanStore(project);
                const draft = await plans.write({
                    name: "delivery",
                    body: "# Deliver the change",
                    settings: { targetBranch: "main" },
                });
                const hash = approvalHash(draft.body);
                await plans.approve(draft.id, hash);
                const workflow = await openCheckoutWorkflow({
                    cwd: projectRoot,
                    planId: draft.id,
                    planName: draft.name,
                });
                const attempt = await workflow.startOrResume();
                const { executionCwd, executionId, writer } = attempt.state;
                assert(executionCwd && executionId && writer);
                const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot: launch });
                let handle = fixture.openRuntime("test", "delivery-before-publication");
                try {
                    await handle.runtime.rollManagedSessionSegment(handle.adoptedSessionId, {
                        kind: "execution",
                        transcriptCwd: executionCwd,
                        continuation: null,
                    });
                    await handle.runtime.setActiveExecutionWorkflow(handle.adoptedSessionId, {
                        ...attempt.state,
                        writer: undefined,
                    });
                    const healthy = await resolveSessionContinuation(projectRoot, fixture.session.runwieldSessionId);
                    assert(healthy?.kind === "available");
                    assert.equal(healthy.resumeCwd, executionCwd);

                    await writeFile(join(executionCwd, "feature.txt"), "Delivered implementation\n");
                    await attempt.acceptCompletion({ executionReport: "Delivered the requested implementation." });
                    await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
                    await plans.advance(writer, { type: "set_status", status: "reviewed" });
                    await publishValidatedPlan(project, writer, executionId, hash, {
                        expectedTree: await captureWorktreeTree(executionCwd),
                    });
                    const verified = await finishPlanPublication(project, writer, executionId, hash);
                    assert.equal(verified.state.status, "verified");
                    if (selection === "manual Engineer") {
                        const cleared = await handle.runtime.clearActiveExecutionWorkflow(handle.adoptedSessionId);
                        assert.equal(cleared.ok, true);
                        assert.equal(handle.runtime.getRuntimeActiveExecutionWorkflow(handle.adoptedSessionId), null);
                    }
                    await git(projectRoot, ["worktree", "remove", executionCwd]);
                    if (selection === "manual Engineer") {
                        const cleared = await resolveSessionContinuation(
                            projectRoot,
                            fixture.session.runwieldSessionId,
                        );
                        assert(cleared?.kind === "available");
                        assert.equal(cleared.cwd, projectRoot);
                        const switched = await handle.runtime.switchAgent(handle.adoptedSessionId, {
                            agentName: "engineer",
                            releaseActiveWorkflow: true,
                        });
                        assert.equal(switched.ok, true);
                        assert.equal(handle.runtime.getSessionSnapshot(handle.adoptedSessionId)?.cwd, launch);
                    }
                    const expected = selection === "publication" ? projectRoot : launch;

                    handle = await fixture.restartRuntime(handle, "delivery-after-publication");
                    let sessionId = handle.adoptedSessionId;
                    if (selection === "manual Engineer") {
                        const resumed = await handle.runtime.resumeSession({
                            cwd: projectRoot,
                            sessionId: fixture.session.runwieldSessionId,
                        });
                        assert.equal(resumed?.cwd, expected);
                        sessionId = resumed.sessionId;
                    }
                    const released = await resolveSessionContinuation(projectRoot, fixture.session.runwieldSessionId);
                    assert(released?.kind === "available");
                    assert.equal(released.resumeCwd, expected);
                    const seen: string[] = [];
                    setModelResponseFactory((context) => {
                        seen.push(JSON.stringify(context.messages));
                        return fauxAssistantMessage(fauxText("The saved Session is still usable."));
                    });
                    const reply = await handle.runtime.promptUserTurn(sessionId, {
                        initialRequest: "Explain what was delivered.",
                    });
                    assert.equal(reply.ok, true);
                    if (selection === "manual Engineer")
                        assert.equal(handle.runtime.getEffectiveAgentName(sessionId), "engineer");
                    assert.equal(handle.runtime.getSessionSnapshot(sessionId)?.cwd, expected);
                    assert.equal(seen.length, 1);
                } finally {
                    await attempt.release();
                    await handle.close();
                    await fixture.cleanup();
                }
            },
        );
    });
}

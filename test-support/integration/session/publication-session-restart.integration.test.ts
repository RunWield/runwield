import { test } from "node:test";
import assert from "node:assert/strict";
import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { captureWorktreeTree, projectGit, projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { HostedSession } from "@runwield/session-runtime/host";
import { switchActiveAgent } from "@runwield/session-runtime/host/active-agent";
import { runRootTurn } from "@runwield/session-runtime/host/native-session";
import { createEngineValidationArgs } from "@runwield/session-runtime/host/validation";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { resolveSessionContinuation } from "@runwield/session-runtime/services";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { planTriage } from "@runwield/workflow/state";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { finishPlanPublication, publishValidatedPlan } from "@runwield/workflow/publication";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { configureFixtureIdentity, git } from "../../git-test-fixture.ts";
import { makeManagedSessionFixture } from "../session-runtime/testing/managed-session-fixture.ts";
import { makePublicationOutcomeFixture } from "../workflow/testing/publication-outcome-fixture.ts";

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

for (const failHandoff of [false, true]) {
    test(`interactive delivery ${failHandoff ? "keeps the worktree when handoff fails" : "moves the Session before removing its worktree"}`, async () => {
        await withRuntimeCommandFixture(
            "publication-live-session-",
            async ({ projectRoot, setModelResponseFactories }) => {
                const {
                    project,
                    plans,
                    planId,
                    attemptId,
                    executionCwd,
                    landingBranch,
                    epicPath,
                    planningBranch,
                    state,
                    dispose,
                } = await makePublicationOutcomeFixture(projectRoot, false, "epic-child");
                await workflowExecutionPreferences.update(project.root, "project", {
                    key: "autoGenerateWorkRecords",
                    enabled: false,
                });
                setExactProjectCustomSetting("verification_command", "test -f feature.txt", project.root);
                setExactProjectCustomSetting("codereview", "none", project.root);
                const plan = await plans.get(planId);
                const writer = await plans.lock(planId, "interactive fixture");
                const hostedSession = new HostedSession({ id: "publication-cleanup", cwd: executionCwd });
                try {
                    hostedSession.setActiveExecutionWorkflow({ ...state, writer });
                    await switchActiveAgent(hostedSession, { agentName: "engineer", cwd: executionCwd });
                    setModelResponseFactories([
                        () =>
                            fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "feature.txt" })),
                        () =>
                            fauxAssistantMessage(
                                fauxToolCall("review_complete", {
                                    approved: true,
                                    feedback: "Reviewed the delivered feature.",
                                }),
                            ),
                        () => fauxAssistantMessage(fauxToolCall("bash", { command: "pwd; cat feature.txt" })),
                        () => fauxAssistantMessage(fauxText("The feature landed on the Epic branch.")),
                    ]);
                    const ports = createEngineValidationArgs({
                        hostedSession,
                        planName: plan.name,
                        planContent: plan.body,
                        triageMeta: planTriage(plan),
                        git: projectGit,
                        localCI: sessionMechanicalValidation,
                    });
                    const original = ports.session.handoffVerifiedPublication;
                    const observed: string[] = [];
                    ports.session.handoffVerifiedPublication = async (root) => {
                        assert.equal(hostedSession.cwd, executionCwd);
                        assert.ok((await lstat(executionCwd)).isDirectory());
                        assert.ok(await plans.deliveryReport(planId));
                        observed.push("before handoff");
                        if (failHandoff)
                            throw new Error("Could not rebuild the Engineer Session in the primary checkout.");
                        await original(root);
                        assert.equal(hostedSession.cwd, project.root);
                        assert.ok((await lstat(executionCwd)).isDirectory());
                        observed.push("after handoff");
                    };
                    const result = await runValidationAttempt({
                        projectRoot: project.root,
                        planName: plan.name,
                        writer,
                        expectedExecutionId: attemptId,
                        runtime: { kind: "core", session: ports.session, bindPorts: () => ports },
                    });
                    assert.equal(result.kind, "verified", result.reason ?? "Expected Verified delivery.");
                    assert.equal(
                        await git(project.root, ["show", `${landingBranch}:feature.txt`]),
                        "delivered feature",
                    );
                    if (failHandoff) {
                        assert.deepEqual(observed, ["before handoff"]);
                        assert.match(result.reason ?? "", /Could not finish the post-verification handoff/);
                        assert.equal(hostedSession.cwd, executionCwd);
                        assert.ok((await lstat(executionCwd)).isDirectory());
                    } else {
                        assert.deepEqual(observed, ["before handoff", "after handoff"]);
                        assert.equal(result.reason, undefined);
                        assert.equal(hostedSession.rootAgentState.readSelection()?.cwd, project.root);
                        await assert.rejects(lstat(executionCwd), { code: "ENOENT" });
                        const worktrees = await git(project.root, ["worktree", "list", "--porcelain"]);
                        assert.ok(epicPath && worktrees.includes(epicPath));
                        assert.ok(!worktrees.includes(executionCwd));
                        const branches = await git(project.root, ["branch", "--list", "plan/*", "wld/*"]);
                        assert.ok(planningBranch && !branches.includes(planningBranch));
                        assert.ok(state.worktreeBranch && !branches.includes(state.worktreeBranch));
                        const reply = await runRootTurn({
                            hostedSession,
                            agentName: "engineer",
                            userRequest: "Explain what was delivered.",
                        });
                        assert.ok(JSON.stringify(reply).includes("The feature landed on the Epic branch."));
                        assert.ok(JSON.stringify(reply).includes(`${project.root}\\nbase`));
                        assert.equal(hostedSession.cwd, project.root);
                    }
                } finally {
                    await hostedSession.dispose();
                    await dispose();
                }
            },
        );
    });
}

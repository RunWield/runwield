import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { approvalHash, openPlanStore, planRevision, type Plan } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { createInteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { buildWorkflowPresentation } from "@runwield/workflow-presentation";
import {
    makeSessionProcessFixture,
    waitForSession,
    type SessionProcess,
} from "../../test-support/desktop/session-process-fixture.ts";
import { git } from "../../test-support/git-test-fixture.ts";
import { withBrowserPlanProgressReader } from "../../test-support/desktop/browser-plan-progress-fixture.ts";
import { connectAcpClient } from "./client.ts";
import {
    WORKSPACE_WORKFLOW_PREFIX,
    type WorkflowActionInput,
    type WorkspaceProjectContext,
    type WorkspaceWorkflowAction,
} from "./workspace-contract.ts";

const timeout = { timeout: 45000 };
const question = { question: { type: "text" as const, prompt: "What should change?", allowEmpty: false } };

async function withWorkflow(check: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
    const fixture = await makeSessionProcessFixture();
    try {
        await check(await setup(fixture));
    } finally {
        await fixture.cleanup();
    }
}

async function setup(fixture: Awaited<ReturnType<typeof makeSessionProcessFixture>>) {
    const runtime = fixture.launch(true);
    const registration = await runtime.client.registerProject({ root: fixture.project });
    ok(registration.status === "ok");
    const { projectId } = registration.project;
    const { context } = await runtime.client.readProject({ projectId });
    const project = await projects.byId(projectId);
    ok(project);
    const plans = openPlanStore(project).plans;
    return { fixture, runtime, context, project, plans };
}

function act(
    runtime: SessionProcess,
    context: WorkspaceProjectContext,
    plan: Plan,
    action: WorkspaceWorkflowAction,
    extras: Partial<WorkflowActionInput> = {},
) {
    return runtime.client.workflowRequest("act", {
        context,
        planId: plan.id,
        requestId: crypto.randomUUID(),
        action,
        expectedRevision: planRevision(plan),
        ...extras,
    });
}

async function progress(runtime: SessionProcess, context: WorkspaceProjectContext, planId: string) {
    const result = await runtime.client.workflowRequest("progress", { context, planId });
    ok(!("kind" in result), JSON.stringify(result));
    return result;
}

async function reviewRun(
    runtime: SessionProcess,
    context: WorkspaceProjectContext,
    opened: Awaited<ReturnType<typeof act>>,
) {
    ok(opened.kind === "review", JSON.stringify(opened));
    const { planId, sessionId, operationId, interactionId } = opened;
    const address = { context, planId, sessionId, operationId, interactionId };
    const displayed = await runtime.client.planRequest("readReview", address);
    const result = await runtime.client.planRequest("decideReview", {
        ...address,
        requestId: "approve-run",
        memberId: planId,
        stateRevision: displayed.stateRevision,
        documentRevision: displayed.review.documentRevision,
        decision: { approved: true, approvalAction: "run" },
    });
    equal(result.status, "accepted");
    return sessionId;
}

async function savedSession(root: string, plan: Plan, laterPlan?: Plan) {
    const owner = openOwnerCoordinationStore();
    const runtime = createInteractiveSessionRuntime({ sessionStore: owner });
    try {
        const { sessionId } = await runtime.createSession({ cwd: root });
        for (const associated of laterPlan ? [plan, laterPlan] : [plan]) {
            await runtime.recordPlanAssociation(sessionId, {
                planId: associated.id,
                planName: associated.name,
                purpose: "planning",
            });
        }
        const session = runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId;
        ok(session);
        return session;
    } finally {
        await runtime.closeAllSessionsWhenIdle();
        owner.close();
    }
}

async function savedFiles(path: string) {
    const files = await readdir(path, { recursive: true, withFileTypes: true });
    return Object.fromEntries(
        await Promise.all(
            files
                .filter((entry) => entry.isFile())
                .map(async (entry) => {
                    const name = join(entry.parentPath, entry.name);
                    return [name, await readFile(name, "utf8")];
                }),
        ),
    );
}

async function waitForProgress(
    runtime: SessionProcess,
    context: WorkspaceProjectContext,
    planId: string,
    predicate: (value: Awaited<ReturnType<typeof progress>>) => boolean,
) {
    for (let i = 0; i < 150; i++) {
        const value = await progress(runtime, context, planId);
        if (predicate(value)) return value;
        await Bun.sleep(30);
    }
    throw new Error(`Plan ${planId} did not reach the requested workflow state: ${JSON.stringify(await progress(runtime, context, planId))}
${runtime.stderr()}`);
}

test("WS-DESKTOP-8: progress reads saved workflow state and live decisions without effects", timeout, async () => {
    await withWorkflow(async ({ fixture, runtime, context, project, plans }) => {
        const draft = await plans.write({ name: "draft", body: "# Draft" });
        const ready = await plans.write({ name: "approved", body: "# Approved" });
        const approved = await plans.approve(ready.id, approvalHash(ready.body));
        const running = await plans.write({
            name: "running",
            body: "# Running",
            settings: { executionAgent: "engineer", collaborationRecommendation: "autonomous" },
        });
        const start = await plans.approve(running.id, approvalHash(running.body));
        const held = await plans.write({ name: "held", body: "# Held" });
        const heldWriter = await plans.lock(held.id, "fixture");
        await plans.advance(heldWriter, { type: "set_status", status: "on_hold" });
        await plans.unlock(heldWriter);
        const finished = await plans.write({ name: "finished", body: "# Verified" });
        const writer = await plans.lock(finished.id, "fixture");
        await plans.approve(finished.id, approvalHash(finished.body), writer);
        await plans.start(writer);
        await plans.advance(writer, { type: "implement" });
        await plans.advance(writer, { type: "set_status", status: "reviewed" });
        await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
        await plans.advance(writer, { type: "publication", outcome: { status: "in_place" } });
        await plans.advance(writer, { type: "verify", at: "2026-12-22T12:00:00Z" });
        await plans.unlock(writer);
        const active = await startActiveExecutionWorkflow({ project, planId: start.id });
        ok(active.writer);
        await plans.unlock(active.writer);
        const runningSession = await savedSession(project.root, running);
        await runtime.client.openProject({ projectId: context.projectId });
        await runtime.client.load(runningSession);
        fixture.provider.enqueue(question);
        const turn = runtime.client.send(runtime.binding(), "Ask a question about the running Plan.");
        void turn.catch(() => {}); // Teardown settles the waiting question.
        await runtime.wait((value) => value.phase === "awaiting_answer");
        await waitForProgress(runtime, context, running.id, (value) => value.liveDecision?.kind === "question");
        const savedBefore = await savedFiles(project.path);
        const refs = await git(project.root, ["show-ref"]);
        const trees = await git(project.root, ["worktree", "list", "--porcelain"]);
        const registry = await runtime.client.listProjects();
        await withBrowserPlanProgressReader(fixture.home, context.projectId, async (readBrowserProgress) => {
            // Browser response and ACP projection retain the same saved stage evidence.
            for (const [plan, status, next] of [
                [draft, "draft", "open_plan"],
                [approved, "approved", "review_plan"],
                [running, "in_progress", "answer_agent"],
                [held, "on_hold", "resume_from_hold"],
                [finished, "verified", "open_plan"],
            ] as const) {
                const browser = await readBrowserProgress(plan.id);
                const browserAction = buildWorkflowPresentation({
                    status: browser.plan.status,
                    sessionState: browser.sessionState,
                    canResume: browser.canResume,
                    canRecover: browser.canRecover,
                    hasWorkingSession: Boolean(browser.sessionHref),
                    hasLiveQuestion: Boolean(browser.interactionHref),
                    hasPlanReview: browser.reviewKind === "plan",
                    hasCodeReview: browser.reviewKind === "code",
                }).action;
                const report = await progress(runtime, context, plan.id);
                equal(report.plan.status, status);
                equal(report.nextAction?.kind, next);
                deepEqual(report.nextAction, browserAction);
                deepEqual(report.stages, browser.stages);
                deepEqual(await progress(runtime, context, plan.id), report);
                if (plan.id === running.id) equal(report.liveDecision?.sessionId, runningSession);
            }
        });
        deepEqual(await savedFiles(project.path), savedBefore);
        equal(await git(project.root, ["show-ref"]), refs);
        equal(await git(project.root, ["worktree", "list", "--porcelain"]), trees);
        deepEqual(await runtime.client.listProjects(), registry);
        equal(fixture.provider.requests.length, 1);
        const child = Bun.spawn([fixture.bunExecutable, fixture.sourceCliPath, "acp"], {
            cwd: fixture.project,
            env: fixture.env,
            stdin: "pipe",
            stdout: "pipe",
            stderr: "inherit",
        });
        const writable = new WritableStream<Uint8Array>({
            write(bytes) {
                child.stdin.write(bytes);
                child.stdin.flush();
            },
        });
        const ordinary = connectAcpClient({ transport: { readable: child.stdout, writable } });
        try {
            await ordinary.agent.request("initialize", { protocolVersion: 1 });
            await rejects(
                ordinary.agent.request(`${WORKSPACE_WORKFLOW_PREFIX}progress`, { context, planId: draft.id }),
                { data: { code: "workflow_not_negotiated" } },
            );
        } finally {
            child.stdin.end();
            await child.exited;
        }
    });
});

test("WS-PLAN-2: Resume planning through ACP starts one Session and one turn", timeout, async () => {
    await withWorkflow(async ({ fixture, runtime, context, plans }) => {
        let connection = runtime;
        let binding = context;
        for (const [type, agent] of [
            ["epic", "Architect"],
            ["change", "Planner"],
        ] as const) {
            const body = `# ${agent} draft\n\nOriginal scope.`;
            const plan = await plans.write({ name: `${type}-planning`, type, body });
            const before = fixture.provider.requests.length;
            fixture.provider.enqueue(question);
            const requestId = `${type}-resume`;
            const resume = () => act(connection, binding, plan, "resume_planning", { requestId });
            const started = await resume();
            ok(started.kind === "session", JSON.stringify(started));
            const pending = await waitForProgress(
                connection,
                binding,
                plan.id,
                (value) => value.liveDecision?.kind === "question",
            );
            equal(pending.liveDecision?.sessionId, started.sessionId);
            equal(fixture.provider.requests.length, before + 1);
            match(fixture.provider.requests[before].raw, /ask what the user wants to change before editing/i);
            match(fixture.provider.requests[before].raw, new RegExp(`\\b${agent}\\b`, "i"));
            deepEqual(await resume(), started);
            await connection.shutdown();
            connection = fixture.launch(true);
            binding = (await connection.client.readProject({ projectId: context.projectId })).context;
            deepEqual(await resume(), started);
            const detail = await connection.client.planRequest("detail", { context: binding, planId: plan.id });
            deepEqual(
                detail.sessions.map(({ runwieldSessionId }) => runwieldSessionId),
                [started.sessionId],
            );
            const owner = openOwnerCoordinationStore();
            try {
                deepEqual(
                    owner.listSessionPlanAssociations(started.sessionId, context.projectId).map(({ planId }) => planId),
                    [plan.id],
                );
            } finally {
                owner.close();
            }
            equal((await plans.getById(plan.id)).body, body);
            equal(fixture.provider.requests.length, before + 1);
        }
    });
});

test("WS-PLAN-5: workflow actions refuse stale, foreign and superseded requests", timeout, async () => {
    await withWorkflow(async ({ fixture, runtime, context, project, plans }) => {
        const plan = await plans.write({ name: "refusals", body: "# Keep this draft" });
        const otherPlan = await plans.write({ name: "other", body: "# Current Plan" });
        const stale = await act(runtime, context, plan, "resume_planning", { expectedRevision: "0".repeat(64) });
        ok(stale.kind === "refused" && stale.code === "stale_revision", JSON.stringify(stale));
        const other = join(fixture.home, "foreign-project");
        await mkdir(other);
        await git(other, ["init", "-b", "main"]);
        const foreign = await runtime.client.registerProject({ root: other });
        ok(foreign.status === "ok");
        const { context: foreignContext } = await runtime.client.readProject({ projectId: foreign.project.projectId });
        await rejects(act(runtime, { ...foreignContext, projectId: context.projectId }, plan, "resume_planning"), {
            data: { code: "wrong_context" },
        });
        const foreignProject = await projects.byId(foreign.project.projectId);
        ok(foreignProject);
        const foreignPlan = await openPlanStore(foreignProject).plans.write({ name: "foreign", body: "# Foreign" });
        await rejects(
            act(runtime, context, plan, "resume_planning", { sessionId: await savedSession(other, foreignPlan) }),
            { data: { code: "wrong_context" } },
        );
        const superseded = await savedSession(project.root, plan, otherPlan);
        const conflicting = await act(runtime, context, plan, "resume_planning", { sessionId: superseded });
        ok(conflicting.kind === "refused" && conflicting.code === "session_conflict", JSON.stringify(conflicting));
        const locked = await plans.lock(plan.id, "another writer");
        try {
            const bystander = await act(runtime, context, plan, "put_on_hold");
            ok(bystander.kind === "refused" && bystander.code === "writer_conflict", JSON.stringify(bystander));
            await runtime.client.openProject({ projectId: context.projectId });
            const requestId = "declined-takeover";
            const takeover = act(runtime, context, plan, "resume_planning", { requestId });
            try {
                const waiting = await waitForProgress(
                    runtime,
                    context,
                    plan.id,
                    (value) => value.liveDecision?.kind === "question",
                );
                ok(waiting.liveDecision);
                deepEqual(
                    await runtime.client.workflowRequest("resolveAction", { context, planId: plan.id, requestId }),
                    { kind: "unknown" },
                );
                await runtime.client.load(waiting.liveDecision.sessionId);
                await runtime.wait((value) => value.phase === "awaiting_answer");
                const prompt = runtime.view().question;
                ok(prompt);
                await runtime.client.answer(runtime.binding(), {
                    requestId: prompt.requestId,
                    action: "accept",
                    answer: "cancel",
                });
                const declined = await takeover;
                ok(declined.kind === "refused" && declined.code === "writer_conflict", JSON.stringify(declined));
            } catch (error) {
                void takeover.catch(() => {});
                throw error;
            }
        } finally {
            await plans.unlock(locked);
        }
        const review = await act(runtime, context, plan, "review_draft");
        ok(review.kind === "review", JSON.stringify(review));
        deepEqual(await act(runtime, context, plan, "resume_planning"), review);
        equal((await plans.readById(plan.id)).body, plan.body);
        equal((await plans.readById(plan.id)).state.status, "draft");

        const work = await plans.write({ name: "missing", body: "# Missing worktree" });
        await plans.approve(work.id, approvalHash(work.body));
        const active = await startActiveExecutionWorkflow({ project, planId: work.id });
        ok(active.writer);
        await plans.unlock(active.writer);
        ok(active.executionCwd);
        await git(project.root, ["worktree", "remove", active.executionCwd]);
        await savedSession(project.root, work);
        const current = await plans.readById(work.id);
        const missing = await act(runtime, context, current, "resume");
        ok(missing.kind === "refused" && missing.code === "worktree_missing", JSON.stringify(missing));
        equal(planRevision(await plans.readById(work.id)), planRevision(current));
        deepEqual(fixture.provider.requests, []);
    });
});

test("ACP-WORKSPACE-2: workflow actions apply once and lost replies resolve without replay", timeout, async () => {
    await withWorkflow(async ({ fixture, runtime, context, project, plans }) => {
        const draft = await plans.write({
            name: "workflow-run",
            body: "# Execute this Plan",
            settings: { executionAgent: "engineer", collaborationRecommendation: "autonomous" },
        });
        const plan = await plans.approve(draft.id, approvalHash(draft.body));
        const requestId = "saved-review-reply";
        const gate = runtime.delayNextResponse(`${WORKSPACE_WORKFLOW_PREFIX}act`);
        const pending = act(runtime, context, plan, "review_plan", { requestId });
        let response;
        try {
            await gate.received;
            const lookup = await runtime.client.workflowRequest("resolveAction", {
                context,
                planId: plan.id,
                requestId,
            });
            ok(lookup.kind === "recorded" && lookup.result.kind === "review", JSON.stringify(lookup));
            response = lookup.result;
            deepEqual(await act(runtime, context, plan, "review_plan", { requestId }), response);
            const conflict = await act(runtime, context, plan, "review_plan", {
                requestId,
                expectedRevision: "0".repeat(64),
            });
            ok(conflict.kind === "refused" && conflict.code === "receipt_conflict", JSON.stringify(conflict));
        } finally {
            gate.release();
            await pending;
        }
        fixture.provider.enqueue({ text: "Execution in the saved worktree.", hold: true });
        const sessionId = await reviewRun(runtime, context, response);
        await waitForSession(() => fixture.provider.requests.length === 1);
        const active = await plans.readById(plan.id);
        ok(active.state.executionId);
        const tree = await projectGit.worktree(project, plan.id);
        ok(tree);
        const worktrees = await git(project.root, ["worktree", "list", "--porcelain"]);
        equal(worktrees.match(/^worktree /gm)?.length, 2);
        const detail = await runtime.client.planRequest("detail", { context, planId: plan.id });
        equal(detail.sessions.length, 1);
        equal(
            (await progress(runtime, context, plan.id)).session?.segments.filter(({ kind }) => kind === "execution")
                .length,
            1,
        );
        await runtime.shutdown();
        const restarted = fixture.launch(true);
        const fresh = (await restarted.client.readProject({ projectId: context.projectId })).context;
        const interrupted = await plans.readById(plan.id);
        fixture.provider.enqueue({ text: "Existing worktree resumed.", hold: true });
        const resumed = await act(restarted, fresh, interrupted, "resume", { sessionId });
        ok(resumed.kind === "session" && resumed.sessionId === sessionId, JSON.stringify(resumed));
        await waitForSession(() => fixture.provider.requests.length === 2);
        equal(await git(project.root, ["worktree", "list", "--porcelain"]), worktrees);
        equal((await projectGit.worktree(project, plan.id))?.path, tree.path);
        equal((await plans.readById(plan.id)).state.executionId, active.state.executionId);
    });
});

test("WS-DESKTOP-9: lifecycle actions record one Core transition with or without a Session", timeout, async () => {
    await withWorkflow(async ({ fixture, runtime, context, project, plans }) => {
        const settled: {
            shown: Plan;
            action: WorkspaceWorkflowAction;
            extra: Partial<WorkflowActionInput>;
            result: Awaited<ReturnType<typeof act>>;
        }[] = [];
        for (const withSession of [false, true]) {
            const suffix = withSession ? "session" : "no-session";
            const draft = await plans.write({ name: `hold-${suffix}`, body: "# Hold and verify" });
            const approved = await plans.approve(draft.id, approvalHash(draft.body));
            const tree = await projectGit.prepareWorktree(project, draft.id, "main");
            const sessionId = withSession ? await savedSession(project.root, draft) : undefined;
            const run = async (
                shown: Plan,
                action: WorkspaceWorkflowAction,
                fields: Partial<WorkflowActionInput> = {},
            ) => {
                const extra = { ...fields, sessionId, requestId: crypto.randomUUID() };
                const result = await act(runtime, context, shown, action, extra);
                ok(result.kind === "progress", JSON.stringify(result));
                const saved = await plans.readById(shown.id);
                ok(planRevision(saved) !== planRevision(shown));
                deepEqual(await act(runtime, context, shown, action, extra), result);
                equal(planRevision(await plans.readById(shown.id)), planRevision(saved));
                settled.push({ shown, action, extra, result });
                return saved;
            };
            const held = await run(approved, "put_on_hold", { holdReason: "Waiting for a check" });
            equal(held.state.heldFromStatus, "approved");
            equal(held.state.holdReason, "Waiting for a check");
            await writeFile(join(tree.path, "held.txt"), "Work changed during hold.");
            const warning = await act(runtime, context, held, "resume_from_hold", { sessionId });
            ok(warning.kind === "requires_confirmation" && warning.warnings.length > 0, JSON.stringify(warning));
            equal(planRevision(await plans.readById(draft.id)), planRevision(held));
            const resumed = await run(held, "resume_from_hold", { acceptResumeWarnings: true });
            equal(resumed.state.status, "approved");
            await rejects(act(runtime, context, resumed, "user_verify", { userVerificationNote: "  ", sessionId }), {
                data: { code: "invalid_params" },
            });
            const verified = await run(resumed, "user_verify", { userVerificationNote: "Checked manually" });
            equal(verified.state.completion?.kind, "user");
            equal(verified.state.status, "user_verified");
            equal(
                (await runtime.client.planRequest("detail", { context, planId: draft.id })).plan.attrs.verifiedAt,
                undefined,
            );

            const closePlan = await plans.write({ name: `close-${suffix}`, body: "# Close without verification" });
            const closeSession = withSession ? await savedSession(project.root, closePlan) : undefined;
            await rejects(act(runtime, context, closePlan, "close_without_verification", { sessionId: closeSession }), {
                data: { code: "invalid_params" },
            });
            const request = {
                sessionId: closeSession,
                requestId: `close-${suffix}`,
                closedWithoutVerificationReason: "No longer needed",
            };
            const closed = await act(runtime, context, closePlan, "close_without_verification", request);
            ok(closed.kind === "progress", JSON.stringify(closed));
            equal((await plans.readById(closePlan.id)).state.closedWithoutVerificationReason, "No longer needed");
            equal((await plans.readById(closePlan.id)).state.status, "closed_without_verification");
            settled.push({ shown: closePlan, action: "close_without_verification", extra: request, result: closed });
            const stale = await act(runtime, context, held, "resume_from_hold", {
                acceptResumeWarnings: true,
                sessionId,
            });
            ok(stale.kind === "refused" && stale.code === "stale_revision", JSON.stringify(stale));
        }
        await runtime.shutdown();
        const restarted = fixture.launch(true);
        const fresh = (await restarted.client.readProject({ projectId: context.projectId })).context;
        const state = await savedFiles(project.path);
        for (const { shown, action, extra, result } of settled)
            deepEqual(await act(restarted, fresh, shown, action, extra), result);
        deepEqual(await savedFiles(project.path), state);
        deepEqual(fixture.provider.requests, []);
    });
});

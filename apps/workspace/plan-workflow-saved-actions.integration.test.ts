import { approvalHash, openPlanStore, planBodyHash, planRevision, type Plan } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { capturePlanReview } from "@runwield/session-runtime/plan-review";
import { Window } from "happy-dom";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { fauxAssistantMessage, fauxText, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { createOwnerWorkspaceApp } from "./server.ts";
import { mkdir, rm as fsRm, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import type { ReviewDecisionBody } from "../../test-support/browser-review/scripted-review-browser.ts";
import type { OwnerPlanProgress } from "./server/owner-plan-progress.ts";
import type { WorkspacePlanReviewStarted } from "./server/session-continuation.ts";
import { assertEquals, assertExists, assertStringIncludes } from "../../test-support/assertions.ts";
import { withRuntimeCommandFixture, type RuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";

import { defineCommittedGitFixture } from "../../test-support/git-test-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { buildWorkflowPresentation } from "@runwield/workflow-presentation";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { ownerProjectPlanProgressApi } from "./routes/owner-api.ts";
import { ownerPlanContinuationApi } from "./routes/owner-plan-continuation.ts";
import { ownerSessionPlanWorkflowApi } from "./routes/owner-session-api.ts";
import { findMarkdown, importPlanSources } from "../cli/cmd/plans/import.ts";
import { waitForOperationSettlement } from "./testing/operation-settlement.ts";

interface FixturePlanProgress extends OwnerPlanProgress {
    expectedRevision: string;
    draftSessionId?: string;
}

type WorkspaceReviewRequest =
    | { action: "review_plan"; requestId: string }
    | { requestId: string; response: ReviewDecisionBody & { documentRevision: string } };

const repository = defineCommittedGitFixture({ ".gitignore": ".wld/internal/\n" });

for (const choice of ["later", "feedback"] as const) {
    test(`Workspace Review Plan opens an approved Sequence for ${choice} without starting execution`, async () => {
        await withRuntimeCommandFixture(
            "workspace-explicit-sequence-review-",
            async ({ projectRoot, setModelResponseFactory }) => {
                const store = openOwnerCoordinationStore();
                const project = store.projects.register({ root: projectRoot });
                const origin = "http://127.0.0.1:8787";
                const app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
                const service = app.sessionContinuation;
                const request = store.createPairingRequest();
                store.approvePairingRequest(request.code);
                const device = store.claimPairingRequest(request.proof);
                const cookie = `rw_owner_device=${encodeURIComponent(device.credential)}; rw_owner_csrf=${encodeURIComponent(device.csrf)}`;
                const post = (path: string, payload: WorkspaceReviewRequest) =>
                    app.handler()(
                        new Request(new URL(path, origin), {
                            method: "POST",
                            headers: {
                                cookie,
                                "x-runwield-csrf": device.csrf,
                                "content-type": "application/json",
                                origin,
                            },
                            body: JSON.stringify(payload),
                        }),
                    );
                const name = "sequence";
                const first = "first";
                try {
                    const { plans } = openPlanStore(await projects.open(projectRoot));
                    const sequence = await plans.write({ name, body: "# Sequence", type: "sequence" });
                    const planId = sequence.id;
                    const child = await plans.write({
                        name: first,
                        body: "# First step",
                        parentId: planId,
                        settings: {
                            order: 1,
                            executionAgent: "engineer",
                            collaborationRecommendation: "autonomous",
                        },
                    });
                    await plans.approve(sequence.id, approvalHash(sequence.body));
                    await plans.approve(child.id, approvalHash(child.body));
                    workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
                    const turns: string[] = [];
                    setModelResponseFactory(({ messages }) => {
                        turns.push(getCurrentSystemPrompt(messages));
                        return fauxAssistantMessage(fauxText("I will address the Sequence feedback."));
                    });
                    const path = `/api/owner/projects/${project.projectId}/plans/${planId}/workflow`;
                    const payload = { action: "review_plan", requestId: "open-current-sequence" } as const;
                    const response = await post(path, payload);
                    const opened: WorkspacePlanReviewStarted = await response.json();
                    assertEquals(response.status, 202, JSON.stringify(opened));
                    assertExists(opened.reviewUrl);
                    const operation = service.getOperation(opened.operationId);
                    assertExists(operation.runwieldSessionId);
                    assertExists(operation.liveInteraction);
                    const { interactionId } = operation.liveInteraction;
                    const review = await service.getLivePlanReview({
                        projectId: project.projectId,
                        runwieldSessionId: operation.runwieldSessionId,
                        operationId: opened.operationId,
                        interactionId,
                        planId,
                    });
                    const source = review?.request.planReview;
                    assertExists(source?.documentRevision);
                    assertExists(source.sequenceDocuments);
                    assertEquals(
                        source.sequenceDocuments.map(({ planName }) => planName),
                        [name, first],
                    );
                    assertEquals(turns.length, 0);
                    assertEquals((await plans.get(child.id)).state.executionId, undefined);
                    const retry = await post(path, payload);
                    assertEquals(retry.status, 202);
                    assertEquals((await retry.json()).operationId, opened.operationId);
                    const answer = await post(
                        `/api/owner/projects/${project.projectId}/session-operations/${opened.operationId}/interactions/${interactionId}/answer`,
                        {
                            requestId: "answer-current-sequence",
                            response: {
                                documentRevision: source.documentRevision,
                                ...(choice === "later"
                                    ? { approved: true, approvalAction: "save" }
                                    : { approved: false, feedback: "Revise the first step." }),
                                documents: source.sequenceDocuments.map(({ planId, plan }) => ({ planId, plan })),
                            },
                        },
                    );
                    assertEquals(answer.status, 202, await answer.text());
                    const settled = await waitForOperationSettlement(service, opened.operationId);
                    assertEquals(settled.status, "completed", JSON.stringify(settled));
                    assertEquals(turns.length, choice === "later" ? 0 : 1);
                    if (choice === "feedback") assertStringIncludes(turns[0], "You are the Planner");
                    assertEquals((await plans.get(child.id)).state.executionId, undefined);
                    assertEquals((await plans.get(child.id)).state.status, "approved");
                } finally {
                    await app.close();
                    store.close();
                }
            },
        );
    });
}

for (const withSession of [false, true]) {
    test(`Workspace resumes a held Plan ${withSession ? "with" : "without"} a Session, then offers review`, async () => {
        await withRuntimeCommandFixture("workspace-held-", async () => {
            const root = await repository.checkout();
            const store = openOwnerCoordinationStore();
            const project = store.projects.register({ root });
            const runtime = createSessionRuntime({ sessionStore: store });
            const service = new WorkspaceSessionContinuationService({ store });
            try {
                const saved = await projects.open(root);
                const { plans } = openPlanStore(saved);
                const held = await plans.write({ name: "held", body: "# Held Plan\n" });
                const writer = await plans.lock(held.id, "held fixture");
                try {
                    await plans.approve(held.id, approvalHash(held.body), writer);
                    const worktree = await projectGit.prepareWorktree(saved, held.id, "main");
                    await plans.advance(writer, { type: "set_status", status: "ready_for_work" });
                    await plans.advance(writer, { type: "set_status", status: "on_hold" });
                    await writeFile(join(worktree.path, "changed.txt"), "Work while the Plan was on hold.");
                } finally {
                    await plans.unlock(writer);
                }
                let sessionId: string | undefined;
                if (withSession) {
                    const created = await runtime.createSession({ cwd: root });
                    await runtime.recordPlanAssociation(created.sessionId, {
                        planId: held.id,
                        planName: "held",
                        purpose: "planning",
                    });
                    sessionId = runtime.getSessionSnapshot(created.sessionId).managed.runwieldSessionId;
                    await runtime.closeAllSessionsWhenIdle();
                }
                const params = { projectId: project.projectId, planId: held.id, runwieldSessionId: sessionId };
                const state = { store, sessionContinuation: service };
                const progress: FixturePlanProgress = await (
                    await ownerProjectPlanProgressApi({
                        req: new Request("http://workspace.local/progress"),
                        params,
                        state,
                    })
                ).json();
                assertEquals(progress.canResume, true, JSON.stringify(progress));
                assertExists(progress.expectedRevision);
                const presentation = buildWorkflowPresentation({
                    status: progress.plan.status,
                    canResume: progress.canResume,
                });
                assertEquals(presentation.action.kind, "resume_from_hold");
                const action = async (
                    acceptResumeWarnings: boolean | string,
                    expectedRevision = progress.expectedRevision,
                    requestId = crypto.randomUUID(),
                ) => {
                    const req = new Request("http://workspace.local/workflow", {
                        method: "POST",
                        body: JSON.stringify({
                            action: "resume_from_hold",
                            planId: held.id,
                            requestId,
                            expectedRevision,
                            acceptResumeWarnings,
                        }),
                    });
                    return await (withSession ? ownerSessionPlanWorkflowApi : ownerPlanContinuationApi)({
                        req,
                        params,
                        state,
                    });
                };
                for (const acknowledgement of [false, "false"]) {
                    const warning = await action(acknowledgement);
                    assertEquals(warning.status, 409);
                    assertEquals((await warning.json()).requiresConfirmation, true);
                    assertEquals((await plans.get(held.id)).state.status, "on_hold");
                }
                const stale = await action(true, "stale-revision");
                assertEquals(stale.status, 409);
                assertEquals((await plans.get(held.id)).state.status, "on_hold");
                const requestId = crypto.randomUUID();
                const restored = await action(true, progress.expectedRevision, requestId);
                assertEquals(restored.status, 200, await restored.clone().text());
                const original = await restored.json();
                if (!withSession) {
                    const created = await runtime.createSession({ cwd: root });
                    await runtime.recordPlanAssociation(created.sessionId, {
                        planId: held.id,
                        planName: held.name,
                        purpose: "planning",
                    });
                    await runtime.closeSessionWhenIdle(created.sessionId);
                    const retry = await action(true, progress.expectedRevision, requestId);
                    assertEquals(retry.status, 200, await retry.clone().text());
                    assertEquals(await retry.json(), original);
                    const conflict = await action(false, progress.expectedRevision, requestId);
                    assertEquals(conflict.status, 409);
                    assertEquals((await conflict.json()).result.kind, "receipt_conflict");
                }
                assertEquals((await plans.get(held.id)).state.status, "ready_for_work");
                const refreshed: FixturePlanProgress = await (
                    await ownerProjectPlanProgressApi({
                        req: new Request("http://workspace.local/progress"),
                        params,
                        state,
                    })
                ).json();
                assertEquals(
                    buildWorkflowPresentation({ status: refreshed.plan.status, canResume: refreshed.canResume }).action
                        .kind,
                    "review_plan",
                );
            } finally {
                await service.runtime.closeAllSessions();
                service.close();
                await runtime.closeAllSessionsWhenIdle();
                store.close();
                await fsRm(root, { recursive: true });
            }
        });
    });
}

test("Workspace opens saved Plan review without a Session, deduplicates concurrent requests, and remembers retries", async () => {
    await withRuntimeCommandFixture("workspace-unassociated-", async ({ setModelResponseFactory }) => {
        const root = await repository.checkout();
        const store = openOwnerCoordinationStore();
        const project = store.projects.register({ root });
        const service = new WorkspaceSessionContinuationService({ store });
        const restarted = new WorkspaceSessionContinuationService({ store });
        try {
            const { plans } = openPlanStore(await projects.open(root));
            const saved = await plans.write({
                name: "saved",
                body: "# Saved Plan\n",
                settings: {
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                    targetBranch: "main",
                },
            });
            const writer = await plans.lock(saved.id, "saved fixture");
            try {
                await plans.approve(saved.id, approvalHash(saved.body), writer);
                await plans.advance(writer, { type: "set_status", status: "ready_for_work" });
            } finally {
                await plans.unlock(writer);
            }
            let turns = 0;
            setModelResponseFactory(() => {
                turns++;
                throw new Error("Review must not run an Agent");
            });
            const params = { projectId: project.projectId, planId: saved.id };
            const progress: FixturePlanProgress = await (
                await ownerProjectPlanProgressApi({
                    req: new Request("http://workspace.local/progress"),
                    params,
                    state: { store, sessionContinuation: service },
                })
            ).json();
            assertEquals(progress.sessionHref, "");
            assertEquals(progress.canResume, true);
            assertStringIncludes(progress.planWorkflowUrl, `/plans/${saved.id}/workflow`);
            const requestId = crypto.randomUUID();
            const open = async (sessionContinuation = service) => {
                const response = await ownerPlanContinuationApi({
                    req: new Request("http://workspace.local/workflow", {
                        method: "POST",
                        body: JSON.stringify({ requestId, action: "review_plan" }),
                    }),
                    params,
                    state: { store, sessionContinuation },
                });
                const body: WorkspacePlanReviewStarted = await response.json();
                assertEquals(response.status, 202, JSON.stringify(body));
                return body;
            };
            const [first, second] = await Promise.all([open(), open()]);
            assertEquals(first.operationId, second.operationId);
            assertEquals(first.reviewUrl, second.reviewUrl);
            assertEquals(turns, 0);
            const operation = service.getOperation(first.operationId);
            assertExists(operation.runwieldSessionId);
            await service.answerInteraction({
                projectId: project.projectId,
                operationId: first.operationId,
                interactionId: operation.liveInteraction.interactionId,
                requestId: crypto.randomUUID(),
                response: {
                    approved: true,
                    approvalAction: "save",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                },
            });
            const settled = await waitForOperationSettlement(service, first.operationId);
            assertEquals(settled.status, "completed", JSON.stringify(settled));
            assertEquals((await open(restarted)).operationId, first.operationId);
            assertEquals((await store.listProjectSessions(project.projectId, { catalog: false })).sessions.length, 1);
            assertEquals(turns, 0);
            assertEquals((await plans.get(saved.id)).state.status, "ready_for_work");
        } finally {
            await service.runtime.closeAllSessions();
            service.close();
            await restarted.runtime.closeAllSessions();
            restarted.close();
            store.close();
            await fsRm(root, { recursive: true });
        }
    });
});

interface DraftActionResponse {
    operationId: string;
    sessionUrl?: string;
    reviewUrl?: string;
    error?: string;
}

function withDraftWorkspace(run: (fixture: DraftWorkspace) => Promise<void>) {
    return withRuntimeCommandFixture(
        "workspace-draft-actions-",
        async ({ projectRoot, alternateRoot, setModelResponseFactory, setModelResponseFactories }) => {
            const store = openOwnerCoordinationStore();
            const { projectId } = store.projects.register({ root: projectRoot });
            const project = await projects.open(projectRoot);
            const { plans } = openPlanStore(project);
            const origin = "http://127.0.0.1:8787";
            const app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
            const service = app.sessionContinuation;
            const request = store.createPairingRequest();
            store.approvePairingRequest(request.code);
            const device = store.claimPairingRequest(request.proof);
            const cookie = `rw_owner_device=${encodeURIComponent(device.credential)}; rw_owner_csrf=${encodeURIComponent(device.csrf)}`;
            const get = (path: string) => app.handler()(new Request(new URL(path, origin), { headers: { cookie } }));
            const post = (path: string, payload: DraftResponseBody) =>
                app.handler()(
                    new Request(new URL(path, origin), {
                        method: "POST",
                        headers: { cookie, "x-runwield-csrf": device.csrf, "content-type": "application/json", origin },
                        body: JSON.stringify(payload),
                    }),
                );
            const prefix = `/api/owner/projects/${projectId}`;
            const progress = async (plan: Plan): Promise<FixturePlanProgress> =>
                (await get(`${prefix}/plans/${plan.id}/progress`)).json();
            const act = (
                plan: Plan,
                action: "resume_planning" | "review_draft",
                requestId = crypto.randomUUID().toString(),
                runwieldSessionId?: string,
            ) =>
                post(`${prefix}/plans/${plan.id}/workflow`, {
                    action,
                    requestId,
                    expectedRevision: planRevision(plan),
                    runwieldSessionId,
                });
            const importEpic = async () => {
                const folder = join(projectRoot, "import");
                const body =
                    "---\nplanId: old-epic-id\nclassification: PROJECT\nstatus: ready_for_work\n---\n# Imported Epic\n";
                await mkdir(join(folder, "imported"), { recursive: true });
                await writeFile(join(folder, "imported.md"), body);
                for (let index = 6; index >= 1; index--)
                    await writeFile(join(folder, "imported", `child-${index}.md`), `# Child ${index}`);
                await importPlanSources(project, await findMarkdown(folder, false, false), "folder");
                return await plans.get("imported");
            };
            const answer = (operationId: string, interactionId: string, response: DraftResponseBody["response"]) =>
                post(`${prefix}/session-operations/${operationId}/interactions/${interactionId}/answer`, {
                    requestId: crypto.randomUUID(),
                    response,
                });
            try {
                await run({
                    plans,
                    service,
                    store,
                    project,
                    projectId,
                    alternateRoot,
                    progress,
                    act,
                    answer,
                    get,
                    importEpic,
                    setModelResponseFactory,
                    setModelResponseFactories,
                });
            } finally {
                await service.close();
                store.close();
            }
        },
    );
}

interface DraftResponseBody {
    requestId: string;
    action?: "resume_planning" | "review_draft";
    expectedRevision?: string;
    runwieldSessionId?: string;
    response?: (ReviewDecisionBody & { documentRevision: string }) | { outcome: "selected"; value: string };
}

interface DraftWorkspace {
    plans: ReturnType<typeof openPlanStore>["plans"];
    service: WorkspaceSessionContinuationService;
    store: ReturnType<typeof openOwnerCoordinationStore>;
    project: Awaited<ReturnType<typeof projects.open>>;
    projectId: string;
    alternateRoot: string;
    progress: (plan: Plan) => Promise<FixturePlanProgress>;
    act: (
        plan: Plan,
        action: "resume_planning" | "review_draft",
        requestId?: string,
        sessionId?: string,
    ) => Promise<Response>;
    answer: (operationId: string, interactionId: string, response: DraftResponseBody["response"]) => Promise<Response>;
    get: (path: string) => Promise<Response>;
    importEpic: () => Promise<Plan>;
    setModelResponseFactory: RuntimeCommandFixture["setModelResponseFactory"];
    setModelResponseFactories: RuntimeCommandFixture["setModelResponseFactories"];
}

async function islandProps(response: Response, component: string) {
    const html = await response.text();
    assertEquals(response.status, 200, html);
    const window = new Window();
    try {
        const template = window.document.createElement("template");
        template.innerHTML = html;
        const serialized = template.content
            .querySelector(`astro-island[component-url*="/${component}."]`)
            ?.getAttribute("props");
        assertExists(serialized, `Expected the returned page to show ${component}`);
        return JSON.parse(serialized);
    } finally {
        await window.happyDOM.close();
    }
}

async function openedDraft(response: Response): Promise<DraftActionResponse> {
    const opened = await response.json();
    assertEquals(response.status, 202, JSON.stringify(opened));
    return opened;
}

test("WS-PLAN-2: Resume planning opens the saved draft with the correct Agent", async () => {
    await withDraftWorkspace(
        async ({ plans, service, store, projectId, act, progress, get, importEpic, setModelResponseFactories }) => {
            const epic = await importEpic();
            const sequence = await plans.write({ name: "sequence-draft", body: "# Sequence draft", type: "sequence" });
            const change = await plans.write({ name: "change-draft", body: "# Change draft" });
            const attempts = [epic, sequence, change, change];
            const requests: string[] = [];
            setModelResponseFactories(
                attempts.map(() => ({ messages }) => {
                    requests.push(JSON.stringify(messages));
                    return fauxAssistantMessage(fauxText("What would you like to change?"));
                }),
            );
            const readChildren = async () =>
                Promise.all(
                    (await plans.list()).filter(({ parentId }) => parentId === epic.id).map(({ id }) => plans.get(id)),
                );
            const children = await readChildren();
            assertEquals(children.length, 6);
            let priorChangeSession: string | undefined;
            for (const [index, plan] of attempts.entries()) {
                const current = await progress(plan);
                assertEquals(current.plan.status, "draft");
                assertEquals(current.draftActions, true);
                assertEquals(current.canRun, false);
                const requestId = `resume-draft-${index}`;
                const [opened, retried] = await Promise.all(
                    [
                        act(plan, "resume_planning", requestId, priorChangeSession),
                        act(plan, "resume_planning", requestId, priorChangeSession),
                    ].map(async (response) => openedDraft(await response)),
                );
                assertEquals(retried, opened);
                const operation = await waitForOperationSettlement(service, opened.operationId);
                assertEquals(operation.status, "completed", JSON.stringify(operation));
                const sessionId = operation.runwieldSessionId;
                assertExists(sessionId);
                assertStringIncludes(opened.sessionUrl!, sessionId);
                assertStringIncludes(opened.sessionUrl!, `?operation=${opened.operationId}`);
                const sessionPage = await islandProps(await get(opened.sessionUrl!), "SessionSurface");
                assertEquals(sessionPage.runwieldSessionId[1], sessionId);
                assertEquals(store.listSessionPlanAssociations(sessionId, projectId).at(-1)?.planId, plan.id);
                const sessions = await service.runtime.listPlanAssociatedSessions(
                    service.store.projects.requireActiveRoot(projectId),
                    plan.id,
                );
                assertEquals(sessions.length, 1);
                const timeline = await service.timeline(sessionId, { projectId });
                assertEquals(
                    timeline.ok && timeline.snapshot.activeAgent,
                    plan.type === "epic" ? "architect" : "planner",
                );
                assertStringIncludes(requests[index], JSON.stringify(plan.body).slice(1, -1));
                assertStringIncludes(requests[index], "ask what the user wants to change before editing");
                assertEquals(await plans.get(plan.id), plan);
                if (index === 2) {
                    const restarted = new WorkspaceSessionContinuationService({ store });
                    try {
                        assertEquals(
                            await restarted.startSavedDraftAction({
                                projectId,
                                planId: plan.id,
                                action: "resume_planning",
                                expectedRevision: planRevision(plan),
                                requestId,
                                deviceId: store.listDevices()[0]?.deviceId,
                            }),
                            opened,
                        );
                    } finally {
                        await restarted.close();
                    }
                }
                if (index === 2) priorChangeSession = sessionId;
            }
            assertEquals(requests.length, attempts.length);
            assertEquals(await readChildren(), children);
        },
    );
});

test("WS-PLAN-3: Review Plan opens the saved draft without a model turn or approval", async () => {
    await withDraftWorkspace(
        async ({ plans, service, project, projectId, act, answer, get, importEpic, setModelResponseFactory }) => {
            const epic = await importEpic();
            const sequence = await plans.write({ name: "sequence-draft", body: "# Sequence draft", type: "sequence" });
            const change = await plans.write({ name: "change-draft", body: "# Change draft" });
            const first = await plans.write({
                name: "z-first",
                body: "# First",
                parentId: sequence.id,
                settings: { order: 1 },
            });
            const second = await plans.write({
                name: "a-second",
                body: "# Second",
                parentId: sequence.id,
                settings: { order: 2 },
            });
            let turns = 0;
            setModelResponseFactory(() => {
                turns++;
                throw new Error("Opening a draft review must not run a model.");
            });
            for (const plan of [epic, sequence, change]) {
                const opened = await openedDraft(await act(plan, "review_draft"));
                assertExists(opened.reviewUrl);
                const props = await islandProps(await get(opened.reviewUrl), "PlanReviewSurface");
                const review = props.payload[1];
                const current = await capturePlanReview(plans, plan.id, project);
                assertEquals(review.reviewContext[1].live[1], true);
                assertEquals(review.projectId[1], projectId);
                assertEquals(review.planId[1], plan.id);
                assertEquals(review.plan[1], plan.body);
                assertEquals(review.documentRevision[1], current.version.documentRevision);
                assertEquals(review.agentLabel[1], plan.type === "epic" ? "Architect" : "Planner");
                assertEquals(
                    review.sequenceDocuments?.[1]?.map(([, document]) => [document.planId[1], document.plan[1]]),
                    plan.type === "sequence"
                        ? [
                              [plan.id, plan.body],
                              [first.id, first.body],
                              [second.id, second.body],
                          ]
                        : undefined,
                );
                assertEquals(await plans.get(plan.id), plan);
                if (plan.type === "change") {
                    const interactionId = review.interactionId[1];
                    const rejected = await answer(opened.operationId, interactionId, {
                        approved: true,
                        approvalAction: "save",
                        documentRevision: "stale",
                    });
                    assertEquals(rejected.status, 409, await rejected.text());
                    assertEquals(await plans.get(plan.id), plan);
                    const approved = await answer(opened.operationId, interactionId, {
                        approved: true,
                        approvalAction: "save",
                        documentRevision: review.documentRevision[1],
                    });
                    assertEquals(approved.status, 202, await approved.text());
                    await waitForOperationSettlement(service, opened.operationId);
                    const saved = await plans.get(plan.id);
                    assertEquals(saved.state.approvedHash, approvalHash(plan.body));
                    assertEquals(saved.state.status, "approved");
                    assertEquals(saved.state.executionId, undefined);
                }
            }
            assertEquals(turns, 0);
        },
    );
});

test("WS-PLAN-5: stale or conflicting draft actions cannot start work", async () => {
    await withDraftWorkspace(
        async ({
            plans,
            service,
            store,
            project,
            projectId,
            alternateRoot,
            act,
            answer,
            get,
            setModelResponseFactory,
        }) => {
            const stale = await plans.write({ name: "stale", body: "# Stale" });
            await plans.approve(stale.id, approvalHash(stale.body));
            const beforeEdit = await plans.write({ name: "draft", body: "# Draft" });
            const draft = await plans.write({
                id: beforeEdit.id,
                body: "# Updated draft",
                expectedHash: planBodyHash(beforeEdit.body),
            });
            const otherProject = store.projects.register({ root: alternateRoot });
            const otherSession = await service.runtime.createSession({ cwd: alternateRoot });
            const foreign = service.runtime.getSessionSnapshot(otherSession.sessionId)?.managed?.runwieldSessionId;
            assertExists(foreign);
            assertEquals(store.getSessionById(foreign)?.projectId, otherProject.projectId);
            await service.runtime.closeSessionWhenIdle(otherSession.sessionId);
            const busy = await service.runtime.createSession({ cwd: project.root });
            const unrelated = service.runtime.getSessionSnapshot(busy.sessionId)?.managed?.runwieldSessionId;
            assertExists(unrelated);
            await service.runtime.recordPlanAssociation(busy.sessionId, {
                planId: stale.id,
                planName: stale.name,
                purpose: "planning",
            });
            await service.runtime.closeSessionWhenIdle(busy.sessionId);
            let turns = 0;
            setModelResponseFactory(() => {
                turns++;
                throw new Error("A refused action must not run a model.");
            });
            assertEquals((await act(stale, "resume_planning")).status, 409);
            assertEquals((await act(beforeEdit, "resume_planning")).status, 409);
            assertEquals((await act(draft, "review_draft", "wrong-project", foreign)).status, 409);
            assertEquals((await act(draft, "review_draft", "wrong-session", unrelated)).status, 409);
            assertEquals((await store.listProjectSessions(projectId)).sessions.length, 1);
            const writer = await plans.lock(draft.id, "other planning Session");
            try {
                const opened = await openedDraft(await act(draft, "review_draft", "takeover"));
                assertStringIncludes(opened.sessionUrl!, "#interaction-");
                assertEquals(opened.reviewUrl, undefined);
                const sessionPage = await islandProps(await get(opened.sessionUrl!), "SessionSurface");
                assertEquals(sessionPage.initialOperationId[1], opened.operationId);

                const prompt = service.getOperation(opened.operationId).liveInteraction;
                assertExists(prompt);
                assertStringIncludes(prompt.request.prompt!, "other planning Session");
                assertEquals((await act(draft, "resume_planning", "takeover")).status, 409);
                const declined = await answer(opened.operationId, prompt.interactionId, {
                    outcome: "selected",
                    value: "cancel",
                });
                assertEquals(declined.status, 202, await declined.text());
                await waitForOperationSettlement(service, opened.operationId);
                assertEquals(await plans.checkWriter(writer), draft);
            } finally {
                await plans.unlock(writer);
            }
            const missing = await plans.write({ name: "missing-worktree", body: "# Missing worktree" });
            const missingWriter = await plans.lock(missing.id, "worktree fixture");
            let retainedDraft: Plan;
            try {
                const commit = "a".repeat(40);
                await plans.approve(missing.id, approvalHash(missing.body), missingWriter);
                await plans.advance(missingWriter, { type: "set_status", status: "ready_for_work" });
                await plans.start(missingWriter, undefined, {
                    mode: "worktree",
                    baseBranch: "main",
                    baseCommit: commit,
                    baselineTree: commit,
                });
                await plans.advance(missingWriter, { type: "implement", commit });
                retainedDraft = await plans.advance(missingWriter, { type: "return_to_planning" });
            } finally {
                await plans.unlock(missingWriter);
            }
            const unavailable = await act(retainedDraft, "resume_planning");
            assertEquals(unavailable.status, 409);
            assertStringIncludes(await unavailable.text(), "saved worktree");
            assertEquals((await service.runtime.listPlanAssociatedSessions(project.root, missing.id)).length, 0);
            assertEquals(await plans.get(missing.id), retainedDraft);
            assertEquals(turns, 0);
            assertEquals(await plans.get(draft.id), draft);
        },
    );
});

test("WS-PLAN-2: an archived association does not prevent opening a working Session", async () => {
    await withDraftWorkspace(async ({ plans, service, store, project, projectId, progress, act }) => {
        const plan = await plans.write({ name: "archived-session-draft", body: "# Draft" });
        const archived = await associatedDraftSession(service, project.root, plan);
        store.archiveSession(archived, projectId);
        const current = await progress(plan);
        assertEquals(current.draftActions, true);
        assertEquals(current.draftSessionId, undefined);
        assertEquals(current.sessionHref, "");
        const opened = await openedDraft(await act(plan, "review_draft", "open-review", current.draftSessionId));
        const working = service.getOperation(opened.operationId).runwieldSessionId;
        assertExists(working);
        assertEquals(working === archived, false);
        assertExists(opened.reviewUrl);
    });
});

test("WS-PLAN-2: R2-7: Resume planning reuses a safe Session despite newer execution history", async () => {
    await withDraftWorkspace(
        async ({ plans, service, store, project, projectId, progress, act, get, setModelResponseFactory }) => {
            const plan = await plans.write({ name: "planning-with-execution-history", body: "# Draft" });
            const planning = await associatedDraftSession(service, project.root, plan);
            const execution = await associatedDraftSession(service, project.root, plan, "execution");
            const current = await progress(plan);
            assertEquals(current.draftActions, true);
            assertStringIncludes(current.sessionHref, `/sessions/${execution}`);

            const selected: FixturePlanProgress = await (
                await get(`/api/owner/projects/${projectId}/plans/${plan.id}/progress?session=${planning}`)
            ).json();
            assertEquals(selected.draftSessionId, planning);

            setModelResponseFactory(() => fauxAssistantMessage(fauxText("What would you like to change?")));
            const opened = await openedDraft(await act(plan, "resume_planning", "resume", current.draftSessionId));
            const operation = await waitForOperationSettlement(service, opened.operationId);
            assertEquals(operation.status, "completed", JSON.stringify(operation));
            assertEquals(operation.runwieldSessionId, planning);
            assertEquals((await store.listProjectSessions(projectId)).sessions.length, 2);
        },
    );
});

async function associatedDraftSession(
    service: WorkspaceSessionContinuationService,
    root: string,
    plan: Plan,
    purpose: "review" | "execution" = "review",
) {
    const created = await service.runtime.createSession({ cwd: root });
    const sessionId = service.runtime.getSessionSnapshot(created.sessionId)?.managed?.runwieldSessionId;
    assertExists(sessionId);
    await service.runtime.recordPlanAssociation(created.sessionId, {
        planId: plan.id,
        planName: plan.name,
        purpose,
    });
    await service.runtime.closeSessionWhenIdle(created.sessionId);
    return sessionId;
}

test("WS-PLAN-5: a saved review takes priority over a draft action targeting another Session", async () => {
    await withDraftWorkspace(async ({ plans, service, store, project, projectId, progress, act }) => {
        const plan = await plans.write({ name: "live-review-draft", body: "# Draft" });
        const idle = await associatedDraftSession(service, project.root, plan);
        const reviewing = await associatedDraftSession(service, project.root, plan);
        const segment = store.getCurrentSessionSegment(reviewing);
        assertExists(segment);
        store.recordLastPlanReview(segment, { planId: plan.id, planName: plan.name, planningAgentName: "planner" });
        const reopened = await service.startPlanReview({
            projectId,
            runwieldSessionId: reviewing,
            requestId: "reopen",
        });
        assertExists(reopened.operationId);
        const live = await service.waitForPlanReview(reopened.operationId);
        assertEquals((await progress(plan)).reviewHref, live.reviewUrl);
        const refusal = await act(plan, "review_draft", "competing", idle);
        assertEquals(refusal.status, 409);
        assertStringIncludes(await refusal.text(), "work in progress");
        assertEquals(await plans.get(plan.id), plan);
    });
});

test("WS-PLAN-5: a degraded associated Session does not fall through to Session creation", async () => {
    await withDraftWorkspace(async ({ plans, service, store, project, projectId, progress, act }) => {
        const plan = await plans.write({ name: "degraded-session-draft", body: "# Draft" });
        const sessionId = await associatedDraftSession(service, project.root, plan, "execution");
        const session = store.getSessionById(sessionId);
        assertExists(session);
        await writeFile(session.transcriptPath, "not a transcript\n");
        const current = await progress(plan);
        assertEquals(current.draftActions, false);
        assertEquals(current.session?.projectionState, "degraded");
        for (const selected of [sessionId, undefined]) {
            const refused = await act(plan, "review_draft", crypto.randomUUID(), selected);
            assertEquals(refused.status, 409);
            assertStringIncludes(await refused.text(), "could not be read");
        }
        assertEquals((await store.listProjectSessions(projectId)).sessions.length, 1);
        assertEquals(await plans.get(plan.id), plan);
    });
});

test("WS-PLAN-4: Plan home supplies links to its saved children in the same Project", async () => {
    await withDraftWorkspace(async ({ plans, projectId, get }) => {
        const sequence = await plans.write({ name: "picker-parent", body: "# Parent", type: "sequence" });
        const first = await plans.write({
            name: "z-child",
            body: "# First child",
            parentId: sequence.id,
            settings: { order: 1 },
        });
        const second = await plans.write({
            name: "a-child",
            body: "# Second child",
            parentId: sequence.id,
            settings: { order: 2 },
        });
        const base = `/projects/${encodeURIComponent(projectId)}/plans`;
        const parent = await islandProps(await get(`${base}/${sequence.id}`), "PlanHomeSurface");
        const links = parent.payload[1].children[1].map(([, child]) => [child.id[1], child.href[1]]);
        assertEquals(links, [
            [first.id, `${base}/${first.id}`],
            [second.id, `${base}/${second.id}`],
        ]);
        const child = await islandProps(await get(links[1][1]), "PlanHomeSurface");
        assertEquals(child.payload[1].planId[1], second.id);
        assertEquals(child.payload[1].title[1], "Second child");
        assertEquals(await plans.get(sequence.id), sequence);
        assertEquals(await plans.get(second.id), second);
    });
});

test("held Plan without a Session resumes once for a repeated request", async () => {
    await withRuntimeCommandFixture("workspace-held-receipt-", async ({ projectRoot: root }) => {
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "held-receipt", body: "# Held receipt\n" });
        const writer = await plans.lock(plan.id, "hold fixture");
        const held = await plans.advance(writer, { type: "set_status", status: "on_hold" });
        await plans.unlock(writer);
        const body = JSON.stringify({ requestId: "same-resume", action: "resume_from_hold", expectedRevision: planRevision(held) });
        let transitions = 0;
        let revision = planRevision(held);
        let original;
        for (const requests of [2, 1]) {
            const store = openOwnerCoordinationStore();
            const { projectId } = store.projects.register({ root });
            const service = new WorkspaceSessionContinuationService({ store });
            try {
                for (let repeat = 0; repeat < requests; repeat++) {
                    const response = await ownerPlanContinuationApi({
                        req: new Request("http://workspace.local/workflow", { method: "POST", body }),
                        params: { projectId, planId: plan.id }, state: { store, sessionContinuation: service },
                    });
                    assertEquals(response.status, 200);
                    const result = await response.json();
                    original ??= result;
                    assertEquals(result, original);
                    const saved = await plans.getById(plan.id);
                    assertEquals(saved.state.status, "draft");
                    const current = planRevision(saved);
                    if (current !== revision) transitions++;
                    revision = current;
                }
            } finally {
                await service.close();
                store.close();
            }
        }
        assertEquals(transitions, 1);
    });
});

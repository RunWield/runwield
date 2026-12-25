import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { createOwnerWorkspaceApp } from "./server.ts";
import type { WorkspacePlanReviewStarted, WorkspaceSessionContinuationService } from "./server/session-continuation.ts";

interface WorkspaceReviewFixture {
    service: WorkspaceSessionContinuationService;
    projectId: string;
    post(path: string, request: ReviewRequest): Promise<Response>;
}

interface ReviewRequest {
    action?: string;
    requestId: string;
    runwieldSessionId?: string;
    response?: {
        outcome: "accepted";
        _meta: {
            approved: boolean;
            approvalAction?: "save";
            documentRevision?: string;
            documents?: { planId: string; plan?: string }[];
        };
    };
}

type Operation = ReturnType<WorkspaceSessionContinuationService["getOperation"]>;

async function waitForOperation(
    service: WorkspaceSessionContinuationService,
    operationId: string,
    done: (operation: Operation) => boolean,
) {
    for (let attempt = 0; attempt < 250; attempt++) {
        const operation = service.getOperation(operationId);
        if (done(operation)) return operation;
        if (operation.status === "failed") throw new Error(JSON.stringify(operation));
        await pause(20);
    }
    throw new Error("Workspace review operation did not settle.");
}

async function openReview({ service, projectId, post }: WorkspaceReviewFixture, planId: string) {
    const response = await post(`/api/owner/projects/${projectId}/plans/${planId}/workflow`, {
        action: "review_plan",
        requestId: "open-review",
    });
    const result: WorkspacePlanReviewStarted = await response.json();
    assert.equal(response.status, 202, JSON.stringify(result));
    const { operationId } = result;
    const operation = service.getOperation(operationId);
    assert(operation.runwieldSessionId);
    return { operationId, runwieldSessionId: operation.runwieldSessionId, planId, projectId };
}

async function withWorkspaceReview(
    check: (fixture: WorkspaceReviewFixture, project: Awaited<ReturnType<typeof projects.open>>) => Promise<void>,
) {
    await withRuntimeCommandFixture("workspace-plan-review-", async ({ projectRoot, setModelResponseFactory }) => {
        const project = await projects.open(projectRoot);
        const store = openOwnerCoordinationStore();
        const { projectId } = store.projects.register({ root: project.root });
        const origin = "http://127.0.0.1:8787";
        const app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
        const pairing = store.createPairingRequest();
        store.approvePairingRequest(pairing.code);
        const device = store.claimPairingRequest(pairing.proof);
        setModelResponseFactory(() => {
            throw new Error("Saving an approval or declining a change should not start an Agent turn.");
        });
        try {
            await check(
                {
                    service: app.sessionContinuation,
                    projectId,
                    post: (path, request) =>
                        app.handler()(
                            new Request(new URL(path, origin), {
                                method: "POST",
                                headers: {
                                    cookie: `rw_owner_device=${encodeURIComponent(device.credential)}; rw_owner_csrf=${encodeURIComponent(device.csrf)}`,
                                    "x-runwield-csrf": device.csrf,
                                    "content-type": "application/json",
                                    origin,
                                },
                                body: JSON.stringify(request),
                            }),
                        ),
                },
                project,
            );
        } finally {
            await app.close();
            store.close();
        }
    });
}

const answerPath = (projectId: string, operationId: string, interactionId: string) =>
    `/api/owner/projects/${projectId}/session-operations/${operationId}/interactions/${interactionId}/answer`;

test("Workspace refreshes a stale Plan review and approves the current hash through Session Runtime", async () => {
    await withWorkspaceReview(async (fixture, project) => {
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "scope", body: "# Original agreement\n" });
        await plans.approve(plan.id, approvalHash(plan.body));
        const revision = "# Proposed scope\n";
        const editor = await plans.lock(plan.id, "Workspace review");
        const saveReviewEdit = async (body: string) =>
            plans.saveReview({
                documents: [{ writer: editor, expectedRevision: planRevision(await plans.checkWriter(editor)), body }],
            });
        const revised = await saveReviewEdit(revision);
        const current = "# Revised scope\n";
        await saveReviewEdit(current);
        await plans.unlock(editor);
        const reference = await openReview(fixture, plan.id);
        const { service, projectId, post } = fixture;
        const first = service.getOperation(reference.operationId).liveInteraction;
        assert(first);
        const page = await service.getLivePlanReview({ ...reference, interactionId: first.interactionId });
        assert.equal(page?.request.planReview?.plan, current);
        assert.equal(page?.request.planReview?.previousPlan, revised.body);
        assert.equal(page?.request.planReview?.documentRevision, approvalHash(current));
        assert.equal(page?.request.planReview?.changed, true);
        assert.equal(Object.hasOwn(page?.request.planReview || {}, "planVersions"), false);

        const external = "# Outside edit\n";
        await writeFile(join(project.path, "plans", plan.name, "body.md"), external);
        const approve = (interactionId: string, requestId: string, documentRevision?: string) =>
            post(answerPath(projectId, reference.operationId, interactionId), {
                requestId,
                runwieldSessionId: reference.runwieldSessionId,
                response: { outcome: "accepted", _meta: { approved: true, approvalAction: "save", documentRevision } },
            });

        const missing = await approve(first.interactionId, "missing-revision");
        assert.equal(missing.status, 409);
        const stale = await approve(first.interactionId, "stale-decision", approvalHash(current));
        assert.equal(stale.status, 409);
        assert.equal((await stale.json()).status, "review_changed");
        assert.equal((await plans.get(plan.id)).state.approvedHash, approvalHash(plan.body));

        const fresh = (
            await waitForOperation(service, reference.operationId, ({ liveInteraction }) =>
                Boolean(liveInteraction && liveInteraction.interactionId !== first.interactionId),
            )
        ).liveInteraction;
        assert(fresh);
        const refreshed = await service.getLivePlanReview({ ...reference, interactionId: fresh.interactionId });
        assert.equal(refreshed?.request.planReview?.plan, external);
        assert.equal(refreshed?.request.planReview?.previousPlan, undefined);
        assert.equal(refreshed?.request.planReview?.changed, true);
        assert.equal(refreshed?.request.planReview?.documentRevision, approvalHash(external));

        const accepted = await approve(fresh.interactionId, "fresh-decision", approvalHash(external));
        assert.equal(accepted.status, 202, await accepted.clone().text());
        assert.deepEqual(await accepted.json(), { status: "accepted" });
        const retried = await approve(fresh.interactionId, "fresh-decision", approvalHash(external));
        assert.equal(retried.status, 202, await retried.clone().text());
        await waitForOperation(service, reference.operationId, ({ status }) => status === "completed");
        const approved = await plans.get(plan.id);
        assert.equal(approved.state.approvedHash, approvalHash(external));
        assert.equal(approved.state.deviations.length, 1);
        assert.equal((await plans.review(plan.id)).previousBody, undefined);
    });
});

test("Workspace decline keeps the edited Plan and its approved hash", async () => {
    await withWorkspaceReview(async (fixture, project) => {
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "scope", body: "# Agreed scope\n" });
        const hash = approvalHash(plan.body);
        await plans.approve(plan.id, hash);
        const external = "# Changed scope\n";
        await writeFile(join(project.path, "plans", plan.name, "body.md"), external);
        const reference = await openReview(fixture, plan.id);
        const { service, projectId, post } = fixture;
        const interaction = service.getOperation(reference.operationId).liveInteraction;
        assert(interaction);
        const review = await service.getLivePlanReview({ ...reference, interactionId: interaction.interactionId });
        assert.equal(review?.request.planReview?.changed, true);
        assert.equal(review?.request.planReview?.previousPlan, undefined);
        const response = await post(answerPath(projectId, reference.operationId, interaction.interactionId), {
            requestId: "decline-deviation",
            runwieldSessionId: reference.runwieldSessionId,
            response: { outcome: "accepted", _meta: { approved: false, documentRevision: approvalHash(external) } },
        });
        assert.equal(response.status, 202, await response.clone().text());
        await waitForOperation(service, reference.operationId, ({ status }) => status === "completed");
        const declined = await plans.get(plan.id);
        assert.equal(declined.body, external);
        assert.equal(declined.state.approvedHash, hash);
        assert.equal(declined.state.status, "on_hold");
        assert.deepEqual(declined.state.deviations, []);
    });
});

test("Workspace binds a Sequence approval to the displayed hash of every child", async () => {
    await withWorkspaceReview(async (fixture, project) => {
        const { plans } = openPlanStore(project);
        const sequence = await plans.write({ name: "release", body: "# Release sequence\n", type: "sequence" });
        const child = await plans.write({ name: "publish", body: "# Publish the release\n", parentId: sequence.id });
        await plans.approve(child.id, approvalHash(child.body));
        await plans.approve(sequence.id, approvalHash(sequence.body));

        const reference = await openReview(fixture, sequence.id);
        const { service, projectId, post } = fixture;
        const first = service.getOperation(reference.operationId).liveInteraction;
        assert(first?.request.planReview?.documentRevision);
        assert.deepEqual(
            first.request.planReview.sequenceDocuments?.map(({ planId }) => planId),
            [sequence.id, child.id],
        );

        const revised = "# Publish the release remotely\n";
        await writeFile(join(project.path, "plans", sequence.name, "children", child.name, "body.md"), revised);
        const approve = (interaction: typeof first, requestId: string) =>
            post(answerPath(projectId, reference.operationId, interaction.interactionId), {
                requestId,
                runwieldSessionId: reference.runwieldSessionId,
                response: {
                    outcome: "accepted",
                    _meta: {
                        approved: true,
                        approvalAction: "save",
                        documentRevision: interaction.request.planReview?.documentRevision,
                        documents: interaction.request.planReview?.sequenceDocuments?.map(({ planId, plan }) => ({
                            planId,
                            plan,
                        })),
                    },
                },
            });
        const stale = await approve(first, "stale-sequence");
        assert.equal(stale.status, 409, await stale.clone().text());
        assert.equal((await stale.json()).status, "review_changed");

        const fresh = (
            await waitForOperation(service, reference.operationId, ({ liveInteraction }) =>
                Boolean(liveInteraction && liveInteraction.interactionId !== first.interactionId),
            )
        ).liveInteraction;
        assert(fresh?.request.planReview);
        assert.notEqual(fresh.request.planReview.documentRevision, first.request.planReview.documentRevision);
        assert.equal(fresh.request.planReview.sequenceDocuments?.[1]?.plan, revised);
        assert.equal(fresh.request.planReview.sequenceDocuments?.[1]?.previousPlan, undefined);
        assert.equal(fresh.request.planReview.sequenceDocuments?.[1]?.changed, true);

        const response = await approve(fresh, "current-sequence");
        assert.equal(response.status, 202, await response.clone().text());
        await waitForOperation(service, reference.operationId, ({ status }) => status === "completed");
        const approved = await plans.get(child.id);
        assert.equal(approved.body, revised);
        assert.equal(approved.state.approvedHash, approvalHash(revised));
        assert.equal(approved.state.deviations.length, 1);
    });
});

test("Workspace live Plan review preserves submitted prototypes", async () => {
    await withWorkspaceReview(async (fixture, project) => {
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "proto-scope", body: "# Scope with prototype\n" });
        await plans.approve(plan.id, approvalHash(plan.body));
        const submitted = await plans.submitPrototype(plan.id, {
            prototypeId: "checkout-flow",
            title: "Checkout Flow",
            html: "<!doctype html><html><body><h1>Checkout</h1></body></html>",
            screens: [{ id: "cart", label: "Cart" }],
            states: [{ id: "empty", label: "Empty" }],
        });
        const reference = await openReview(fixture, plan.id);
        const { service } = fixture;
        const first = service.getOperation(reference.operationId).liveInteraction;
        assert(first);
        const page = await service.getLivePlanReview({ ...reference, interactionId: first.interactionId });
        assert.equal(page?.request.planReview?.prototypes?.length, 1);
        assert.equal(page?.request.planReview?.prototypes?.[0]?.prototypeId, "checkout-flow");
        assert.equal(
            page?.request.planReview?.prototypes?.[0]?.latestRevision.revisionId,
            submitted.revision.revisionId,
        );
    });
});

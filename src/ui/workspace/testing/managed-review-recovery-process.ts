import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createSocketServer } from "node:net";
import type { RuntimeInteractionLifecycleEvent } from "@runwield/session-runtime/events";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "@runwield/session-runtime/interactions";
import { getHomeDir } from "../../../constants.ts";
import {
    openPlanLifecycleForCheckout,
    preparePlanReviewVersion,
    prepareSequenceReviewPresentation,
    prepareSequenceReviewVersion,
} from "../../../plan-store/index.ts";
import { getPlanReviewOperationReference, serializePlanReviewVersion } from "../../../plan-store/lifecycle-review.ts";
import { openOwnerCoordinationStore } from "../../../shared/owner-coordination/index.ts";
import type { RemoteInteractiveConfig } from "../../../shared/remote/entry.ts";
import { activateRemoteProjectOwner, connectRemotePlanOwner } from "../../../shared/remote/managed-project-owner.ts";
import { loadPlan } from "../../../shared/testing/plan-query-fixture.ts";
import { createOwnerWorkspaceApp } from "../server.ts";

interface ReviewRecoveryInput extends Pick<RemoteInteractiveConfig, "cwd" | "resources" | "connection"> {
    planName: string;
    scenario: "individual" | "committed sequence" | "uncommitted sequence" | "legacy bookkeeping" | "legacy meaningful";
    reconnectPort: number;
    dbPath: string;
    sessionBaseDir: string;
    projectId: string;
    runwieldSessionId: string;
}

interface SessionAnswer {
    action: string;
    interactionId: string;
    response: RuntimeInteractionResponse;
}

async function exerciseManagedReviewRecovery(input: ReviewRecoveryInput) {
    const { cwd, scenario, planName, dbPath, sessionBaseDir, projectId, runwieldSessionId } = input;
    const operationId = randomUUID();
    const interactionId = randomUUID();
    const reference = { projectId, runwieldSessionId, operationId, interactionId };
    const legacy = scenario === "legacy bookkeeping" || scenario === "legacy meaningful";
    const sequence = scenario === "committed sequence" || scenario === "uncommitted sequence";
    const origin = "http://127.0.0.1:8787";
    const store = openOwnerCoordinationStore({ dbPath, sessionBaseDir });
    // Native Workspace stores open before activating the managed execution process.
    const coldStore = openOwnerCoordinationStore({ dbPath, sessionBaseDir });
    const app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
    const staleApp = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
    const coldApp = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store: coldStore });
    const pairing = store.createPairingRequest();
    store.approvePairingRequest(pairing.code);
    const device = store.claimPairingRequest(pairing.proof);
    const activation = store.acquireSessionActivation({
        projectId,
        runwieldSessionId,
        operationId,
        ownerInstanceId: "managed-review-fixture",
        ownerProcessKind: "tui",
        expectedGeneration: 0,
        phase: "turning",
    });
    const disconnect = await activateRemoteProjectOwner(input);
    try {
        const draft = await loadPlan(cwd, planName);
        const lifecycle = openPlanLifecycleForCheckout(cwd);
        assert(draft && lifecycle);
        const documents = sequence ? await prepareSequenceReviewPresentation(cwd, planName) : undefined;
        const displayedVersion = documents
            ? await prepareSequenceReviewVersion(cwd, planName, documents, runwieldSessionId)
            : (await preparePlanReviewVersion(cwd, planName, draft.path, reference)).displayedVersion;
        const version = serializePlanReviewVersion(displayedVersion);
        const planReview = getPlanReviewOperationReference(displayedVersion);
        assert(version && planReview);
        if (legacy) {
            assert(version.source.kind === "individual" && version.source.review.packageInput);
            delete version.source.review.reviewDocumentRevision;
            delete version.source.review.packageInput.reviewDocumentsRevision;
            delete version.source.review.packageInput.reviewWorkflowRevision;
        }
        const { planId } = planReview;
        const key = createHash("sha256")
            .update(`${getHomeDir()}:${runwieldSessionId}:${operationId}`)
            .digest("hex")
            .slice(0, 40);
        const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\runwield-${key}` : `/tmp/runwield-${key}.sock`;
        const deliveries: SessionAnswer[] = [];
        const events: RuntimeInteractionLifecycleEvent[] = [];
        let pending: RuntimeInteractionRequest | null = {
            id: interactionId,
            type: "plan_review",
            prompt: "Review the managed Plan.",
            _meta: {
                planId,
                planName,
                planningAgentName: "planner",
                ...(documents && { sequenceDocuments: documents }),
            },
        };
        let sessionFailure: Error | undefined;
        // The external Session exposes its live socket and can stop between receiving and committing a Sequence answer.
        const http = createHttpServer(async (request, response) => {
            try {
                if (request.url === "/attention") {
                    response.setHeader("content-type", "text/event-stream");
                    response.flushHeaders();
                    return;
                }
                response.setHeader("content-type", "application/json");
                if (request.method === "GET") {
                    response.end(
                        JSON.stringify({
                            operationId,
                            events,
                            queuedMessages: [],
                            ...(pending?.id === interactionId && { reviewVersion: version }),
                            interaction: pending,
                        }),
                    );
                    return;
                }
                let body = "";
                request.setEncoding("utf8");
                for await (const chunk of request) body += chunk;
                const answer: SessionAnswer = JSON.parse(body);
                deliveries.push(answer);
                assert.equal(answer.action, "answer");
                assert.equal(answer.interactionId, interactionId);
                if (scenario === "committed sequence") {
                    const decision = answer.response._meta?.sequenceDecision;
                    assert(decision && typeof decision === "object");
                    const result = await lifecycle.applyEvent(planId, {
                        ...decision,
                        event: "review_approved",
                        displayedVersion,
                    });
                    assert.equal(
                        result.approved,
                        true,
                        result.feedback ?? "The Session could not commit the Sequence approval.",
                    );
                }
                events.push({
                    type: "interaction_resolved",
                    sessionId: runwieldSessionId,
                    timestamp: new Date().toISOString(),
                    interactionId,
                    outcome: "accepted",
                });
                pending = null;
                response.end(JSON.stringify({ ok: true }));
            } catch (error) {
                sessionFailure = error instanceof Error ? error : new Error(String(error));
                response.statusCode = 409;
                response.end(JSON.stringify({ error: sessionFailure.message }));
            }
        });
        const socket = createSocketServer((connection) => http.emit("connection", connection));
        await new Promise<void>((resolve, reject) => {
            socket.once("error", reject);
            socket.listen(socketPath, resolve);
        });
        let releaseActivation = true;
        try {
            const original = await app.sessionContinuation.liveSession(projectId, runwieldSessionId);
            const live = await app.sessionContinuation.getLivePlanReview({ ...reference, planId });
            const documentRevision = legacy
                ? original.operation?.liveInteraction?.request.planReview?.documentRevision
                : live?.request.planReview?.documentRevision;
            assert(documentRevision);
            assert(await staleApp.sessionContinuation.getLivePlanReview({ ...reference, planId }));
            const decision = {
                approved: true,
                approvalAction: "later",
                ...(documents
                    ? { documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })) }
                    : { plan: "# Accepted review\n" }),
            };
            const browserAnswer = { outcome: "accepted", _meta: { ...decision, documentRevision } };
            const requestId = randomUUID();
            const post = (workspace: typeof app, id: string, response = browserAnswer) =>
                workspace.handler()(
                    new Request(
                        `${origin}/api/owner/projects/${projectId}/session-operations/${operationId}/interactions/${interactionId}/answer`,
                        {
                            method: "POST",
                            headers: {
                                cookie: `rw_owner_device=${encodeURIComponent(device.credential)}; rw_owner_csrf=${encodeURIComponent(device.csrf)}`,
                                "x-runwield-csrf": device.csrf,
                                "content-type": "application/json",
                                origin,
                            },
                            body: JSON.stringify({ runwieldSessionId, requestId: id, response }),
                        },
                    ),
                );
            const receipt = (id = requestId, response = browserAnswer) =>
                store.findOperationReceiptByRequest({
                    deviceId: device.deviceId,
                    requestId: id,
                    requestHash: createHash("sha256")
                        .update(
                            JSON.stringify({
                                kind: "interaction_answer",
                                operationId,
                                interactionId,
                                response,
                            }),
                        )
                        .digest("hex"),
                    runwieldSessionId,
                });
            assert.equal(receipt(), null);
            if (legacy) {
                const effect = await fetch(`http://127.0.0.1:${input.connection.port}/fixture-review-update`);
                assert.equal(effect.status, 200, await effect.text());
                const current = await loadPlan(cwd, planName);
                assert(current && current.revision !== draft.revision);
                const refreshed = await staleApp.sessionContinuation.getLivePlanReview({ ...reference, planId });
                const refreshedRevision = refreshed?.request.planReview?.documentRevision;
                assert(refreshedRevision && refreshedRevision !== documentRevision);
                const initial = await post(app, requestId);
                if (scenario === "legacy meaningful") {
                    const stale = await initial.text();
                    assert.equal(initial.status, 409, stale);
                    assert.match(stale, /Plan documents changed/i);
                    assert.equal(receipt(), null);
                    assert.equal((await loadPlan(cwd, planName))?.body, "# Edited while the old tab was open\n");
                    const currentAnswer = {
                        ...browserAnswer,
                        _meta: { ...browserAnswer._meta, documentRevision: refreshedRevision },
                    };
                    const refreshedResult = await post(staleApp, randomUUID(), currentAnswer);
                    assert.equal(refreshedResult.status, 202, await refreshedResult.text());
                } else {
                    assert.equal(initial.status, 202, await initial.text());
                    assert.deepEqual(receipt()?.resultBody?.planReview, { ...planReview, documentRevision });
                }
                assert.equal((await loadPlan(cwd, planName))?.attrs.status, "approved");
                return;
            }
            const initial = await post(app, requestId);
            if (sessionFailure) throw sessionFailure;
            // Drop the first reply after the handler runs. For individual review the owner reply was also lost.
            const initialBody = await initial.text();
            assert.equal(initial.status, sequence ? 202 : 409, initialBody);
            if (sequence) assert.deepEqual(JSON.parse(initialBody), { status: "accepted" });
            else assert.match(initialBody, /refused \(503\)/i);
            assert.equal(receipt()?.status, sequence ? "completed" : "failed");
            assert.deepEqual(receipt()?.resultBody?.planReview, {
                ...planReview,
                documentRevision,
                ...(sequence && { reviewKind: "sequence" }),
            });
            assert.equal(deliveries.length, sequence ? 1 : 0);
            if (sequence) assert.equal(deliveries[0].response._meta?.documentRevision, documentRevision);
            const readPlans = () =>
                Promise.all([planName, ...(sequence ? [`${planName}/child`] : [])].map((name) => loadPlan(cwd, name)));
            const settledPlans = await readPlans();
            if (scenario === "individual") assert.equal(settledPlans[0]?.body, "# Accepted review\n");
            for (const plan of settledPlans) {
                assert(plan);
                assert.equal(plan.attrs.status === "draft", scenario === "uncommitted sequence");
            }

            if (scenario === "uncommitted sequence") {
                // The runtime received this answer and is still handling it.
                const replay = await post(app, requestId);
                assert.equal(replay.status, 202, await replay.clone().text());
                assert.deepEqual(await replay.json(), { status: "accepted" });
                assert.equal(deliveries.length, 1);

                // A different prompt on the same live operation supersedes the first answer's delivery evidence.
                const nextInteractionId = randomUUID();
                pending = { id: nextInteractionId, type: "text", prompt: "Provide more details." };
                const superseded = await post(app, requestId);
                assert.equal(superseded.status, 409);
                assert.match(await superseded.text(), /reopen the review/i);
                const changedId = randomUUID();
                const changed = {
                    ...browserAnswer,
                    _meta: { ...browserAnswer._meta, feedback: "A change to the superseded answer." },
                };
                const changedReply = await post(app, changedId, changed);
                assert.equal(changedReply.status, 409);
                assert.match(await changedReply.text(), /reopen the review/i);
                assert.equal(receipt(changedId, changed), null);
                const active = app.sessionContinuation.getOperation(operationId);
                assert.equal(active.operationId, operationId);
                assert.equal(active.status, "running");
                assert.equal(active.liveInteraction?.interactionId, nextInteractionId);
                assert.equal(deliveries.length, 1);
                assert.deepEqual(await readPlans(), settledPlans);
            }

            // End the live Session while the warm Workspace still has its last observed operation.
            store.releaseUnchangedActivation(activation);
            releaseActivation = false;
            http.closeAllConnections();
            await new Promise<void>((resolve) => socket.close(() => resolve()));
            assert(staleApp.sessionContinuation.getOperation(operationId).liveInteraction);
            const endedSession = store.inspectSessionActivation(runwieldSessionId);
            disconnect();
            const reconnect = await connectRemotePlanOwner({
                ...input,
                connection: { ...input.connection, port: input.reconnectPort },
            });
            try {
                const changedAnswer = {
                    ...browserAnswer,
                    _meta: { ...browserAnswer._meta, feedback: "Changed answer." },
                };
                const changedRevision = {
                    ...browserAnswer,
                    _meta: { ...browserAnswer._meta, documentRevision: "f".repeat(64) },
                };
                const rejected = async (response: Response, pattern: RegExp) => {
                    assert.equal(response.status, 409);
                    assert.match(await response.text(), pattern);
                };
                if (!sequence) {
                    assert(app.sessionContinuation.getOperation(operationId).liveInteraction);
                    const beforeUnavailableLookup = receipt();
                    await rejected(await post(app, requestId), /refused \(503\)/i);
                    assert.deepEqual(receipt(), beforeUnavailableLookup);
                    assert.equal(app.sessionContinuation.getOperation(operationId).liveInteraction, undefined);
                }
                await rejected(await post(app, requestId, changedAnswer), /reused with different input/i);
                const changedAnswerId = randomUUID();
                const changedRevisionId = randomUUID();
                await rejected(await post(staleApp, changedAnswerId, changedAnswer), /reopen the review/i);
                await rejected(await post(coldApp, changedRevisionId, changedRevision), /reopen the review/i);
                assert.equal(receipt(changedAnswerId, changedAnswer), null);
                assert.equal(receipt(changedRevisionId, changedRevision), null);
                assert.equal(staleApp.sessionContinuation.getOperation(operationId).liveInteraction, undefined);
                assert.equal(coldApp.sessionContinuation.getOperation(operationId).liveInteraction, undefined);
                for (const workspace of [coldApp, staleApp]) {
                    const retry = await post(workspace, requestId);
                    if (scenario === "uncommitted sequence") {
                        await rejected(retry, /reopen the review/i);
                    } else {
                        assert.equal(retry.status, 202, await retry.clone().text());
                        assert.deepEqual(await retry.json(), { status: "accepted" });
                    }
                }
                assert.equal(deliveries.length, sequence ? 1 : 0);
                assert.deepEqual(await readPlans(), settledPlans);
                assert.deepEqual(store.inspectSessionActivation(runwieldSessionId), endedSession);
            } finally {
                reconnect();
            }
        } finally {
            if (releaseActivation) store.releaseUnchangedActivation(activation);
            http.closeAllConnections();
            if (socket.listening) await new Promise<void>((resolve) => socket.close(() => resolve()));
        }
    } finally {
        disconnect();
        await Promise.all([app.close(), staleApp.close(), coldApp.close()]);
        store.close();
        coldStore.close();
    }
}

await exerciseManagedReviewRecovery(JSON.parse(process.argv[2]));

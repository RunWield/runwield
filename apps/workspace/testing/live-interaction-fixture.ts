import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import {
    withRuntimeCommandFixture,
    type RuntimeCommandFixture,
} from "../../cli/cmd/testing/runtime-command-fixture.ts";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import type { RuntimeInteractionRequest } from "@runwield/session-runtime/interactions";
import type { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";

type RuntimeInteractionResult = Awaited<ReturnType<SessionRuntime["requestInteraction"]>>;
import { WorkspaceSessionContinuationService } from "../server/session-continuation.ts";
import { createOwnerWorkspaceApp } from "../server.ts";

interface LiveInteractionReference {
    projectId: string;
    runwieldSessionId: string;
    operationId: string;
    interactionId: string;
}

interface LiveInteractionFixture {
    service: WorkspaceSessionContinuationService;
    store: ReturnType<typeof openOwnerCoordinationStore>;
    reference: LiveInteractionReference;
    root: string;
    app: ReturnType<typeof createOwnerWorkspaceApp>;
    origin: string;
    cookie: string;
    csrf: string;
    response: Promise<RuntimeInteractionResult>;
    settle(): Promise<void>;
}

interface PreparedInteractionSession {
    runwieldSessionId: string;
}

/** Keep the provider turn pending while a real Workspace-owned Session requests review. */
export async function withLiveWorkspaceInteraction(
    request: RuntimeInteractionRequest,
    check: (fixture: LiveInteractionFixture) => Promise<void>,
    root?: string,
) {
    await withRuntimeCommandFixture("workspace-live-interaction-", async (fixture) => {
        await withExistingRuntimeInteraction(fixture, request, check, root);
    });
}

/** Use inside an existing runtime fixture, which already owns the process-global lock. */
export async function withExistingRuntimeInteraction(
    { projectRoot, setModelResponseFactory }: RuntimeCommandFixture,
    request: RuntimeInteractionRequest,
    check: (fixture: LiveInteractionFixture) => Promise<void>,
    root?: string,
    prepareSession?: (service: WorkspaceSessionContinuationService) => Promise<PreparedInteractionSession>,
) {
    const store = openOwnerCoordinationStore();
    const project = store.projects.register({ root: root || projectRoot });
    const origin = "http://127.0.0.1:8787";
    const app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
    const service = app.sessionContinuation;
    const pairing = store.createPairingRequest();
    store.approvePairingRequest(pairing.code);
    const device = store.claimPairingRequest(pairing.proof);
    const release = Promise.withResolvers<void>();
    let providerEntered = false;
    setModelResponseFactory(async (_context, options) => {
        options?.signal?.addEventListener("abort", () => release.resolve(), { once: true });
        providerEntered = true;
        await release.promise;
        if (options?.signal?.aborted) throw new DOMException("Canceled provider turn", "AbortError");
        return fauxAssistantMessage(fauxText("Review fixture finished."));
    });
    let pending: Promise<RuntimeInteractionResult> | undefined;
    try {
        const prepared = await prepareSession?.(service);
        const requestId = crypto.randomUUID();
        const started = prepared
            ? await service.startContinuation({
                  projectId: project.projectId,
                  requestId,
                  text: "Review the current changes.",
                  ...prepared,
              })
            : await service.createSession({
                  projectId: project.projectId,
                  requestId,
                  text: "Review the current changes.",
                  agentName: "operator",
              });
        for (let attempt = 0; attempt < 500 && !providerEntered; attempt++) {
            const operation = service.getOperation(started.operationId);
            if (operation.status !== "running")
                throw new Error(`Provider was not entered: ${JSON.stringify(operation)}`);
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        if (!providerEntered)
            throw new Error(`Provider entry timed out: ${JSON.stringify(service.getOperation(started.operationId))}`);
        const runtimeSession = service.runtime.listSessions()[0];
        const operation = service.getOperation(started.operationId);
        if (!runtimeSession || !operation.runwieldSessionId) throw new Error("Workspace Session was not created");
        type LiveInteraction = NonNullable<typeof operation.liveInteraction>;
        const published = Promise.withResolvers<LiveInteraction>();
        const unsubscribe = service.subscribeOperation(started.operationId, (snapshot) => {
            if (snapshot.liveInteraction?.request.type === request.type) published.resolve(snapshot.liveInteraction);
            else if (snapshot.status !== "running" && snapshot.status !== "accepted")
                published.reject(
                    new Error(
                        `Workspace operation ended before publishing ${request.type}: ${snapshot.error || snapshot.status}`,
                    ),
                );
        });
        const timeout = setTimeout(() => {
            published.reject(
                new Error(
                    `Workspace did not publish ${request.type}: ${JSON.stringify(service.getOperation(started.operationId))}`,
                ),
            );
        }, 60_000);
        let live: LiveInteraction;
        try {
            pending = service.runtime.requestInteraction(runtimeSession.id, request);
            live = await Promise.race([
                published.promise,
                pending.then(() => {
                    throw new Error(`Workspace ${request.type} interaction ended before it was published`);
                }),
            ]);
        } finally {
            clearTimeout(timeout);
            unsubscribe();
        }
        const reference = {
            projectId: project.projectId,
            runwieldSessionId: operation.runwieldSessionId,
            operationId: started.operationId,
            interactionId: live.interactionId,
        };
        await check({
            service,
            store,
            root: root || projectRoot,
            reference,
            app,
            origin,
            cookie: `rw_owner_device=${encodeURIComponent(device.credential)}; rw_owner_csrf=${encodeURIComponent(device.csrf)}`,
            csrf: device.csrf,
            response: pending,
            async settle() {
                await service.answerInteraction({
                    ...reference,
                    requestId: "fixture-answer",
                    response: { outcome: "canceled" },
                });
                await pending;
            },
        });
    } finally {
        release.resolve();
        await app.close();
        await pending?.catch(() => {});
        store.close();
    }
}

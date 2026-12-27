import { serveHttp } from "@runwield/resources/http-server";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { readFile, stat, writeFile } from "node:fs/promises";
import {
    gatedShellResponse,
    turnMarker,
    waitForTurnMarker,
} from "../../test-support/integration/session-runtime/testing/overlapping-turn-fixture.ts";
import { fauxAssistantMessage, fauxText, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { createOwnerWorkspaceApp } from "./server.ts";
import type { WorkspaceLiveSelection } from "./server/session-continuation.ts";
import { test } from "node:test";
import { assertEquals, assertExists, assertStringIncludes } from "../../test-support/assertions.ts";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { withExistingRuntimeInteraction } from "./testing/live-interaction-fixture.ts";

test("owner Session HTTP enforces Project scope, stages settings for the selected execution, answers Core and stops live work", async () => {
    await withRuntimeCommandFixture("owner-session-http-", async (fixture) => {
        await withExistingRuntimeInteraction(
            fixture,
            { type: "text", prompt: "Choose the next direction" },
            async ({ app, origin, cookie, csrf, store, service, reference, response }) => {
                const route = `/api/owner/projects/${reference.projectId}/sessions/${reference.runwieldSessionId}`;
                const headers = { cookie, origin, "x-runwield-csrf": csrf, "content-type": "application/json" };
                const timeline = await app.handler()(new Request(origin + route + "/timeline", { headers }));
                assertEquals(timeline.status, 200);
                const timelineText = await timeline.text();
                assertEquals(JSON.parse(timelineText).selection, undefined);
                assertEquals(timelineText.includes('"segments"'), false);
                assertEquals(timelineText.includes('"byteLength"'), false);
                assertEquals(timelineText.includes('"terminalEntryId"'), false);
                const other = store.projects.register({ root: fixture.alternateRoot });
                const answer = (projectId: string) =>
                    app.handler()(
                        new Request(
                            `${origin}/api/owner/projects/${projectId}/session-operations/${reference.operationId}/interactions/${reference.interactionId}/answer`,
                            {
                                method: "POST",
                                headers,
                                body: JSON.stringify({
                                    requestId: `answer-${projectId}`,
                                    response: { outcome: "text", value: "Continue the review" },
                                }),
                            },
                        ),
                    );
                assertEquals((await answer(other.projectId)).status, 409);
                assertEquals(
                    service.getOperation(reference.operationId).liveInteraction?.interactionId,
                    reference.interactionId,
                );
                const selected = service.getOperation(reference.operationId).selection;
                if (!selected) throw new Error("Expected the running agent to expose its target.");
                const observer = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
                try {
                    const connection = await observer.handler()(
                        new Request(origin + route + "/live/attach", {
                            method: "POST",
                            headers,
                            body: JSON.stringify(selected),
                        }),
                    );
                    assertEquals(connection.status, 200, await connection.clone().text());
                    const { liveInteraction } = await connection.json();
                    assertEquals(liveInteraction.interactionId, reference.interactionId);
                    const remoteAnswer = await observer.handler()(
                        new Request(
                            `${origin}/api/owner/projects/${reference.projectId}/session-operations/${selected.operationId}/interactions/${reference.interactionId}/answer`,
                            {
                                method: "POST",
                                headers,
                                body: JSON.stringify({
                                    selection: selected,
                                    requestId: "remote-answer",
                                    response: { outcome: "text", value: "Continue the review" },
                                }),
                            },
                        ),
                    );
                    assertEquals(remoteAnswer.status, 202, await remoteAnswer.clone().text());
                    assertEquals(await response, { outcome: "text", value: "Continue the review" });
                } finally {
                    await observer.close();
                }
                const configuration = await app.handler()(
                    new Request(origin + route + "/configure", {
                        method: "POST",
                        headers,
                        body: JSON.stringify({
                            operationId: reference.operationId,
                            selection: selected,
                            agentName: "guide",
                        }),
                    }),
                );
                assertEquals(configuration.status, 202, await configuration.clone().text());
                assertEquals((await configuration.json()).status, "staged");
                const canceled = await app.handler()(
                    new Request(`${origin}/api/owner/session-operations/${reference.operationId}/cancel`, {
                        method: "POST",
                        headers,
                        body: JSON.stringify({ selection: selected }),
                    }),
                );
                assertEquals(canceled.status, 202);
                assertEquals((await canceled.json()).aborted, true);
            },
        );
    });
});

type RequestValue = string | WorkspaceLiveSelection | { outcome: "text"; value: string };

interface OwnerOperationView {
    operationId: string;
    runwieldSessionId?: string;
    status: string;
    overlap?: boolean;
    selection?: WorkspaceLiveSelection;
    events: { type: string; text?: string }[];
    liveInteraction?: { interactionId: string } | null;
}

test("one owner service starts and connects to two independent executions of the same saved Session", async () => {
    await withRuntimeCommandFixture("workspace-overlapping-http-", async (fixture) => {
        const store = openOwnerCoordinationStore();
        const project = store.projects.register({ root: fixture.projectRoot });
        let handler: ReturnType<ReturnType<typeof createOwnerWorkspaceApp>["handler"]> = () =>
            new Response(null, { status: 503 });
        const server = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => handler(req));
        if (server.addr.transport !== "tcp") throw new Error("Expected a loopback HTTP server.");
        const origin = `http://127.0.0.1:${server.addr.port}`;
        const app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
        handler = app.handler();
        const observer = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: origin, store });
        const pairing = store.createPairingRequest();
        store.approvePairingRequest(pairing.code);
        const device = store.claimPairingRequest(pairing.proof);
        const headers = {
            cookie: `rw_owner_device=${device.credential}; rw_owner_csrf=${device.csrf}`,
            origin,
            "x-runwield-csrf": device.csrf,
            "content-type": "application/json",
        };
        const projectUrl = `/api/owner/projects/${project.projectId}`;
        const operationsUrl = "/api/owner/session-operations";
        const request = (path: string, body?: Record<string, RequestValue>) =>
            fetch(origin + path, {
                headers,
                ...(body && { method: "POST", body: JSON.stringify(body) }),
                signal: AbortSignal.timeout(5000),
            });
        const observe = (path: string, body?: Record<string, RequestValue>) =>
            observer.handler()(
                new Request(origin + path, {
                    headers,
                    ...(body && { method: "POST", body: JSON.stringify(body) }),
                    signal: AbortSignal.timeout(5000),
                }),
            );
        async function snapshot(id: string): Promise<OwnerOperationView> {
            const response = await request(`${operationsUrl}/${id}`);
            assertEquals(response.status, 200);
            return response.json();
        }
        async function finished(id: string) {
            for (let i = 0; i < 200; i++) {
                const current = await snapshot(id);
                if (current.status !== "running") return current;
                await Bun.sleep(10);
            }
            throw new Error(`Operation ${id} did not finish.`);
        }
        const root = fixture.projectRoot;
        const contexts = new Map<string, string>();
        const savedInput = "Saved starting question.";
        const savedReply = "Saved starting answer.";
        const firstInput = "First independent input.";
        const secondInput = "Second independent input.";
        const secondReply = "Second execution replied.";
        try {
            fixture.setModelResponse(savedReply);
            const created = await request(`${projectUrl}/sessions`, {
                requestId: "saved-start",
                text: savedInput,
                agentName: "operator",
            });
            assertEquals(created.status, 202, await created.clone().text());
            const initial = await finished((await created.json()).operationId);
            assertEquals(initial.status, "completed", JSON.stringify(initial));
            assertExists(initial.runwieldSessionId);
            const sessionUrl = `${projectUrl}/sessions/${initial.runwieldSessionId}`;
            // Both clients read the same saved view before either starts a turn.
            for (const read of [request, observe]) {
                const response = await read(`${sessionUrl}/timeline`);
                assertEquals(response.status, 200);
                const history = await response.json();
                assertStringIncludes(JSON.stringify(history.events), savedReply);
                assertEquals(history.selection, undefined);
            }
            const shell: FauxResponseFactory = ({ messages }) => {
                const text = JSON.stringify(messages.findLast((message) => message.role === "user"));
                const label = text.includes(firstInput) ? "first" : text.includes(secondInput) ? "second" : undefined;
                if (!label) throw new Error(`Unexpected model input: ${text}`);
                contexts.set(label, JSON.stringify(messages));
                return gatedShellResponse(root, label);
            };
            fixture.setModelResponseFactories([
                shell,
                shell,
                ({ messages }) => {
                    contexts.set("followup", JSON.stringify(messages));
                    return fauxAssistantMessage(fauxText(secondReply));
                },
            ]);
            const start = async (requestId: string, text: string): Promise<OwnerOperationView> => {
                const response = await request(`${sessionUrl}/continue`, { requestId, text, agentName: "operator" });
                assertEquals(response.status, 202, await response.clone().text());
                return response.json();
            };
            const first = await start("first", firstInput);
            await waitForTurnMarker(turnMarker(root, "first", "started"));
            // The first request is already on disk. Later live updates must not enter the new execution.
            const duringFirst = await request(`${sessionUrl}/timeline`);
            assertStringIncludes(await duringFirst.text(), firstInput);
            const second = await start("second", secondInput);
            await waitForTurnMarker(turnMarker(root, "second", "started"));
            for (const label of ["first", "second"]) {
                assertEquals((await readFile(turnMarker(root, label, "started"), "utf8")).trim(), root);
                assertEquals(await stat(turnMarker(root, label, "finished")).catch(() => null), null);
                const context = contexts.get(label) ?? "";
                assertStringIncludes(context, savedReply);
                assertStringIncludes(context, label === "first" ? firstInput : secondInput);
            }
            assertEquals((contexts.get("first") ?? "").includes(secondInput), false);
            assertEquals(first.overlap, false);
            assertEquals(second.overlap, true);
            assertEquals((await start("second", "Second independent input.")).operationId, second.operationId);
            const firstView = await snapshot(first.operationId);
            const secondView = await snapshot(second.operationId);
            assertEquals(firstView.status, "running");
            assertEquals(secondView.status, "running");
            if (!firstView.selection || !secondView.selection) throw new Error("Expected two live targets.");
            assertEquals(firstView.selection.runtimeSessionId === secondView.selection.runtimeSessionId, false);
            assertEquals(firstView.selection.operationId === secondView.selection.operationId, false);
            assertEquals(
                firstView.events.some((event) => event.text === "Second independent input."),
                false,
            );
            assertEquals(
                secondView.events.some((event) => event.text === "First independent input."),
                false,
            );
            assertEquals((await (await request(`${sessionUrl}/live`)).json()).targets.length, 2);
            const mixedTarget = { ...firstView.selection, runtimeSessionId: secondView.selection.runtimeSessionId };
            assertEquals((await request(`${sessionUrl}/live/attach`, mixedTarget)).status, 404);
            const attach = await request(`${sessionUrl}/live/attach`, secondView.selection);
            assertEquals(attach.status, 200, await attach.clone().text());
            assertEquals((await attach.json()).operationId, second.operationId);
            const remoteAttach = await observe(`${sessionUrl}/live/attach`, firstView.selection);
            assertEquals(remoteAttach.status, 200, await remoteAttach.clone().text());
            const remoteView: OwnerOperationView = await remoteAttach.json();
            assertEquals(remoteView.selection, firstView.selection);
            assertEquals(
                remoteView.events.some((event) => event.text === "First independent input."),
                true,
            );
            const firstAnswer = app.sessionContinuation.runtime.requestInteraction(
                firstView.selection.runtimeSessionId,
                {
                    type: "text",
                    prompt: "Ask only the first execution",
                },
            );
            void firstAnswer.catch(() => {});
            let question = (await snapshot(first.operationId)).liveInteraction;
            for (let attempt = 0; attempt < 100 && !question; attempt++) {
                await Bun.sleep(10);
                question = (await snapshot(first.operationId)).liveInteraction;
            }
            assertExists(question);
            assertEquals((await snapshot(second.operationId)).liveInteraction, null);
            const answerUrl = `${projectUrl}/session-operations/${firstView.selection.operationId}/interactions/${question.interactionId}/answer`;
            const response = { outcome: "text", value: "Answer for the first execution" } as const;
            assertEquals(
                (
                    await observe(answerUrl, {
                        selection: secondView.selection,
                        requestId: "wrong-selection",
                        response,
                    })
                ).status,
                409,
            );
            assertEquals((await snapshot(first.operationId)).liveInteraction?.interactionId, question.interactionId);
            const answered = await observe(answerUrl, {
                selection: firstView.selection,
                requestId: "first-answer",
                response,
            });
            assertEquals(answered.status, 202, await answered.clone().text());
            assertEquals(await firstAnswer, response);
            const stream = await observe(`${operationsUrl}/${firstView.selection.operationId}/stream`);
            assertEquals(stream.status, 200);
            const reader = stream.body!.getReader();
            const firstFrame = new TextDecoder().decode((await reader.read()).value);
            assertStringIncludes(firstFrame, "First independent input.");
            const steer = await observe(`${projectUrl}/session-operations/${firstView.selection.operationId}/steer`, {
                selection: firstView.selection,
                requestId: "steer-first",
                text: "Steer the first agent only.",
            });
            assertEquals(steer.status, 202, await steer.clone().text());
            assertEquals((await steer.json()).queued, true);
            await reader.cancel();
            assertEquals((await request(`${sessionUrl}/archive`, {})).status, 200);
            assertEquals(store.getSessionById(initial.runwieldSessionId)?.archivedAt != null, true);
            assertEquals((await snapshot(first.operationId)).status, "running");
            assertEquals((await snapshot(second.operationId)).status, "running");
            assertEquals(
                (await request(`${operationsUrl}/${first.operationId}/cancel`, { selection: secondView.selection }))
                    .status,
                409,
            );
            const stopped = await observe(`${operationsUrl}/${firstView.selection.operationId}/cancel`, {
                selection: firstView.selection,
            });
            assertEquals(stopped.status, 202, await stopped.clone().text());
            assertEquals((await stopped.json()).aborted, true);
            await finished(first.operationId);
            assertEquals(await stat(turnMarker(root, "first", "finished")).catch(() => null), null);
            assertEquals((await snapshot(second.operationId)).status, "running");
            await writeFile(turnMarker(root, "second", "release"), "release");
            assertEquals((await finished(second.operationId)).status, "completed");
            assertEquals(await readFile(turnMarker(root, "second", "finished"), "utf8"), "finished");
            const followup = contexts.get("followup") ?? "";
            assertStringIncludes(followup, secondInput);
            assertEquals(followup.includes(response.value), false);
            assertEquals(followup.includes("Steer the first agent only."), false);
            const timeline = await request(`${sessionUrl}/timeline`);
            assertEquals(timeline.status, 200);
            assertStringIncludes(await timeline.text(), "Second execution replied.");
        } finally {
            await Promise.all(
                ["first", "second"].map((label) => writeFile(turnMarker(root, label, "release"), "release")),
            );
            await server.shutdown();
            await observer.close();
            await app.close();
            store.close();
        }
    });
});

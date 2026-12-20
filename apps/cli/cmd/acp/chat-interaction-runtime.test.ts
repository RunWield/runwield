import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";

import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { createInteractiveSessionRuntime, InteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { SessionHost } from "@runwield/session-runtime/host";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "@runwield/session-runtime/interactions";

for (const type of ["select", "text", "approval", "plan_review"] as const) {
    test(`ACP broker answers only active chat interaction types: ${type}`, async () => {
        await withRuntimeCommandFixture("acp-chat-broker-", async ({ projectRoot }) => {
            const sessionHost = new SessionHost();
            const runtime = new InteractiveSessionRuntime({
                sessionHost,
                sessionStore: openFileSessionStore(),
                ownsSessionStore: true,
                ownerProcessKind: "workspace",
                ownerInstanceId: crypto.randomUUID(),
            });
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                const planId =
                    type === "plan_review"
                        ? (
                              await openPlanStore(await projects.open(projectRoot)).plans.write({
                                  name: "review-chat-boundary",
                                  body: "# Review",
                              })
                          ).id
                        : crypto.randomUUID();
                const opened = Promise.withResolvers<void>();
                const controller = new AbortController();
                runtime.setInteractionAdapter(sessionId, {
                    requestInteraction: (_request, signal) =>
                        new Promise<RuntimeInteractionResponse>((resolve) => {
                            signal?.addEventListener("abort", () => resolve({ outcome: "canceled" }), { once: true });
                            opened.resolve();
                        }),
                });
                const request: RuntimeInteractionRequest = {
                    id: "chat-question",
                    type,
                    prompt: "Continue?",
                    options: [{ value: "yes", label: "Yes" }],
                    _meta:
                        type === "plan_review"
                            ? { planId, planName: "review-chat-boundary", planningAgentName: "planner" }
                            : undefined,
                };
                const pending = runtime.requestInteraction(sessionId, request, controller.signal);
                try {
                    await opened.promise;
                    assertEquals(
                        runtime.answerInteraction(sessionId, "missing", { outcome: "selected", value: "yes" }),
                        false,
                    );
                    const session = sessionHost.requireSession(sessionId);
                    session.notificationSurface = "tui";
                    const source = type === "text" ? undefined : "acp";
                    const reply: RuntimeInteractionResponse =
                        type === "text"
                            ? { outcome: "text", value: "yes" }
                            : type === "approval"
                              ? { outcome: "accepted", value: true }
                              : { outcome: "selected", value: "yes" };
                    assertEquals(
                        runtime.answerInteraction(sessionId, "chat-question", reply, source),
                        type !== "plan_review",
                    );
                    assertEquals(session.notificationSurface, type === "plan_review" ? "tui" : (source ?? "tui"));
                    if (type === "plan_review") controller.abort();
                    assertEquals((await pending).outcome, type === "plan_review" ? "canceled" : reply.outcome);
                    assertEquals(runtime.answerInteraction(sessionId, "chat-question", reply, "acp"), false);
                } finally {
                    controller.abort();
                    await pending;
                }
            } finally {
                await runtime.closeAllSessions();
            }
        });
    });
}

test(
    "a replacement presenter receives the same question and the old presenter cannot answer it",
    { timeout: 10_000 },
    async () => {
        await withRuntimeCommandFixture("acp-replace-presenter-", async ({ projectRoot }) => {
            const runtime = createInteractiveSessionRuntime({ ownerProcessKind: "acp" });
            try {
                const { sessionId } = await runtime.createSession({
                    cwd: projectRoot,
                });
                const firstQuestion = Promise.withResolvers<RuntimeInteractionRequest>();
                const firstAnswer = Promise.withResolvers<RuntimeInteractionResponse>();
                const dismissed = Promise.withResolvers<void>();
                const release = runtime.attachInteractionPresenter(sessionId, {
                    detachable: true,
                    requestInteraction(request, signal) {
                        signal?.addEventListener("abort", () => dismissed.resolve(), {
                            once: true,
                        });
                        firstQuestion.resolve(request);
                        return firstAnswer.promise;
                    },
                });
                const pending = runtime.requestInteraction(sessionId, {
                    type: "text",
                    prompt: "Which name?",
                });
                const first = await firstQuestion.promise;
                release();
                await dismissed.promise;
                firstAnswer.resolve({ outcome: "text", value: "Stale answer" });
                await setImmediate();
                const unmount = runtime.attachInteractionPresenter(sessionId, {
                    requestInteraction(request) {
                        assertEquals(request.id, first.id);
                        return { outcome: "text", value: "Replacement answer" };
                    },
                });
                try {
                    assertEquals(await pending, {
                        outcome: "text",
                        value: "Replacement answer",
                    });
                } finally {
                    unmount();
                }
            } finally {
                await runtime.closeAllSessions();
            }
        });
    },
);

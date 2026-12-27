import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { planTriage } from "@runwield/workflow/state";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";

import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { collectArtifactConversationReply } from "@runwield/browser-review/react/artifact-conversation";

for (const source of ["new", "saved"] as const)
    for (const fails of [false, true])
        test(`Workspace ${source} ${fails ? "failed Agent" : "text-only"} Plan conversation has a new live review and accepts approval once`, async () => {
            await withRuntimeCommandFixture(
                "workspace-plan-conversation-",
                async ({ homeDir, projectRoot, setModelResponseFactories }) => {
                    const { plans } = openPlanStore(await projects.open(projectRoot));
                    const draft = await plans.write({
                        name: "target",
                        body: "# Target\n\n## Context\n\nKeep the reviewed scope.\n",
                        settings: { executionAgent: "engineer", collaborationRecommendation: "autonomous" },
                    });
                    const plan = await plans.approve(draft.id, approvalHash(draft.body));
                    setModelResponseFactories([
                        ...(source === "new"
                            ? [() => fauxAssistantMessage(fauxToolCall("write_plan", { id: plan.id, mode: "review" }))]
                            : []),
                        () => {
                            if (fails) throw new Error("The planning provider is unavailable.");
                            return fauxAssistantMessage(
                                fauxText("The scope is unchanged; this is an explanation only."),
                            );
                        },
                    ]);
                    const store = openOwnerCoordinationStore({ dbPath: `${homeDir}/owner.sqlite3` });
                    const service = new WorkspaceSessionContinuationService({ store });
                    try {
                        const project = store.projects.register({ root: projectRoot, displayName: "Conversation" });
                        const created =
                            source === "saved"
                                ? await service.startSavedPlanReview({
                                      projectId: project.projectId,
                                      requestId: "saved-review",
                                      planName: "target",
                                      triageMeta: planTriage(plan),
                                  })
                                : await service.createSession({
                                      projectId: project.projectId,
                                      requestId: "create",
                                      text: "Review the saved Plan.",
                                      agentName: "planner",
                                  });
                        for (let i = 0; i < 500 && !service.getOperation(created.operationId)?.liveInteraction; i++)
                            await new Promise((resolve) => setTimeout(resolve, 10));
                        const first = service.getOperation(created.operationId);
                        assert(first.liveInteraction);
                        const before = await plans.get(plan.id);
                        assert(before);
                        const eventStartIndex = first.events.length;
                        const request = {
                            projectId: project.projectId,
                            operationId: created.operationId,
                            interactionId: first.liveInteraction.interactionId,
                            runwieldSessionId: first.runwieldSessionId!,
                            requestId: "question",
                            response: { approved: false, conversationTurn: true, feedback: "Why this scope?" },
                        };
                        await service.answerInteraction(request);
                        for (let i = 0; i < 500; i++) {
                            const interaction = service.getOperation(created.operationId)?.liveInteraction;
                            if (interaction && interaction.interactionId !== first.liveInteraction.interactionId) break;
                            await new Promise((resolve) => setTimeout(resolve, 10));
                        }
                        const second = service.getOperation(created.operationId);
                        assert(second.liveInteraction, JSON.stringify(second));
                        assert(second.liveInteraction.interactionId !== first.liveInteraction.interactionId);
                        assertEquals(second.liveInteraction.request.type, "plan_review");
                        const reply = collectArtifactConversationReply(second.events, eventStartIndex);
                        assertStringIncludes(
                            reply.text,
                            fails
                                ? "Agent error: The model service could not complete this request."
                                : "The scope is unchanged",
                        );
                        assertEquals((await plans.get(plan.id)).body, before.body);
                        assertEquals((await plans.get(plan.id)).state.status, "approved");
                        await service.answerInteraction(request); // A repeated send must not close the new round.
                        assertEquals(
                            service.getOperation(created.operationId).liveInteraction?.interactionId,
                            second.liveInteraction.interactionId,
                        );
                        await service.answerInteraction({
                            ...request,
                            requestId: "approve",
                            interactionId: second.liveInteraction.interactionId,
                            response: { approved: true, approvalAction: "later" },
                        });
                        for (let i = 0; i < 500 && service.getOperation(created.operationId).status === "running"; i++)
                            await new Promise((resolve) => setTimeout(resolve, 10));
                        assertEquals(service.getOperation(created.operationId).status, "completed");
                        assertEquals((await plans.get(plan.id)).state.status, "approved");
                    } finally {
                        await service.close();
                        store.close();
                    }
                },
            );
        });

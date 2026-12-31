import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { openPlanStore, planBodyHash } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { HostedSession } from "@runwield/session-runtime/host";
import { buildAgentSession } from "@runwield/session-runtime/host/native-session";
import { RuntimeInteractionTypes } from "@runwield/session-runtime/interactions";

test("CORE-PLAN-12: Guide reads a saved draft despite historical ready metadata", async () => {
    await withRuntimeCommandFixture("guide-plan-status-", async (fixture) => {
        const project = await projects.open(fixture.projectRoot);
        const { plans } = openPlanStore(project);
        const retiredId = crypto.randomUUID();
        const body = `---\r\nplanId: ${retiredId}\r\nstatus: ready_for_work\r\n---\r\n\r\n# Release\r\nKeep this space.  \r\n`;
        const saved = await plans.import({ name: "release", type: "epic", body });
        assert.notEqual(saved.id, retiredId);
        const callId = "guide-reads-saved-plan";
        fixture.setModelMessages([
            fauxAssistantMessage(fauxToolCall("read_plan", { id: saved.id }, { id: callId })),
            fauxAssistantMessage("Done."),
        ]);

        const planReviewRequests: string[] = [];
        const hostedSession = new HostedSession({
            id: crypto.randomUUID(),
            cwd: fixture.projectRoot,
            interactionAdapter: {
                requestInteraction(request) {
                    if (request.type === RuntimeInteractionTypes.PLAN_REVIEW) planReviewRequests.push(request.prompt);
                    return { outcome: "canceled" };
                },
            },
        });
        let session: Awaited<ReturnType<typeof buildAgentSession>>["session"] | undefined;
        try {
            const built = await buildAgentSession({ agentName: "guide", hostedSession });
            session = built.session;
            const tools = session.getActiveToolNames();
            assert(tools.includes("read_plan"));
            for (const name of ["write_plan", "record_plan_deviation", "plan_written", "task_completed"]) {
                assert(!tools.includes(name), `Guide must not expose ${name}`);
            }
            await session.prompt(`What is the current status of Plan ${saved.id}?`);
            assert.deepEqual(planReviewRequests, [], "Guide must not request Plan review");
            const result = session.messages.find(
                (message) => message.role === "toolResult" && message.toolCallId === callId,
            );
            assert(result?.role === "toolResult");
            assert.equal(result.isError, false);
            assert.deepEqual(result.details, {
                id: saved.id,
                name: saved.name,
                status: "draft",
                hash: planBodyHash(body),
                parentId: null,
                type: "epic",
                parent: null,
                children: [],
                dependencies: [],
                body,
                planTitle: "Release",
            });
            const [content] = result.content;
            assert(content?.type === "text");
            const bodyLabel = "Saved Markdown body (verbatim):\n";
            const bodyStart = content.text.indexOf(bodyLabel);
            assert(bodyStart > 0, "model-visible result labels the body separately");
            const metadata = content.text.slice(0, bodyStart);
            assert.match(metadata, /Current Plan Store metadata/);
            assert(metadata.includes(`Saved ID: ${saved.id}`));
            assert.match(metadata, /Status: draft/);
            assert(metadata.includes(`Hash: ${planBodyHash(body)}`));
            assert(!metadata.includes(retiredId));
            assert(!metadata.includes("ready_for_work"));
            assert.equal(content.text.slice(bodyStart + bodyLabel.length), body);
            assert.deepEqual(await plans.getById(saved.id), saved);
            await plans.unlock(await plans.lock(saved.id, "Check that Guide left no writer"));
        } finally {
            session?.dispose();
            await hostedSession.dispose();
        }
    });
});

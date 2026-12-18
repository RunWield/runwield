import { test } from "node:test";
import assert from "node:assert/strict";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { HostedSession } from "@runwield/session-runtime/host";
import { createPlanWrittenTool } from "@runwield/session-runtime/host/plan-submission";
import type { ToolParameters } from "@runwield/tools";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

test("plan_written reads an exact revision and reviews the replacement without rebinding the Plan", async () => {
    await withRuntimeCommandFixture("plan-written-revision-", async ({ projectRoot }) => {
        const session = new HostedSession({ id: "planner", cwd: projectRoot });
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const plan = await plans.write({
            name: "deliver",
            body: "# Original",
            initialSettings: { executionAgent: "frontend-engineer" },
        });
        const seen: string[] = [];
        session.setInteractionAdapter({
            requestInteraction(request) {
                seen.push(request._meta?.planContent ?? "");
                return { outcome: "accepted", _meta: { approved: true, approvalAction: "save" } };
            },
        });
        const tool = createPlanWrittenTool({ hostedSession: session, agentName: "planner" });
        const run = (input: ToolParameters<"plan_written">) =>
            tool.execute("call", input, undefined, undefined, {} as ExtensionToolContext);
        try {
            const read = await run({ planName: plan.id, readForRevision: true });
            assert.equal(read.details?.planId, plan.id);
            assert(read.details?.revision);
            assert.deepEqual(seen, []);
            await plans.write({ id: plan.id, body: "# Outside edit" });
            await run({
                planName: plan.id,
                expectedRevision: read.details.revision,
                contextMarkdown: "# Old proposal",
            });
            assert.deepEqual(seen, []);
            assert.equal((await plans.get(plan.id)).body, "# Outside edit");
            const fresh = await run({ planName: plan.id, readForRevision: true });
            const next = await run({
                planName: plan.id,
                expectedRevision: fresh.details!.revision,
                contextMarkdown: "# Revised",
            });
            assert.deepEqual(seen, ["# Revised"]);
            assert.equal(next.details?.planId, plan.id);
            const updated = await plans.get(plan.id);
            assert.equal(updated.body, "# Revised");
            assert.equal(updated.initialSettings.executionAgent, "frontend-engineer");
            assert(updated.state.approvedHash);
        } finally {
            await session.dispose();
        }
    });
});

test("plan_written hands back a planning conversation without changing approval", async () => {
    await withRuntimeCommandFixture("plan-written-conversation-", async ({ projectRoot }) => {
        const session = new HostedSession({ id: "planner", cwd: projectRoot });
        session.setInteractionAdapter({
            requestInteraction() {
                return { outcome: "accepted", _meta: { conversationTurn: true, feedback: "Can we reduce the scope?" } };
            },
        });
        const tool = createPlanWrittenTool({ hostedSession: session, agentName: "planner" });
        try {
            const result = await tool.execute(
                "call",
                { planName: "deliver", contextMarkdown: "# Proposed" },
                undefined,
                undefined,
                {} as ExtensionToolContext,
            );
            assert.equal(result.details?.conversationTurn, true);
            const { plans } = openPlanStore(await projects.open(projectRoot));
            const plan = await plans.get("deliver");
            assert.equal(plan.state.status, "draft");
            assert.equal(plan.state.approvedHash, null);
        } finally {
            await session.dispose();
        }
    });
});

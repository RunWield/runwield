import { test } from "node:test";
import assert from "node:assert/strict";
import { planBodyHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { HostedSession } from "@runwield/session-runtime/host";
import { createWritePlanTool } from "@runwield/session-runtime/host/native-tools/write-plan";
import { createReadPlanTool } from "@runwield/session-runtime/host/native-tools/read-plan";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

test("read_plan supplies the hash for reviewing a replacement on the same Plan", async () => {
    await withRuntimeCommandFixture("plan-review-revision-", async ({ projectRoot }) => {
        const session = new HostedSession({ id: "planner", cwd: projectRoot });
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const plan = await plans.write({
            name: "deliver",
            body: "# Original",
            settings: { executionAgent: "frontend-engineer" },
        });
        const seen: string[] = [];
        session.setInteractionAdapter({
            requestInteraction(request) {
                seen.push(request._meta?.planContent ?? "");
                return { outcome: "accepted", _meta: { approved: true, approvalAction: "save" } };
            },
        });
        const reader = createReadPlanTool(projectRoot);
        const writer = createWritePlanTool(projectRoot, session);
        const context = {} as ExtensionToolContext;
        const read = () => reader.execute("read", { id: plan.id }, undefined, undefined, context);
        const review = (body: string, expectedHash: string) =>
            writer.execute(
                "review",
                { id: plan.id, body, expectedHash, mode: "review" },
                undefined,
                undefined,
                context,
            );
        try {
            const original = await read();
            assert.equal(original.details?.id, plan.id);
            assert(original.details?.hash);
            assert.deepEqual(seen, []);
            await plans.write({ id: plan.id, expectedHash: planBodyHash(plan.body), body: "# Outside edit" });
            await assert.rejects(review("# Old proposal", original.details.hash), /changed/);
            assert.deepEqual(seen, []);
            assert.equal((await plans.get(plan.id)).body, "# Outside edit");
            const fresh = await read();
            assert(fresh.details?.hash);
            const next = await review("# Revised", fresh.details.hash);
            assert.deepEqual(seen, ["# Revised"]);
            assert.equal(next.details?.planId, plan.id);
            const updated = await plans.get(plan.id);
            assert.equal(updated.body, "# Revised");
            assert.equal(updated.settings.executionAgent, "frontend-engineer");
            assert(updated.state.approvedHash);
        } finally {
            await session.dispose();
        }
    });
});

test("Plan review hands back a planning conversation without changing approval", async () => {
    await withRuntimeCommandFixture("plan-review-conversation-", async ({ projectRoot }) => {
        const session = new HostedSession({ id: "planner", cwd: projectRoot });
        session.setInteractionAdapter({
            requestInteraction() {
                return { outcome: "accepted", _meta: { conversationTurn: true, feedback: "Can we reduce the scope?" } };
            },
        });
        const tool = createWritePlanTool(projectRoot, session);
        try {
            const result = await tool.execute(
                "call",
                { name: "deliver", body: "# Proposed", mode: "review" },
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

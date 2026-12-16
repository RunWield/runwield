import assert from "node:assert/strict";
import { test } from "node:test";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { HostedSession } from "@runwield/session-runtime/host";
import { presentEpicChildPlan } from "@runwield/session-runtime/host/epic-continuation";
import { resolveEpicContinuation } from "@runwield/workflow/epic-continuation";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { attachRecorder, makeUi } from "./validation-test-helpers.ts";

test("Epic continuation uses saved child status, order and dependencies", async () => {
    await withRuntimeCommandFixture("epic-continuation-", async ({ projectRoot }) => {
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const parent = await plans.write({ name: "Epic", type: "epic", body: "# Epic body" });
        const first = await plans.write({ name: "first", parentId: parent.id, body: "# First" });
        const second = await plans.write({
            name: "second",
            parentId: parent.id,
            dependencies: [first.id],
            initialSettings: { order: 2 },
            body: "# Second",
        });
        const last = await plans.write({
            name: "last",
            parentId: parent.id,
            dependencies: [second.id],
            initialSettings: { order: 3 },
            body: "# Last",
        });
        const blocked = await plans.write({
            name: "blocked",
            parentId: parent.id,
            dependencies: [last.id],
            initialSettings: { order: 1 },
            body: "# Earlier but blocked",
        });
        const continuation = (plan: typeof first) =>
            resolveEpicContinuation({
                cwd: projectRoot,
                completedPlanId: plan.id,
                completedPlanName: plan.name,
                completedStatus: "verified",
            });
        const verify = async (plan: typeof first) => {
            const writer = await plans.lock(plan.id, "user verification");
            await plans.advance(writer, {
                type: "user_verify",
                at: new Date().toISOString(),
                note: "Verified the child.",
            });
            await plans.unlock(writer);
        };
        assert.equal((await continuation(first)).kind, "none");
        await verify(first);
        assert.equal((await continuation(first)).childPlanName, second.name);
        await verify(second);
        assert.equal((await continuation(second)).childPlanName, last.name);
        await verify(last);
        assert.equal((await continuation(last)).childPlanName, blocked.name);
        await verify(blocked);
        assert.equal((await continuation(blocked)).reason, "no_remaining_children");
    });
});

test("Epic continuation displays the loading notice and the saved child Plan details", async () => {
    await withRuntimeCommandFixture("epic-continuation-display-", async ({ projectRoot }) => {
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const epic = await plans.write({ name: "Epic", type: "epic", body: "# Epic" });
        const child = await plans.write({
            name: "Next",
            parentId: epic.id,
            body: "# Next\n\n## Context\n\nChild context text.\n\n## Objective\n\nChild objective text.",
        });
        const ui = makeUi();
        const session = attachRecorder(new HostedSession({ id: "epic-continuation-display", cwd: projectRoot }), ui);
        try {
            const shown = await presentEpicChildPlan(session, child.name);
            assert.equal(shown?.id, child.id);
            assert.equal(ui.systemCalls.length, 2);
            assert.equal(ui.systemCalls[0].header, "RunWield");
            assert.match(ui.systemCalls[0].message, /Loading Plan: Next/);
            assert.equal(ui.systemCalls[1].header, "Plan");
            assert.match(ui.systemCalls[1].message, /Classification: PLANNED_CHANGE/);
            assert.match(ui.systemCalls[1].message, /Child context text/);
            assert.match(ui.systemCalls[1].message, /Child objective text/);
        } finally {
            await session.dispose();
        }
    });
});

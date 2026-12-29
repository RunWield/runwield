import assert from "node:assert/strict";
import { test } from "node:test";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { HostedSession } from "@runwield/session-runtime/host";
import { presentEpicChildPlan, runEpicChildContinuation } from "@runwield/session-runtime/host/epic-continuation";
import { ensureRootAgentSession } from "@runwield/session-runtime/host/native-session";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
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
            settings: { order: 2 },
            body: "# Second",
        });
        const last = await plans.write({
            name: "last",
            parentId: parent.id,
            dependencies: [second.id],
            settings: { order: 3 },
            body: "# Last",
        });
        const blocked = await plans.write({
            name: "blocked",
            parentId: parent.id,
            dependencies: [last.id],
            settings: { order: 1 },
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

test("the Planner can read the selected Epic repair child using the resume request", async () => {
    await withRuntimeCommandFixture("epic-repair-read-", async ({ projectRoot, setModelResponseFactories }) => {
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const epic = await plans.write({ name: "delivery", type: "epic", body: "# Delivery" });
        const child = await plans.write({
            name: "integration-repair-1",
            parentId: epic.id,
            body: "# Repair\n\nFix the integration check.",
        });
        const session = attachRecorder(new HostedSession({ id: "epic-repair-read", cwd: projectRoot }), makeUi());
        let requestedId: string | undefined;
        let receivedBody = false;
        setModelResponseFactories([
            ({ messages }) => {
                const request = messages.find(
                    (message) => message.role === "user" && JSON.stringify(message.content).includes(child.name),
                );
                requestedId = JSON.stringify(request ?? {}).match(/`read_plan` with `id` set to `([^`]+)`/)?.[1];
                return fauxAssistantMessage(fauxToolCall("read_plan", { id: requestedId ?? child.name }));
            },
            ({ messages }) => {
                receivedBody = messages.some(
                    (message) =>
                        message.role === "toolResult" &&
                        JSON.stringify(message.content).includes("Fix the integration check."),
                );
                return fauxAssistantMessage(fauxText("Stopped after reading the Plan."));
            },
        ]);
        try {
            await ensureRootAgentSession({ hostedSession: session, agentName: "planner", cwd: projectRoot });
            await runEpicChildContinuation({
                hostedSession: session,
                resolution: { kind: "plan", completedPlanName: "previous", childPlanName: child.name },
            });
            assert.equal(requestedId, child.id);
            assert.ok(receivedBody, "read_plan returns the selected repair child's body to the Planner");
        } finally {
            await session.dispose();
        }
    });
});

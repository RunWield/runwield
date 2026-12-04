import { setImmediate } from "node:timers/promises";
import { deepEqual, equal, strictEqual, throws } from "node:assert/strict";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { RuntimeEventTypes } from "./events.ts";
import { parsePlanFrontMatter } from "@runwield/plans/format";
import { HostedSession } from "@runwield/session-runtime/host";
import { attachPlanReviewSurface } from "@runwield/session-runtime/plan-review";
import { PlanReviewConversationOwner } from "./plan-review-conversation.ts";

test("Plan Review selects its saved base and captures replies for the active Plan and Agent", async () => {
    const owner = new PlanReviewConversationOwner();
    const base = parsePlanFrontMatter("---\nplanId: epic\nclassification: PROJECT\n---\n# Epic");
    owner.rememberReviewBase("epic", base);
    const epic = owner.select("epic", "architect");
    const events = epic.events;
    owner.capture({
        type: RuntimeEventTypes.ASSISTANT_TEXT_DELTA,
        delta: "The scope stays the same.",
        messageId: "architect-reply",
        agentName: "Architect",
    });
    owner.capture({
        type: RuntimeEventTypes.ASSISTANT_TEXT_DELTA,
        delta: "An unrelated reply.",
        messageId: "planner-reply",
        agentName: "Planner",
    });
    owner.failActive("Review could not be reopened");
    equal(epic.error, "Review could not be reopened");

    const child = owner.select("child", "planner");
    equal(owner.getReviewBase("child"), undefined);
    deepEqual(child.events, []);
    owner.stopCapture("child");
    owner.capture({
        type: RuntimeEventTypes.ASSISTANT_TEXT_DELTA,
        delta: "A reply after review.",
        messageId: "late-reply",
        agentName: "Planner",
    });
    deepEqual(child.events, []);
    owner.canceled = true;
    strictEqual(owner.select("epic", "architect"), epic);
    equal(owner.canceled, false);
    equal(epic.error, undefined);
    strictEqual(epic.events, events);
    deepEqual(
        epic.events.map((event) => event.delta),
        ["The scope stays the same."],
    );
    strictEqual(owner.getReviewBase("epic"), base);

    await owner.dispose();
    equal(owner.getReviewBase("epic"), undefined);
    throws(() => owner.select("epic", "architect"), /disposed/);
});

test("Hosted Session disposal waits for its locally attached Plan surfaces and tolerates a failed close", async () => {
    const session = new HostedSession({ id: "review-session", cwd: tmpdir() });
    const first = session.getPlanReviewConversation({ planId: "early-review", planningAgentName: "planner" });
    const second = session.getPlanReviewConversation({ planId: "latest-review", planningAgentName: "architect" });
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    let stopping = 0;
    attachPlanReviewSurface(first, () => {
        stopping++;
        throw new Error("Server already closed");
    });
    attachPlanReviewSurface(second, async () => {
        stopping++;
        started.resolve();
        await finished.promise;
    });
    const detach = attachPlanReviewSurface(second, () => {
        stopping++;
    });
    if (!detach) throw new Error("Expected a detach function");
    detach();
    deepEqual(Object.keys(second).sort(), ["agentLabel", "events", "id", "revision"]);

    const disposal = session.dispose();
    let settled = false;
    const observeDisposal = () => {
        settled = true;
    };
    const observedDisposal = disposal.then(observeDisposal, observeDisposal);
    try {
        strictEqual(session.dispose(), disposal);
        await started.promise;
        await setImmediate();
        equal(settled, false);
        equal(session.disposed, false);
        equal(stopping, 2);
        equal(
            attachPlanReviewSurface(second, () => {}),
            null,
        );
    } finally {
        finished.resolve();
        await disposal;
        await observedDisposal;
    }
    equal(settled, true);
    await session.dispose();
    equal(stopping, 2);
    equal(session.disposed, true);
    throws(
        () => session.getPlanReviewConversation({ planId: "latest-review", planningAgentName: "planner" }),
        /disposed/,
    );
});

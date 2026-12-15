import { test } from "node:test";
import { equal, rejects, deepEqual } from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { projects } from "@runwield/projects";
import { approvalHash, openPlanStore, type PlanWriter } from "@runwield/plan-store";
import { getHomeDir } from "@runwield/resources/home";
import {
    capturePlanReview,
    saveReviewDecision,
    withReviewWriter,
    withSequenceWriters,
    ReviewChanged,
} from "@runwield/session-runtime/plan-review";

async function family() {
    const project = await projects.open(await mkdtemp(join(getHomeDir(), "sequence-review-")));
    const { plans } = openPlanStore(project);
    const parent = await plans.write({ name: "sequence", type: "sequence", body: "Work together" });
    const first = await plans.write({ name: "first", parentId: parent.id, body: "Deliver an API." });
    const second = await plans.write({
        name: "second",
        parentId: parent.id,
        body: "Use the API.",
        dependencies: [first.id],
    });
    const snapshot = await capturePlanReview(plans, parent.id);
    const decline = () => Promise.resolve(false);
    const review = (run: (writers: Map<string, PlanWriter>) => Promise<void>) =>
        withReviewWriter(plans, parent, "one", decline, (writer) =>
            withSequenceWriters(plans, [first, second], writer, "one", decline, run),
        );
    const other = openPlanStore(project).plans;
    async function unapproved() {
        for (const plan of [parent, first, second]) equal((await other.get(plan.id)).state.approvedHash, null);
    }
    return { parent, first, second, plans, other, snapshot, review, unapproved };
}

const approval = { canceled: false, approved: true };

test("a child writer takeover invalidates the whole review before the first approval", async () => {
    const { parent, second, plans, other, review, snapshot, unapproved } = await family();
    await review(async (writers) => {
        const replacement = await other.lock(second.id, "two", (owner) => Promise.resolve(owner === "one"));
        try {
            await rejects(
                saveReviewDecision(plans, snapshot, { ...approval, plan: "Change the overview" }, writers),
                /lock lost/,
            );
            await unapproved();
            equal((await other.get(parent.id)).body, parent.body);
        } finally {
            await other.unlock(replacement);
        }
    });
});

test("declining takeover on the last child releases all earlier review locks", async () => {
    const { parent, first, second, plans, other, review } = await family();
    const [early, late] = [first, second].sort((a, b) => a.id.localeCompare(b.id));
    const owner = await other.lock(late.id, "other");
    await rejects(
        review(() => Promise.reject(new Error("should not start"))),
        /in use/,
    );
    for (const plan of [parent, early]) await plans.unlock(await plans.lock(plan.id, "new"));
    equal((await other.checkWriter(owner)).id, late.id);
    await other.unlock(owner);
});

test("an older Sequence review cannot approve a meaningful sibling edit or a new child", async () => {
    const { parent, second, plans, other, review, snapshot, unapproved } = await family();
    await other.write({ id: second.id, body: "Use a different API." });
    await review(async (writers) => {
        await rejects(saveReviewDecision(plans, snapshot, approval, writers), ReviewChanged);
        await unapproved();
    });
    const next = await capturePlanReview(plans, parent.id);
    const child = await other.write({ name: "another", parentId: parent.id, body: "Test the integration" });
    await review(async (writers) => {
        await rejects(saveReviewDecision(plans, next, approval, writers), /gained a child/);
        await unapproved();
        equal((await other.get(child.id)).state.approvedHash, null);
    });
});

test("reflow keeps child approval valid and drops only the previous review drafts", async () => {
    const { parent, first, second, plans, other, review, snapshot } = await family();
    const formatted = "Deliver\r\nan API.\r\n";
    await other.write({ id: first.id, body: formatted, review: true });
    await review(async (writers) => {
        await saveReviewDecision(plans, snapshot, approval, writers);
    });
    equal((await other.get(first.id)).body, formatted);
    for (const plan of [parent, first, second]) {
        const saved = await other.review(plan.id);
        equal(saved.plan.state.approvedHash, approvalHash(plan.body));
        equal(saved.previousBody, undefined);
        deepEqual(saved.plan.state.deviations, []);
    }
});

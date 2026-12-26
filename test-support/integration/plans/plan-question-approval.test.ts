import { equal, match, rejects } from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { projects } from "@runwield/projects";
import { planBodyHash, openPlanStore, approvalHash } from "@runwield/plan-store";
import {
    capturePlanReview,
    ReviewChanged,
    saveReviewDecision,
    withReviewWriter,
} from "@runwield/session-runtime/plan-review";
import { settlePlanQuestions } from "@runwield/browser-review/react/plan-questions";

const body =
    '# Plan\n\nBefore.\n\n```wld-question\n{"id":"scope","type":"multiple_choice","prompt":"Who can export?","choices":[{"value":"admins","label":"Admins only"},{"value":"all","label":"All members"}],"default":"admins"}\n```\n\nBetween.\n\n```wld-question\n{"id":"keep","type":"yes_no","prompt":"Keep old links?","default":true}\n```\n\nAfter.\n';

test("review answers become part of the approved body and cannot be applied twice", async () => {
    const project = await projects.open(await mkdtemp(join(getHomeDir(), "review-questions-")));
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "questions", body });
    await withReviewWriter(
        plans,
        draft,
        "reviewer",
        () => Promise.resolve(false),
        async (writer) => {
            const snapshot = await capturePlanReview(plans, draft.id);
            const writers = new Map([[draft.id, writer]]);
            await saveReviewDecision(
                plans,
                snapshot,
                { canceled: false, approved: false, feedback: "More detail" },
                writers,
            );
            equal((await plans.get(draft.id)).body, body);
            const plan = settlePlanQuestions(body, [{ id: "scope", value: "all" }]);
            const answer = { canceled: false, approved: true, plan };
            await saveReviewDecision(plans, snapshot, answer, writers);
            const saved = await openPlanStore(project).plans.get(draft.id);
            equal(saved.body.includes("wld-question"), false);
            match(saved.body, /All members \(answered in review\)/);
            match(saved.body, /Yes \(recommended; not answered in review\)/);
            match(saved.body, /Before[\s\S]*Between[\s\S]*After/);
            equal(saved.state.approvedHash, approvalHash(plan));
            await rejects(saveReviewDecision(plans, snapshot, answer, writers), ReviewChanged);
            equal((await plans.get(draft.id)).body, plan);
        },
    );
});

test("answering an older question cannot replace later instructions", async () => {
    const project = await projects.open(await mkdtemp(join(getHomeDir(), "review-stale-")));
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "questions", body });
    const snapshot = await capturePlanReview(plans, draft.id);
    const latest = await plans.write({
        id: draft.id,
        expectedHash: planBodyHash((await plans.get(draft.id)).body),
        body: body + "\nNew requirement.",
    });
    await withReviewWriter(
        plans,
        draft,
        "reviewer",
        () => Promise.resolve(false),
        async (writer) => {
            const answer = { canceled: false, approved: true, plan: settlePlanQuestions(body, []) };
            await rejects(saveReviewDecision(plans, snapshot, answer, new Map([[draft.id, writer]])), ReviewChanged);
        },
    );
    equal((await plans.get(draft.id)).body, latest.body);
});

import { equal } from "node:assert/strict";
import { test } from "node:test";
import { planActionEvidenceMismatch } from "./plan-actions.ts";
import { type PlanActionEvidence } from "@runwield/plans/workflow-observations";

const worktree = {
    kind: "attempt",
    id: "attempt-1",
    planId: "plan-1",
    status: "active",
    branch: "rw/example",
    baseBranch: "main",
    baseRef: "refs/heads/main",
    baseCommit: "base-1",
} as const;

const evidence: PlanActionEvidence = {
    planId: "plan-1",
    planName: "example",
    revision: "accepted",
    status: "ready_for_work",
    controllerEvidence: "accepted-controller",
    worktree,
};

test("matches accepted attempt evidence independent of field order", () => {
    equal(
        planActionEvidenceMismatch(evidence, {
            ...evidence,
            worktree: {
                baseCommit: "base-1",
                baseRef: "refs/heads/main",
                baseBranch: "main",
                branch: "rw/example",
                status: "active",
                planId: "plan-1",
                id: "attempt-1",
                kind: "attempt",
            },
        }),
        undefined,
    );
});

test("rejects changes to the accepted Plan, revision, status, attempt or controller", () => {
    equal(planActionEvidenceMismatch(evidence, { ...evidence, planId: "other" }), "identity");
    equal(planActionEvidenceMismatch(evidence, { ...evidence, planName: "other" }), "identity");
    equal(planActionEvidenceMismatch(evidence, { ...evidence, revision: "older" }), "revision");
    equal(planActionEvidenceMismatch(evidence, { ...evidence, status: "in_progress" }), "status");
    equal(planActionEvidenceMismatch(evidence, { ...evidence, worktree: { kind: "none" } }), "worktree");
    equal(
        planActionEvidenceMismatch(evidence, { ...evidence, worktree: { ...worktree, baseCommit: "base-2" } }),
        "worktree",
    );
    equal(planActionEvidenceMismatch(evidence, { ...evidence, controllerEvidence: "older" }), "controller");
});

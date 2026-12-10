import { assertEquals } from "../../test-support/assertions.ts";
import { test } from "node:test";
import {
    normalizePlanApprovalAction,
    PLAN_APPROVAL_ACTIONS,
    primaryPlanApprovalActionForClassification,
    readPlanApprovalAction,
} from "@runwield/plans/plan-approval";

test("normalizes Planned Change approval actions", () => {
    assertEquals(
        normalizePlanApprovalAction({ classification: "PLANNED_CHANGE", action: "run" }),
        PLAN_APPROVAL_ACTIONS.RUN,
    );
    assertEquals(
        normalizePlanApprovalAction({ classification: "PLANNED_CHANGE", action: "later" }),
        PLAN_APPROVAL_ACTIONS.LATER,
    );
    assertEquals(
        normalizePlanApprovalAction({ classification: "PLANNED_CHANGE", action: "decompose" }),
        PLAN_APPROVAL_ACTIONS.LATER,
    );
});

test("normalizes PROJECT approval actions", () => {
    assertEquals(
        normalizePlanApprovalAction({ classification: "PROJECT", action: "decompose" }),
        PLAN_APPROVAL_ACTIONS.DECOMPOSE,
    );
    assertEquals(
        normalizePlanApprovalAction({ classification: "PROJECT", action: "later" }),
        PLAN_APPROVAL_ACTIONS.LATER,
    );
    assertEquals(
        normalizePlanApprovalAction({ classification: "PROJECT", action: "run" }),
        PLAN_APPROVAL_ACTIONS.LATER,
    );
});

test("missing, unknown, and untrusted approval actions are deferred", () => {
    assertEquals(normalizePlanApprovalAction({ classification: "PLANNED_CHANGE" }), PLAN_APPROVAL_ACTIONS.LATER);
    assertEquals(
        normalizePlanApprovalAction({ classification: "FEATURE", action: "run" }),
        PLAN_APPROVAL_ACTIONS.LATER,
    );
    assertEquals(
        normalizePlanApprovalAction({ classification: "PROJECT", action: "execute" }),
        PLAN_APPROVAL_ACTIONS.LATER,
    );
    assertEquals(
        normalizePlanApprovalAction({ classification: "QUICK_FIX", action: "run" }),
        PLAN_APPROVAL_ACTIONS.LATER,
    );
});

test("classification primary actions are explicit", () => {
    assertEquals(primaryPlanApprovalActionForClassification("PROJECT"), PLAN_APPROVAL_ACTIONS.DECOMPOSE);
    assertEquals(primaryPlanApprovalActionForClassification("PLANNED_CHANGE"), PLAN_APPROVAL_ACTIONS.RUN);
    assertEquals(primaryPlanApprovalActionForClassification(undefined), PLAN_APPROVAL_ACTIONS.RUN);
});

test("transport action reader only accepts known approval actions", () => {
    assertEquals(readPlanApprovalAction("run"), PLAN_APPROVAL_ACTIONS.RUN);
    assertEquals(readPlanApprovalAction("decompose"), PLAN_APPROVAL_ACTIONS.DECOMPOSE);
    assertEquals(readPlanApprovalAction("later"), PLAN_APPROVAL_ACTIONS.LATER);
    assertEquals(readPlanApprovalAction("execute"), undefined);
});

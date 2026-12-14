import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";

import { projects } from "@runwield/projects";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { epicChildOrderProblem } from "./epic-child-order.ts";
import {
    projectPlanType,
    compareChildPlansByOrder,
    getDeclaredPlanStatus,
    resolveSiblingChildPlanDependencyStates,
    isPlannedChangeClassification,
} from "@runwield/plans/format";
import type { PlanFrontMatter } from "@runwield/plans";
import type { EpicContinuationResolution } from "./host-contract.ts";
import { isGitRepository } from "@runwield/project-runtime/git-probe";
import { checkoutPlanningTarget } from "@runwield/plans/planning-target";

const TERMINAL_CHILD_STATUSES = new Set(["validated", "verified", "user_verified", "closed_without_verification"]);

/** A child Plan of the Epic being continued. */
export interface EpicContinuationChild {
    name: string;
    path: string;
    attrs: PlanFrontMatter;
}

/** Whether these Front Matter attributes describe an Epic still doing work. */
function isActiveProjectEpic(attrs: PlanFrontMatter | undefined): boolean {
    if (attrs?.classification !== "PROJECT") return false;
    if (
        attrs.status === "on_hold" ||
        attrs.status === "validated" ||
        attrs.status === "verified" ||
        attrs.status === "user_verified" ||
        attrs.status === "closed_without_verification"
    ) {
        return false;
    }
    return attrs.epicCompletionMode !== "done_enough";
}

/** The continuation action a child Plan's status calls for, if any. */
function actionForStatus(status: string): EpicContinuationResolution["kind"] | null {
    if (status === "draft") return "plan";
    if (status === "approved") return "readiness_execute";
    if (status === "ready_for_work") return "execute";
    return null;
}

/** What `resolveEpicContinuation` needs to pick the next child. */
export interface ResolveEpicContinuationOptions {
    cwd: string;
    completedPlanName: string;
    completedStatus?: PlanFrontMatter["status"];
}

/**
 * Resolve the next child action after a verified child FEATURE completes.
 */
export async function resolveEpicContinuation({
    cwd,
    completedPlanName,
    completedStatus: knownCompletedStatus,
}: ResolveEpicContinuationOptions): Promise<EpicContinuationResolution> {
    const completedLocation = await checkoutPlanLocations.inspect(cwd, completedPlanName);
    let completedAttrs = completedLocation.plan?.attrs;
    let completedDeclaredStatus =
        knownCompletedStatus ||
        (checkoutPlanAccess.hasCanonicalAccess()
            ? completedAttrs?.status
            : completedLocation.plan
              ? getDeclaredPlanStatus(completedLocation.plan.markdown)
              : undefined);
    if (!completedAttrs) {
        completedAttrs = (await checkoutPlanDocuments.open(cwd).list()).find(
            (plan) => plan.name === completedPlanName,
        )?.attrs;
    }
    if (!completedAttrs) return { kind: "none", reason: "completed_plan_missing", completedPlanName };
    let parentPlanName = typeof completedAttrs.parentPlan === "string" ? completedAttrs.parentPlan.trim() : "";
    const completedTargetBranch =
        typeof completedAttrs.targetBranch === "string" ? completedAttrs.targetBranch.trim() : "";
    if (
        !checkoutPlanAccess.hasCanonicalAccess() &&
        !TERMINAL_CHILD_STATUSES.has(completedDeclaredStatus || "") &&
        parentPlanName &&
        completedTargetBranch &&
        (await isGitRepository(cwd))
    ) {
        const targetCompleted = (
            await checkoutPlanningTarget.prepareChildren(cwd, completedTargetBranch, parentPlanName)
        ).find(
            (plan) =>
                plan.name === completedPlanName ||
                Boolean(completedAttrs?.planId && plan.attrs.planId === completedAttrs.planId),
        );
        if (targetCompleted) {
            completedAttrs = targetCompleted.attrs;
            completedDeclaredStatus = targetCompleted.attrs.status;
            parentPlanName = typeof completedAttrs.parentPlan === "string" ? completedAttrs.parentPlan.trim() : "";
        }
    }
    const completedStatus = (completedDeclaredStatus || completedAttrs.status) as PlanFrontMatter["status"];
    if (
        !isPlannedChangeClassification(completedAttrs.classification) ||
        !TERMINAL_CHILD_STATUSES.has(completedStatus)
    ) {
        return { kind: "none", reason: "completed_plan_not_completed_child_feature", completedPlanName };
    }
    if (!parentPlanName) return { kind: "none", reason: "completed_plan_has_no_parent_epic", completedPlanName };
    let parentLocation = await checkoutPlanLocations.inspect(cwd, parentPlanName);
    if (!parentLocation.plan && projects.checkout.primaryRoot(cwd) !== cwd) {
        // A child's execution checkout is based on the Epic branch, which carries the children but not the Epic.
        parentLocation = await checkoutPlanLocations.inspect(projects.checkout.primaryRoot(cwd), parentPlanName);
    }
    const parent = parentLocation.plan;
    if (!parent) return { kind: "none", reason: "parent_epic_missing", completedPlanName, parentPlanName };
    if (!isActiveProjectEpic(parent.attrs)) {
        return { kind: "none", reason: "parent_epic_not_active", completedPlanName, parentPlanName };
    }
    try {
        if (projectPlanType(parent.attrs) === "sequence" && parent.attrs.status !== "ready_for_work") {
            return { kind: "blocked", reason: "sequence_not_ready", completedPlanName, parentPlanName };
        }
    } catch {
        return { kind: "blocked", reason: "unsupported_project_type", completedPlanName, parentPlanName };
    }

    const targetBranch = typeof parent.attrs.targetBranch === "string" ? parent.attrs.targetBranch.trim() : "";
    const family =
        !checkoutPlanAccess.hasCanonicalAccess() && targetBranch && (await isGitRepository(cwd))
            ? await checkoutPlanningTarget.prepareChildren(cwd, targetBranch, parentPlanName)
            : await checkoutPlanDocuments.open(cwd).children(parentPlanName);
    const siblings = family
        .filter((plan) => isPlannedChangeClassification(plan.attrs.classification))
        .map((plan) =>
            plan.name === completedPlanName ||
            Boolean(completedAttrs.planId && plan.attrs.planId === completedAttrs.planId)
                ? { ...plan, attrs: { ...plan.attrs, status: completedStatus } }
                : plan,
        )
        .sort(compareChildPlansByOrder);
    const next = siblings.find((plan) => !TERMINAL_CHILD_STATUSES.has(plan.attrs.status));
    if (!next) return { kind: "none", reason: "no_remaining_children", completedPlanName, parentPlanName };
    const orderProblem = epicChildOrderProblem(siblings);
    if (orderProblem) return { kind: "blocked", reason: orderProblem, completedPlanName, parentPlanName };

    const childPlanName = next.name;
    const childStatus = next.attrs.status;
    if (childStatus === "on_hold") {
        return {
            kind: "blocked",
            reason: "child_on_hold",
            completedPlanName,
            parentPlanName,
            childPlanName,
            childStatus,
        };
    }
    if (["in_progress", "failed", "implemented"].includes(childStatus)) {
        return {
            kind: "blocked",
            reason: "child_needs_recovery",
            completedPlanName,
            parentPlanName,
            childPlanName,
            childStatus,
        };
    }

    const dependencies = resolveSiblingChildPlanDependencyStates(
        parentPlanName,
        next.attrs.dependencies || [],
        siblings,
    );
    const unmet = dependencies.find(
        (dependency) => dependency.state !== "verified" && dependency.state !== "user_verified",
    );
    if (unmet) {
        return {
            kind: "blocked",
            reason: unmet.state === "missing" ? "dependency_missing" : "dependency_unverified",
            completedPlanName,
            parentPlanName,
            childPlanName,
            childStatus,
        };
    }

    const action = actionForStatus(childStatus);
    if (!action) {
        return {
            kind: "blocked",
            reason: "unsupported_child_status",
            completedPlanName,
            parentPlanName,
            childPlanName,
            childStatus,
        };
    }
    return {
        kind: action,
        completedPlanName,
        parentPlanName,
        childPlanName,
        childStatus,
        childSummary: next.attrs.summary || childPlanName,
        childAttrs: next.attrs,
    };
}

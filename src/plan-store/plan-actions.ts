import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { samePlanWorktreeExpectation } from "@runwield/plans/lifecycle";
import { PlanningNotStartedError } from "@runwield/plans/retained-plan-location";
import { StalePlanWriteError } from "@runwield/plans/store";
import { RegisteredPlanDocumentUnavailableError } from "@runwield/plans/store-errors";
import { WorktreeRegistryAmbiguityError } from "@runwield/project-runtime/registry-inspection";
import { readPlanActionWorktreeEvidence } from "@runwield/project-runtime/retained-registry";
import {
    loadPlanActionEvidence,
    observePlanAction,
    planActionAttemptExpectation,
    readPlanActionCandidate,
    sanitizePlanActionMessage,
} from "@runwield/plans/workflow-observations";
import {
    planActionEvent,
    validatePlanActionRequest,
    type PlanActionRequest,
    type PlanActionResult,
} from "@runwield/workflow/plan-actions";

import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { prepareWorktreeRegistry } from "@runwield/plans/checkout-worktree-registry";

/** Prepare the journal and commit the Workflow's action through the public lifecycle. */
export async function executePlanAction(projectRoot: string, request: PlanActionRequest): Promise<PlanActionResult> {
    const invalid = validatePlanActionRequest(request);
    if (invalid) return { kind: "invalid_action", message: invalid };
    try {
        await prepareWorktreeRegistry(projectRoot);
        const candidate = await readPlanActionCandidate(projectRoot, request.planId);
        if (candidate.kind !== "ok") return candidate;
        const { registry, requiresOriginalCheckout, source } = candidate;
        if (requiresOriginalCheckout && registry.live)
            return {
                kind: "recovery_required",
                message: "Open the original execution checkout before applying this Plan action.",
                entryIds: [registry.live.id],
            };
        if (
            request.expectedWorktree.kind === "attempt" &&
            (!registry.live ||
                !samePlanWorktreeExpectation(request.expectedWorktree, planActionAttemptExpectation(registry.live)))
        ) {
            return {
                kind: "recovery_required",
                message:
                    "The worktree attempt changed after this action loaded. Review recovery before mutating the Plan.",
                entryIds: [request.expectedWorktree.id, ...(registry.live ? [registry.live.id] : [])],
            };
        }
        await checkoutWorkflowPreparation.prepareWorkflow(projectRoot, source.plan.planName);
    } catch (error) {
        let registry;
        try {
            registry = await readPlanActionWorktreeEvidence(projectRoot, request.planId);
        } catch {
            return {
                kind: "invalid_action",
                message: sanitizePlanActionMessage(error instanceof Error ? error.message : String(error)),
            };
        }
        if (
            error instanceof WorktreeRegistryAmbiguityError ||
            error instanceof RegisteredPlanDocumentUnavailableError ||
            registry.kind !== "ok" ||
            registry.live
        ) {
            return {
                kind: "recovery_required",
                message: sanitizePlanActionMessage(
                    registry.kind !== "ok"
                        ? registry.message
                        : error instanceof WorktreeRegistryAmbiguityError
                          ? "Worktree registry evidence changed. Review recovery before continuing."
                          : error instanceof Error
                            ? error.message
                            : String(error),
                ),
                entryIds: registry.kind !== "ok" ? registry.entryIds : registry.live ? [registry.live.id] : [],
            };
        }
        return {
            kind: "invalid_action",
            message: sanitizePlanActionMessage(error instanceof Error ? error.message : String(error)),
        };
    }
    const resolved = await observePlanAction(projectRoot, request.planId);
    if (resolved.kind !== "ok") return resolved;
    const { cwd, attrs, evidence: currentEvidence } = resolved;
    const { planId, planName, status, revision, worktree } = currentEvidence;
    if (revision !== request.expectedRevision || status !== request.expectedStatus) {
        return {
            kind: "refresh_required",
            message: "Plan changed after this action loaded. Refresh the Plan and retry.",
            evidence: currentEvidence,
        };
    }
    const live = worktree.kind === "attempt" ? worktree : null;
    if (request.expectedWorktree.kind === "none" && live) {
        return {
            kind: "recovery_required",
            message: "A worktree attempt appeared after this action loaded. Review recovery before mutating the Plan.",
            entryIds: [live.id],
        };
    }
    if (request.expectedWorktree.kind === "attempt") {
        if (!live) {
            return {
                kind: "recovery_required",
                message: "The expected worktree attempt is no longer active. Review recovery before mutating the Plan.",
                entryIds: [request.expectedWorktree.id],
            };
        }
        if (!samePlanWorktreeExpectation(request.expectedWorktree, live)) {
            return {
                kind: "recovery_required",
                message:
                    "The worktree attempt changed after this action loaded. Review recovery before mutating the Plan.",
                entryIds: [live.id, request.expectedWorktree.id],
            };
        }
    }
    const dispatch = planActionEvent(request, attrs);
    if ("error" in dispatch) return { kind: "invalid_action", message: dispatch.error };
    try {
        await checkoutPlanLifecycle.applyObservedEvent(
            cwd,
            { planId, planName, status: attrs.status || "draft", revision },
            dispatch.event,
            dispatch.details,
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof StalePlanWriteError || message.includes("changed on disk")) {
            return {
                kind: "refresh_required",
                message: "Plan changed before the lifecycle mutation committed. Refresh the Plan and retry.",
                evidence: currentEvidence,
            };
        }
        return {
            kind: "invalid_action",
            message: error instanceof PlanningNotStartedError ? error.message : sanitizePlanActionMessage(message),
        };
    }
    const next = await loadPlanActionEvidence(projectRoot, planId);
    if (next.kind !== "success") return next;
    return { kind: "success", message: dispatch.message, evidence: next.evidence };
}

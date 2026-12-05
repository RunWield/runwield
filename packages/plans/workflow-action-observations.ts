import type { PlanReviewOperationReference } from "./native-review-display.ts";
import { realpath } from "node:fs/promises";
import type { PlanFrontMatter } from "./document.ts";
import {
    checkoutPlanDocuments,
    type CheckoutPlanActionLookup,
    type CheckoutPlanActionSource,
} from "./checkout-plan-documents.ts";
import { getPlanRevisionForText } from "./format.ts";
import { readRetainedApprovalControllerEvidence } from "./live-review.ts";
import { samePlanWorktreeExpectation, type PlanStatus, type PlanWorktreeExpectation } from "./lifecycle.ts";
import {
    PlanNotFoundError,
    RegisteredPlanDocumentUnavailableError,
    RetainedPlanSearchUnavailableError,
} from "./store-errors.ts";
import { ProjectRuntimeReadPendingError, withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { readPlanActionWorktreeEvidence } from "@runwield/project-runtime/retained-registry";
import { projects, type ProjectIdentity } from "@runwield/projects";

/** Observe the Plan generation and worktree used for Workflow actions and handoffs. */
export type PlanActionEvidence = {
    planId: string;
    planName: string;
    revision: string;
    status: string;
    worktree: PlanWorktreeExpectation;
    reviewOperationId?: string;
    sequenceReview?: PlanReviewOperationReference;
    controllerEvidence?: string;
};

export type ExpectedPlanActionEvidence = Pick<PlanActionEvidence, "planId" | "planName" | "revision" | "status"> &
    Partial<Pick<PlanActionEvidence, "worktree" | "controllerEvidence">>;

export type PlanActionEvidenceMismatch = "identity" | "revision" | "status" | "worktree" | "controller";

/** Compare a fresh observation to accepted evidence. Older approvals can omit optional guards. */
export function planActionEvidenceMismatch(
    current: PlanActionEvidence,
    expected: ExpectedPlanActionEvidence,
): PlanActionEvidenceMismatch | undefined {
    if (current.planId !== expected.planId || current.planName !== expected.planName) return "identity";
    if (current.revision !== expected.revision) return "revision";
    if (current.status !== expected.status) return "status";
    if (expected.worktree && !samePlanWorktreeExpectation(current.worktree, expected.worktree)) return "worktree";
    if (expected.controllerEvidence && current.controllerEvidence !== expected.controllerEvidence) return "controller";
}

type WorktreeEntry = {
    id: string;
    planId?: string;
    status: string;
    branch: string;
    baseBranch: string;
    baseRef: string;
    baseCommit: string;
};

type WorktreeEvidenceResult = Awaited<ReturnType<typeof readPlanActionWorktreeEvidence>>;
type WorktreeEvidenceOk = Extract<WorktreeEvidenceResult, { kind: "ok" }>;

export type PlanActionRecovery = { kind: "recovery_required"; message: string; entryIds: string[] };
type PlanActionReadError = PlanActionRecovery | { kind: "invalid_action"; message: string };

type PlanActionCandidate =
    | {
          kind: "ok";
          source: CheckoutPlanActionSource;
          registry: WorktreeEvidenceOk;
          registryRoot: string;
          requiresOriginalCheckout: boolean;
      }
    | PlanActionReadError;

type PlanActionObservation =
    | {
          kind: "ok";
          cwd: string;
          attrs: PlanFrontMatter;
          evidence: PlanActionEvidence;
      }
    | PlanActionReadError;

export function sanitizePlanActionMessage(message: string): string {
    if (message.includes("remote-canonical") || message.includes("wld plans pull")) return message;
    if (/[/\\]|[A-Za-z]:/.test(message)) return "Plan action evidence check failed.";
    return message;
}

export function planActionAttemptExpectation(entry: WorktreeEntry): PlanWorktreeExpectation {
    return {
        kind: "attempt",
        id: entry.id,
        planId: entry.planId || "",
        status: entry.status,
        branch: entry.branch,
        baseBranch: entry.baseBranch,
        baseRef: entry.baseRef,
        baseCommit: entry.baseCommit,
    };
}

export function planActionStatus(attrs: PlanFrontMatter): PlanStatus {
    return String(attrs.status || "draft") as PlanStatus;
}

function recover(message: string, entryIds: string[]): PlanActionReadError {
    return { kind: "recovery_required", message: sanitizePlanActionMessage(message), entryIds };
}

function invalid(message: string): PlanActionReadError {
    return { kind: "invalid_action", message: sanitizePlanActionMessage(message) };
}

function checkoutOperation<Result>(checkout: ProjectIdentity | undefined, read: () => Promise<Result>) {
    return checkout ? projects.launch.withContext(checkout, read) : read();
}

/** Resolve the saved document and registry without preparing either. An absent Plan returns invalid_action. */
export async function readPlanActionCandidate(projectRoot: string, planId: string): Promise<PlanActionCandidate> {
    return await withProjectRuntimeReadScope(async () => {
        let lookup: CheckoutPlanActionLookup | undefined;
        let error: Error | undefined;
        try {
            lookup = await checkoutPlanDocuments.open(projectRoot).actionSourceById(planId);
        } catch (cause) {
            error = cause instanceof Error ? cause : new Error(String(cause));
        }
        const source = lookup && "plan" in lookup ? lookup : undefined;
        const reservation = lookup?.reservation;
        const registryRoot = reservation?.checkout.checkoutRoot ?? projectRoot;
        const stablePlanId = source?.plan.planId ?? planId;
        const reservedIds = reservation ? [reservation.attemptId] : [];
        if (error instanceof RegisteredPlanDocumentUnavailableError) reservedIds.push(...error.entryIds);
        let registry: WorktreeEvidenceResult;
        try {
            registry = await checkoutOperation(reservation?.checkout, () =>
                readPlanActionWorktreeEvidence(registryRoot, stablePlanId),
            );
        } catch (cause) {
            if (cause instanceof ProjectRuntimeReadPendingError) return recover(cause.message, reservedIds);
            if (!reservation) throw cause;
            return recover(UNCERTAIN_IMPLEMENTATION, [reservation.attemptId]);
        }
        if (registry.kind !== "ok")
            return recover(registry.message, [...new Set([...reservedIds, ...registry.entryIds])]);
        if (!source) {
            if (reservation)
                return recover(UNCERTAIN_IMPLEMENTATION, [
                    ...new Set([...reservedIds, ...(registry.live ? [registry.live.id] : [])]),
                ]);
            const planningIds = registry.entries.filter(({ status }) => status === "planning").map(({ id }) => id);
            if (registry.live || planningIds.length || error instanceof RegisteredPlanDocumentUnavailableError)
                return recover(
                    "The registered Plan could not be read. Restore its file from Git history or a backup, then try again. Your files are unchanged.",
                    [...new Set([...reservedIds, ...planningIds, ...(registry.live ? [registry.live.id] : [])])],
                );
            if (error instanceof ProjectRuntimeReadPendingError) return recover(error.message, []);
            if (error instanceof RetainedPlanSearchUnavailableError) return recover(error.message, []);
            if (error instanceof PlanNotFoundError) return invalid("Plan not found.");
            throw error ?? new Error("Plan action source is unavailable.");
        }
        if (source.plan.attrs.archivedAt) return invalid("This Plan is archived.");
        if (reservation && registry.live?.id !== reservation.attemptId) {
            const reserved = registry.entries.find(({ id }) => id === reservation.attemptId);
            // A settled attempt may still be referenced by the Plan during cleanup.
            if (!reserved || registry.live)
                return recover("RunWield could not confirm the saved implementation. Your work is unchanged.", [
                    reservation.attemptId,
                    ...(registry.live ? [registry.live.id] : []),
                ]);
        }
        const requestedCheckout = reservation ? projects.checkout.inspect(projectRoot) : undefined;
        const requiresOriginalCheckout =
            requestedCheckout?.kind === "existing" &&
            requestedCheckout.identity.repositoryId !== reservation?.checkout.repositoryId;
        return { kind: "ok", source, registry, registryRoot, requiresOriginalCheckout };
    });
}

const PENDING_PLAN_ACTION = "Workflow details pending. Load this Plan to prepare its workflow.";
const UNCERTAIN_IMPLEMENTATION = "RunWield could not confirm the saved implementation. Your work is unchanged.";

/** Return the exact source, status and revision a deliberate lifecycle command must use. */
export async function observePlanAction(projectRoot: string, planId: string): Promise<PlanActionObservation> {
    return await withProjectRuntimeReadScope<PlanActionObservation>(async () => {
        try {
            const candidate = await readPlanActionCandidate(projectRoot, planId);
            if (candidate.kind !== "ok") return candidate;
            const {
                source,
                registry: { live },
                registryRoot,
            } = candidate;
            const { plan: primaryPlan, reservation } = source;
            if (primaryPlan.readAvailability?.kind === "pending")
                return invalid(primaryPlan.readAvailability.message || PENDING_PLAN_ACTION);
            let plan = primaryPlan;
            if (live) {
                const execution = await checkoutOperation(reservation?.checkout, async () => {
                    if (!live.path) return null;
                    const executionRoot = projects.checkout.primaryRoot(await realpath(live.path));
                    const primaryRoot = projects.checkout.primaryRoot(await realpath(registryRoot));
                    if ((await realpath(executionRoot)) !== (await realpath(primaryRoot))) return null;
                    return await checkoutPlanDocuments.open(live.path).load(primaryPlan.planName);
                }).catch(() => null);
                if (execution?.readAvailability?.kind === "pending")
                    return invalid(execution.readAvailability.message || PENDING_PLAN_ACTION);
                if (!execution || execution.attrs.planId !== primaryPlan.planId || execution.attrs.archivedAt)
                    return recover(UNCERTAIN_IMPLEMENTATION, [live.id]);
                plan = { ...primaryPlan, ...execution };
            }
            const controllerEvidence = readRetainedApprovalControllerEvidence(plan.attrs);
            return {
                kind: "ok",
                cwd: live?.path || registryRoot,
                attrs: plan.attrs,
                evidence: {
                    planId: primaryPlan.planId,
                    planName: primaryPlan.planName,
                    revision: plan.revision || (await getPlanRevisionForText(plan.markdown)),
                    status: planActionStatus(plan.attrs),
                    worktree: live ? planActionAttemptExpectation(live) : { kind: "none" },
                    ...(controllerEvidence && { controllerEvidence }),
                },
            };
        } catch (error) {
            return invalid(error instanceof Error ? error.message : String(error));
        }
    });
}

export async function loadPlanActionEvidence(projectRoot: string, planId: string) {
    const result = await observePlanAction(projectRoot, planId);
    if (result.kind !== "ok") return result;
    return { kind: "success" as const, message: "Plan action evidence loaded.", evidence: result.evidence };
}

import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { ensurePlanIdentity } from "@runwield/plans/checkout-plan-identity";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

/**
 * @module workflow/validation-engine
 * The session-independent Workflow Validation engine: the phase loop, the
 * phase-selection gates, and the canonical Plan loader.
 *
 * The engine decides *what* validation does. It never touches Pi/session machinery
 * directly: everything session-shaped arrives through the
 * {@link ValidationSessionPort} argument, which SessionRuntime's `validation.ts`
 * builds from a HostedSession and the Attached coordinator will implement from its
 * own record. Plan Lifecycle, transitions, registry writes and locks stay direct
 * imports — they are RunWield's own machinery, never ports.
 */

import { canonicalPlanStatus, getDeclaredPlanStatus, PlanFrontMatterParseError } from "@runwield/plans/format";

import { VALIDATION_PLAN_STATUSES } from "@runwield/plans/lifecycle";
import { getProjectRoot, resolvePhaseContext } from "./validation-context.ts";
import { emitStatus } from "./validation-feedback.ts";
import { validationPhaseForStatus } from "./state.ts";
import { validationPhasePauseMessage, validationUserMessage } from "./decisions.ts";
import { runMechanicalValidationPhase } from "./validation-mechanical.ts";
import { runSemanticReviewPhase, runValidatedReviewerPhase } from "./validation-semantic.ts";
import type { ValidationPhaseName } from "./state.ts";
import { validationRecovery, type ValidationOperationalErrorSource } from "./validation-recovery.ts";
import type { ValidationLoopArgs, ValidationPhaseResult } from "./validation-types.ts";
import type { WorkflowValidationResult } from "./host-contract.ts";
import { MAX_PHASES_PER_CALL, PHASE_STATUS, VALIDATION_STATUS_ORDER } from "./decisions.ts";
import {
    openPublication,
    PUBLICATION_REVALIDATION_MESSAGE,
    CANDIDATE_REVALIDATION_MESSAGE,
} from "./publication-runtime.ts";

import { validationHostEvidence } from "./validation-host-evidence.ts";

type PlanStatus = "implemented" | "validated_ci" | "reviewed" | "validated";
type PlanFrontMatter = import("@runwield/plans").PlanFrontMatter;

/**
 * One phase for the Plan's current status. Reads canonical state; holds none.
 *
 * Exported for tests that assert a single phase boundary. Production callers use
 * {@link runValidationLoop}, which drives phases until the Plan stops moving.
 */
export async function runValidationPhase(args: ValidationLoopArgs): Promise<ValidationPhaseResult> {
    args.session.assertLive();
    if (checkoutPlanAccess.requiresWorkflow(getProjectRoot(args)))
        return await checkoutPlanAccess.withWorkflow(getProjectRoot(args), args.planName, () =>
            runValidationPhase(args),
        );
    if (args.frozenImportedPlan === undefined) {
        const input = await checkoutWorkflowPreparation.readImportedValidationInput(args.planName);
        if (input.kind === "missing") {
            const recovery = validationRecovery.importedInputMissing();
            return {
                kind: "paused",
                planName: args.planName,
                projectRoot: getProjectRoot(args),
                reason: recovery.message,
                recovery,
            };
        }
        if (input.kind === "frozen")
            args = { ...args, planContent: input.markdown, frozenImportedPlan: input.markdown };
    }
    // Admit controller reads without selecting through stale cached Session
    // paths or rejecting legacy IDs before execution-context recovery owns them.
    let documentRoot: string;
    try {
        documentRoot = await checkoutWorkflowPreparation.prepareController(getProjectRoot(args), args.planName);
        let selected = await checkoutPlanDocuments.open(documentRoot).load(args.planName);
        const candidate = args.executionContext || args.session.getActiveWorkflow();
        if (
            !selected ||
            (candidate?.executionMode === "worktree" &&
                candidate.executionCwd &&
                candidate.executionCwd !== documentRoot)
        ) {
            // An execution directory is only a hint until Git recovery verifies
            // it, even when the primary checkout still has an older Plan.
            const recovered = await resolvePhaseContext(args);
            if (recovered.kind === "blocked") return recovered.result;
            documentRoot = await checkoutWorkflowPreparation.prepareController(
                recovered.context.executionCwd,
                args.planName,
            );
            selected = await checkoutPlanDocuments.open(documentRoot).load(args.planName);
        }
        if (selected && !selected.attrs.planId) await ensurePlanIdentity(documentRoot, args.planName);
    } catch (error) {
        if (!(error instanceof PlanFrontMatterParseError)) throw error;
        return canonicalOperationalResult(args, getProjectRoot(args), {
            source: "policy",
            kind: "lifecycle_invariant",
            operation: "validation_state",
            message: error.message,
        });
    }
    await validationHostEvidence.reviewer.validateResume({ ...args, projectRoot: getProjectRoot(args) });
    // Let an answer reach the existing diff-bound check before resetting its wait.
    const answeringDecision = args.hostTurn?.resume?.kind === "decision" && !args.hostTurn.consumed;
    const publication = openPublication(getProjectRoot(args));
    const candidateChanged = !answeringDecision && (await publication.revalidateReviewedCandidate(args.planName));
    const recoveryPath = await publication.revalidate(args.planName);
    const revalidating = candidateChanged || Boolean(recoveryPath);
    const canonicalPlan = await loadCanonicalValidationPlan(args, documentRoot);
    if (canonicalPlan.kind === "blocked") return canonicalPlan.result;
    const canonicalArgs: ValidationLoopArgs = {
        ...args,
        triageMeta: canonicalPlan.attrs as ValidationLoopArgs["triageMeta"],
        planContent: args.frozenImportedPlan ?? canonicalPlan.markdown,
        validationCheckpoint: canonicalPlan.attrs.validationCheckpoint || undefined,
        ...(revalidating ? { continuationPhase: undefined } : {}),
    };
    if (revalidating) {
        const workflow = args.session.getActiveWorkflow();
        if (workflow) {
            args.session.setActiveWorkflow({
                ...workflow,
                triageMeta: canonicalArgs.triageMeta,
                semanticRound: undefined,
                reviewLedger: undefined,
                repairBaselineTree: undefined,
                lastRepairReport: undefined,
                validationRepairGeneration: undefined,
                humanReviewCycle: undefined,
            });
        }
        emitStatus(args, candidateChanged ? CANDIDATE_REVALIDATION_MESSAGE : PUBLICATION_REVALIDATION_MESSAGE);
    }
    const nextPhase = resolveNextPhase(canonicalArgs, canonicalPlan.status);
    switch (nextPhase) {
        case "mechanical":
            return await runMechanicalValidationPhase(canonicalArgs);
        case "semantic":
            return await runSemanticReviewPhase(canonicalArgs);
        case "delivery":
            return await runValidatedReviewerPhase(canonicalArgs);
    }
}

/**
 * Which phase runs next: the durable supervisor claim, or the canonical Plan.
 *
 * Session memory is not an authority. A new process or Session receives the same
 * phase from the Plan's validation checkpoint.
 *
 * The claim can only carry validation forward. A checkpoint that never settled still
 * names the phase it was running, while the Plan already records that the phase's
 * checks passed — the lifecycle event is the durable proof of that, and honouring the
 * older claim would mean undoing a status the Plan legitimately holds. Canonical
 * status wins there.
 */
function resolveNextPhase(
    args: ValidationLoopArgs,
    status: "implemented" | "validated_ci" | "reviewed" | "validated",
): ValidationPhaseName {
    const fromStatus: ValidationPhaseName =
        status === "validated"
            ? "delivery"
            : validationPhaseForStatus(status, args.triageMeta.validationPhase) || "mechanical";
    const claimed = args.continuationPhase;
    if (!claimed) return fromStatus;
    const claimedIndex = VALIDATION_STATUS_ORDER.indexOf(PHASE_STATUS[claimed]);
    return claimedIndex < VALIDATION_STATUS_ORDER.indexOf(PHASE_STATUS[fromStatus]) ? fromStatus : claimed;
}

/**
 * Run validation until it needs something it cannot supply.
 *
 * Each phase returns an explicit continuation or pause. Status determines where
 * a fresh invocation starts; a status write by itself never keeps this loop going.
 *
 * A completed check, accepted tool call, or explicit user decision authorizes
 * the next phase. Document revisions and presentation text never do.
 */
export async function runValidationLoop(args: ValidationLoopArgs): Promise<WorkflowValidationResult> {
    args.session.assertLive();
    if (checkoutPlanAccess.requiresWorkflow(getProjectRoot(args)))
        return await checkoutPlanAccess.withWorkflow(getProjectRoot(args), args.planName, () =>
            runValidationLoop(args),
        );
    const projectRoot = getProjectRoot(args);
    let result: ValidationPhaseResult | undefined;
    let phaseArgs: ValidationLoopArgs = { ...args, codeReviewConversation: { history: [] } };
    for (let phase = 0; phase < MAX_PHASES_PER_CALL; phase += 1) {
        result = await runValidationPhase(phaseArgs);
        if (result.kind !== "paused") {
            // Verified/failed finish; a semantic repair handoff pauses outside this activated operation.
            if (result.kind !== "semantic_repair_handoff") args.session.clearPosition(args.planName);
            return result;
        }
        // A mechanical repair turn is not a completion signal. The repair Agent
        // must explicitly call task_completed before this invocation may run CI
        // again; otherwise a question or ordinary text response could advance the
        // Plan merely because failure-attempt bookkeeping changed Front Matter.
        if (result.awaitingTaskCompletion) return result;
        if (result.awaitingUserAction) return result;
        if (!result.continueValidation) return result;
        // The caller's execution context described the world before validation began.
        // It is worth checking against once — a caller pointing at the wrong worktree
        // must not be humoured — but every phase after the first runs in the workflow
        // validation itself established, and a repair legitimately rebuilds that. Held
        // any longer, the snapshot goes stale and its contradiction check ends the run:
        // a semantic repair would land, round two would never open, and the workflow
        // stopped without a word.
        phaseArgs = { ...phaseArgs, executionContext: undefined, continuationPhase: undefined };
    }
    const plan = await checkoutPlanDocuments.open(validationPlanCwd(phaseArgs, projectRoot)).load(args.planName);
    const phase = validationPhaseForStatus(plan?.attrs.status, plan?.attrs.validationPhase);
    emitStatus(args, validationUserMessage("retry_pause"), "warning");
    return {
        kind: "paused",
        planName: args.planName,
        projectRoot,
        classification: plan?.attrs.classification,
        reason: validationPhasePauseMessage(phase || undefined),
    };
}

function canonicalOperationalResult(
    args: ValidationLoopArgs,
    projectRoot: string,
    source: ValidationOperationalErrorSource,
): ValidationPhaseResult {
    const failure = validationRecovery.classify(source);
    const decision = validationRecovery.decide({
        failure,
        attempt: 1,
        policy: validationRecovery.readRetryPolicy(projectRoot),
        nextPhase: validationPhaseForStatus(args.triageMeta.status, args.triageMeta.validationPhase) || undefined,
    });
    return {
        kind: decision.action === "halt" ? "failed" : "paused",
        planName: args.planName,
        projectRoot,
        reason: decision.result.message,
        recovery: decision.result,
    };
}

export async function loadCanonicalValidationPlan(
    args: ValidationLoopArgs,
    documentRoot: string,
): Promise<
    | {
          kind: "ok";
          status: "implemented" | "validated_ci" | "reviewed" | "validated";
          attrs: PlanFrontMatter;
          markdown: string;
      }
    | { kind: "blocked"; result: ValidationPhaseResult }
> {
    const projectRoot = getProjectRoot(args);
    let plan;
    try {
        plan = await checkoutPlanDocuments.open(documentRoot).load(args.planName);
    } catch (error) {
        if (!(error instanceof PlanFrontMatterParseError)) throw error;
        return {
            kind: "blocked",
            result: canonicalOperationalResult(args, projectRoot, {
                source: "policy",
                kind: "lifecycle_invariant",
                operation: "validation_state",
                message: error.message,
            }),
        };
    }
    if (!plan) {
        return {
            kind: "blocked",
            result: canonicalOperationalResult(args, projectRoot, {
                source: "validation_state",
                kind: "plan_missing",
                operation: "validation_state",
                message: `Plan not found: ${args.planName}`,
            }),
        };
    }
    const rawStatus = getPlanContentStatus(plan.markdown);
    if (rawStatus !== undefined && !canonicalPlanStatus(rawStatus)) {
        return {
            kind: "blocked",
            result: canonicalOperationalResult(args, projectRoot, {
                source: "validation_state",
                kind: "unknown_plan_status",
                operation: "validation_state",
                message: `Plan has unknown status: ${rawStatus}`,
            }),
        };
    }
    const status = plan.attrs.status;
    if (!VALIDATION_PLAN_STATUSES.includes(status as PlanStatus)) {
        return {
            kind: "blocked",
            result: canonicalOperationalResult(args, projectRoot, {
                source: "policy",
                kind: "lifecycle_invariant",
                operation: "validation_state",
                message: `Workflow Validation cannot run from Plan status "${status}".`,
            }),
        };
    }
    return {
        kind: "ok",
        status: status as "implemented" | "validated_ci" | "reviewed" | "validated",
        attrs: plan.attrs,
        markdown: plan.markdown,
    };
}

function validationPlanCwd(args: ValidationLoopArgs, projectRoot: string): string {
    const activeWorkflow = args.session.getActiveWorkflow();
    if (activeWorkflow?.executionMode === "worktree" && activeWorkflow.executionCwd) {
        return activeWorkflow.executionCwd;
    }
    if (args.executionContext?.executionMode === "worktree" && args.executionContext.executionCwd) {
        return args.executionContext.executionCwd;
    }
    return projectRoot;
}

export function getPlanContentStatus(planContent: string): string | undefined {
    return getDeclaredPlanStatus(planContent);
}

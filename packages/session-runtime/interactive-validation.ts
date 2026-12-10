import type { GitPort } from "@runwield/project-runtime/git-port";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { projects } from "@runwield/projects";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

/** Bind a live Session to Workflow's validation engine and attempt supervisor. */

import * as engine from "@runwield/workflow/validation-engine";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";

import { readLegacyActiveCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { emitPausedProgress } from "@runwield/workflow/validation-feedback";
import { sessionValidationFeedback } from "@runwield/session-runtime/validation-feedback";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { createValidationSessionPort } from "./validation-session-adapter.ts";
import type { RuntimeValidationOptions } from "@runwield/session-runtime/services";
import type { SemanticReviewPort } from "@runwield/session-runtime/validation-reviewer";
import type { WorkflowValidationResult } from "@runwield/workflow/host-contract";
import type {
    ValidationLoopArgs as EngineValidationLoopArgs,
    ValidationPhaseResult,
} from "@runwield/workflow/validation-types";
import type { LocalCIPort } from "@runwield/session-runtime/mechanical-validation";

export { createValidationSessionPort, type ValidationSessionOptions } from "./validation-session-adapter.ts";
export {
    runMechanicalValidation,
    runManualQaChecklistPrompt,
    type MechanicalValidationResult,
    type RunMechanicalValidationOptions,
    type RunManualQaChecklistPromptOptions,
} from "./interactive-validation-handoffs.ts";

type PlanFrontMatter = import("@runwield/plans").PlanFrontMatter;
type TriageMeta = import("@runwield/workflow/state").TriageMeta & Partial<PlanFrontMatter>;
type HostedSession = import("@runwield/session-runtime/host").HostedSession;
type WorkRecordMnemotecaPort = import("@runwield/plans/work-record-mnemoteca").WorkRecordMnemotecaPort;

/**
 * Inputs for validation of a Plan in a live Session.
 *
 * `hostedSession` stays required; the port is built internally. `semanticReviewPort`
 * stays injectable at the external Agent boundary. Fixtures must invoke real
 * workflow tools; returned transcripts cannot complete a workflow step.
 */
export interface ValidationLoopArgs extends Pick<
    RuntimeValidationOptions,
    "finalAgentName" | "executionContext" | "reviewerInput" | "continuationPhase" | "validationCheckpoint"
> {
    planName: string;
    planContent: string;
    triageMeta: TriageMeta;
    hostedSession: HostedSession;
    sessionManager?: SessionManager;
    git: GitPort;
    semanticReviewPort?: SemanticReviewPort;
    localCI: LocalCIPort;
    workRecordMnemotecaPort: WorkRecordMnemotecaPort;
    supportsSemanticRepairHandoff?: boolean;
}

/** Identify the durable trigger and optional Task Completion that advances validation. */
export type ContinueWorkflowValidationArgs = ValidationLoopArgs &
    Pick<RuntimeValidationOptions, "trigger" | "taskCompletionId">;

/**
 * One phase for the Plan's current status.
 *
 * The phase dispatch itself lives in the engine; this wrapper builds the session
 * port and hands the call over.
 */
export async function runValidationPhase(args: ValidationLoopArgs): Promise<ValidationPhaseResult> {
    return await engine.runValidationPhase(createEngineValidationArgs(args));
}

/**
 * Run validation until it needs something it cannot supply.
 *
 * The loop body lives in the engine; this wrapper builds the session port and hands
 * the call over.
 */
export async function runValidationLoop(args: ValidationLoopArgs): Promise<WorkflowValidationResult> {
    return await engine.runValidationLoop(createEngineValidationArgs(args));
}

/**
 * Build the engine's arguments from the public shape.
 *
 * The port is constructed over the real HostedSession; the CI port is rebound so
 * the engine passes only the working directory and the real session stays bound
 * here at the composition root.
 */
export function createEngineValidationArgs(args: ValidationLoopArgs): EngineValidationLoopArgs {
    const session = createValidationSessionPort(args.hostedSession, {
        semanticReviewPort: args.semanticReviewPort,
        reviewerInput: args.reviewerInput,
        workRecordMnemotecaPort: args.workRecordMnemotecaPort,
    });
    return {
        planName: args.planName,
        planContent: args.planContent,
        triageMeta: args.triageMeta,
        session,
        finalAgentName: args.finalAgentName,
        executionContext: args.executionContext,
        git: args.git,
        localCI: {
            run: ({ cwd }) => {
                session.assertLive();
                return args.localCI.run({ hostedSession: args.hostedSession, cwd, settingsPolicy: "exact-project" });
            },
        },
        workRecordMnemotecaPort: args.workRecordMnemotecaPort,
        supportsSemanticRepairHandoff: args.supportsSemanticRepairHandoff,
        continuationPhase: args.continuationPhase,
        validationCheckpoint: args.validationCheckpoint,
    };
}

function validationProjectRoot(args: ContinueWorkflowValidationArgs): string {
    return projects.checkout.primaryRoot(args.executionContext?.projectRoot || args.hostedSession.cwd);
}

async function validationPlanCwd(projectRoot: string, planName: string): Promise<string> {
    const attempt = await readLegacyActiveCheckoutWorktree(projectRoot, planName);
    if (attempt) return attempt.path;
    return (await checkoutPlanLocations.resolve(projectRoot, planName)).documentRoot;
}

function presentPausedProgress(args: ContinueWorkflowValidationArgs, result: WorkflowValidationResult): void {
    if (result.kind !== "paused" || result.continueValidation) return;
    emitPausedProgress(createEngineValidationArgs(args), result.reason);
}

/** Compose the Core Session port over the shared validation attempt owner. */
export async function continueWorkflowValidation(
    args: ContinueWorkflowValidationArgs,
): Promise<WorkflowValidationResult> {
    const active = args.hostedSession.getActiveExecutionWorkflow();
    if (active?.packageSelection && !checkoutPlanAccess.capture()) {
        const selection = active.packageSelection;
        return await checkoutPlanAccess.resumeAttempt(
            args.hostedSession.cwd,
            selection,
            active.packageAttemptId || active.worktreeId,
            () => continueWorkflowValidation(args),
            args.planName,
        );
    }
    // Publication can remove the execution checkout before this call settles.
    const projectRoot = validationProjectRoot(args);
    const result = await runValidationAttempt({
        projectRoot,
        planName: args.planName,
        taskCompletionId: args.taskCompletionId,
        runtime: {
            kind: "core",
            session: { assertLive: () => args.hostedSession.getManagedOperationCapability?.()?.assertLive() },
            bindPorts: () => createEngineValidationArgs(args),
        },
    });
    if (
        result.recovery?.code !== "validation_owner_active" &&
        result.recovery?.code !== "task_completion_already_settled"
    ) {
        const settledPlan = await checkoutPlanDocuments
            .open(await validationPlanCwd(projectRoot, args.planName))
            .load(args.planName);
        if (settledPlan) {
            const progress = sessionValidationFeedback.getProgress(args.hostedSession);
            const active = args.hostedSession.getActiveExecutionWorkflow();
            const triageMeta = settledPlan.attrs as TriageMeta;
            if (active) args.hostedSession.setActiveExecutionWorkflow({ ...active, triageMeta });
            args.hostedSession.setWorkflowExecutionContext?.({ planName: args.planName, triageMeta });
            if (progress) {
                args.hostedSession.replaceWorkflowContext?.(
                    {
                        ...args.hostedSession.getWorkflowContext(),
                        validationProgress: progress,
                    },
                    { persist: true },
                );
            }
        }
    }
    if (result.kind === "verified") args.hostedSession.clearActiveExecutionWorkflow();
    if (
        result.recovery?.code !== "validation_owner_active" &&
        result.recovery?.code !== "task_completion_already_settled"
    )
        presentPausedProgress(args, result);
    return result;
}

/**
 * Continue across successful phase boundaries until validation either finishes
 * or reaches a boundary that needs an Agent or the user. The execution Plan is
 * reloaded between phases because it is the durable phase authority once work
 * has started.
 */
export async function runWorkflowValidationToStableBoundary(
    initialArgs: ContinueWorkflowValidationArgs,
): Promise<WorkflowValidationResult> {
    let args = initialArgs;
    let result = await continueWorkflowValidation(args);
    // A resumed run can first consume its durable recovery checkpoint before
    // advancing through Mechanical Validation, semantic review, optional human
    // review, and publication. Bound the loop above that complete phase count;
    // explicit decisions below still stop immediately at Agent/user boundaries.
    for (let phase = 0; phase < 5; phase += 1) {
        if (result?.kind !== "paused" || !result.continueValidation) break;
        const planCwd = await validationPlanCwd(validationProjectRoot(args), args.planName);
        const plan = await checkoutPlanDocuments
            .open(planCwd)
            .load(args.planName)
            .catch(() => null);
        const status = String(plan?.attrs.status || "");
        if (!plan) break;
        if (
            status !== "validated_ci" &&
            status !== "reviewed" &&
            !(status === "implemented" && plan.attrs.validationPhase === "semantic")
        )
            break;
        args = {
            ...args,
            reviewerInput: undefined,
            planContent: plan.markdown,
            triageMeta: plan.attrs as ContinueWorkflowValidationArgs["triageMeta"],
        };
        result = await continueWorkflowValidation(args);
    }
    return result;
}

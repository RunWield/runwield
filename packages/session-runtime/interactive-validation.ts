import { PlanStatuses } from "@runwield/plan-lifecycle";
import { projects, type Project, type projectGit } from "@runwield/projects";
import { openPlanStore, type Plan, type PlanWriter } from "@runwield/plan-store";
import { acceptedTakeover, planTakeoverRequest, planTriage } from "./plan-review.ts";
import { requestHostedSessionInteraction } from "@runwield/session-runtime/host";
import type { TriageMeta } from "@runwield/workflow/state";
/** Bind a live Session to Workflow's validation engine and attempt supervisor. */

import * as engine from "@runwield/workflow/validation-engine";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";

import { emitPausedProgress } from "@runwield/workflow/validation-feedback";
import { sessionValidationFeedback } from "@runwield/session-runtime/validation-feedback";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { createValidationSessionPort, type ValidationSessionOptions } from "./validation-session-adapter.ts";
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
    skipQuickFixMechanicalValidation,
    type MechanicalValidationResult,
    type RunMechanicalValidationOptions,
    type RunManualQaChecklistPromptOptions,
} from "./interactive-validation-handoffs.ts";

type HostedSession = import("@runwield/session-runtime/host").HostedSession;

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
    git: typeof projectGit;
    semanticReviewPort?: SemanticReviewPort;
    localCI: LocalCIPort;
    supportsValidationRepairHandoff?: boolean;
    onSavedRepairDispatch?: ValidationSessionOptions["onSavedRepairDispatch"];
    deferStartupPause?: () => boolean;
}

/** Continue validation with an optional Task Completion. */
export type ContinueWorkflowValidationArgs = ValidationLoopArgs &
    Pick<RuntimeValidationOptions, "taskCompletionId"> & { taskCompletionReport?: string };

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
        supportsValidationRepairHandoff: args.supportsValidationRepairHandoff,
        onSavedRepairDispatch: args.onSavedRepairDispatch,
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
            run: (options) => {
                session.assertLive();
                return args.localCI.run({
                    ...options,
                    hostedSession: args.hostedSession,
                    settingsPolicy: "exact-project",
                });
            },
        },
        writer: args.hostedSession.getActiveExecutionWorkflow()?.writer,
        expectedExecutionId: args.hostedSession.getActiveExecutionWorkflow()?.executionId,
        continuationPhase: args.continuationPhase,
        validationCheckpoint: args.validationCheckpoint,
    };
}

function validationProjectRoot(args: ContinueWorkflowValidationArgs): string {
    return projects.primaryRoot(args.executionContext?.projectRoot || args.hostedSession.cwd);
}

async function validationPlan(args: ContinueWorkflowValidationArgs) {
    const project = projects.inspect(validationProjectRoot(args));
    if (!project) throw new Error("The validation Project is unavailable.");
    const plan = await openPlanStore(project).plans.get(args.triageMeta.planId ?? args.planName);
    if (plan.archived || plan.name !== args.planName) throw new Error("The Plan changed during validation.");
    return plan;
}

function presentPausedProgress(args: ContinueWorkflowValidationArgs, result: WorkflowValidationResult): void {
    if (result.kind !== "paused" || result.continueValidation || args.deferStartupPause?.()) return;
    emitPausedProgress(createEngineValidationArgs(args), result.reason);
}

/** Use the live Plan writer, or acquire one through the normal Session takeover prompt. */
export async function withValidationWriter<T>(
    session: HostedSession,
    project: Project,
    plan: Plan,
    current: PlanWriter | undefined,
    run: (writer: PlanWriter) => Promise<T>,
): Promise<T> {
    const { plans } = openPlanStore(project);
    if (
        current?.id === plan.id &&
        (await plans.checkWriter(current).then(
            () => true,
            () => false,
        ))
    )
        return run(current);
    const writer = await plans.lock(plan.id, "RunWield Session", async (owner) => {
        const request = planTakeoverRequest(plan.name, owner);
        const response = await requestHostedSessionInteraction(
            session,
            request,
            undefined,
            session.getManagedOperationCapability(),
        );
        return acceptedTakeover(request, response);
    });
    try {
        return await run(writer);
    } finally {
        if (session.getActiveExecutionWorkflow()?.writer?.token !== writer.token)
            await plans.unlock(writer).catch((error: Error) => {
                if (error.message !== "Plan lock lost") throw error;
            });
    }
}

/** Compose the Core Session port over the shared validation attempt owner. */
export async function continueWorkflowValidation(
    args: ContinueWorkflowValidationArgs,
): Promise<WorkflowValidationResult> {
    // Publication can remove the execution checkout before this call settles.
    const projectRoot = validationProjectRoot(args);
    const project = projects.inspect(projectRoot);
    if (!project) throw new Error("The validation Project is unavailable.");
    const plan = await validationPlan(args);
    const workflow = args.hostedSession.getActiveExecutionWorkflow();
    const active = workflow?.triageMeta.planId === plan.id ? workflow : undefined;
    if (workflow?.writer && (!active || workflow.project?.id !== project.id)) {
        return {
            kind: "paused",
            planName: plan.name,
            projectRoot,
            reason: `Leave ${workflow.planName} before validating ${plan.name} in this Session.`,
            retainTaskCompletionClaim: true,
        };
    }
    const run = (writer: PlanWriter) =>
        runValidationAttempt({
            projectRoot,
            planName: args.planName,
            expectedPlanId: plan.id,
            expectedExecutionId: active?.executionId ?? plan.state.executionId,
            writer,
            taskCompletionId: args.taskCompletionId,
            taskCompletionReport: args.taskCompletionReport,
            runtime: {
                kind: "core",
                session: { assertLive: () => args.hostedSession.getManagedOperationCapability?.()?.assertLive() },
                bindPorts: () => createEngineValidationArgs(args),
            },
        });
    let result: WorkflowValidationResult;
    try {
        result = await withValidationWriter(args.hostedSession, project, plan, active?.writer, run);
    } catch (error) {
        return {
            kind: "paused",
            planName: plan.name,
            projectRoot,
            reason: error instanceof Error ? error.message : String(error),
            retainTaskCompletionClaim: true,
        };
    }
    if (
        result.recovery?.code !== "validation_owner_active" &&
        result.recovery?.code !== "task_completion_already_settled"
    ) {
        const settledPlan = await validationPlan(args);
        {
            const progress = sessionValidationFeedback.getProgress(args.hostedSession);
            const active = args.hostedSession.getActiveExecutionWorkflow();
            const triageMeta = planTriage(settledPlan, args.triageMeta);
            if (active?.triageMeta.planId === plan.id)
                args.hostedSession.setActiveExecutionWorkflow({ ...active, triageMeta });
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
    if (result.kind === "verified") await args.hostedSession.leaveActiveExecutionWorkflow();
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
        const plan = await validationPlan(args);
        if (plan.state.status !== PlanStatuses.REVIEWED && plan.state.status !== PlanStatuses.IMPLEMENTED) break;
        args = {
            ...args,
            reviewerInput: undefined,
            planContent: plan.body,
            triageMeta: planTriage(plan, args.triageMeta),
        };
        result = await continueWorkflowValidation(args);
    }
    return result;
}

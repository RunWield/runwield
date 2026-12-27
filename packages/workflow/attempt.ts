import { PlanStatuses } from "@runwield/plan-lifecycle";
import { openPlanStore, type PlanWriter } from "@runwield/plan-store";
import { executionRoles } from "./execution-roles.ts";
import {
    finalizePlanImplementation,
    type ImplementationCompletionHost,
    type PlanImplementationResult,
} from "./implementation-checkpoint.ts";
import { planTriage, type ActiveExecutionWorkflow } from "./state.ts";
import { executionLocation, readWorkflowSource, type WorkflowSource } from "./workflow-source.ts";
import { assertHostValidationLive, type HostValidationAttempt } from "./host-contract.ts";
import { readValidationCheckpoint } from "./validation-attempt.ts";
import {
    readProjectWorkflowProgress,
    WorkflowAttemptChangedError,
    type ReadWorkflowProgressOptions,
    type WorkflowProgress,
} from "./progress.ts";

export interface ImplementationCompletion {
    executionReport?: string;
    expectedPlanRevision?: string;
    expectedPlanBodyRevision?: string;
}

export interface ResumeAttemptOptions {
    attemptId?: string;
}

export interface HostedResumeAttemptOptions extends ResumeAttemptOptions {
    hostedSession?: ImplementationCompletionHost;
}

export interface SavedResumeAttemptOptions {
    workflow: ActiveExecutionWorkflow | null | undefined;
    reviewOperationId?: string;
    reviewAttemptId?: string;
    hostedSession?: ImplementationCompletionHost;
}

export class SavedExecutionOriginError extends Error {
    constructor() {
        super(
            "The saved report cannot be matched to its original execution. Open the current Plan and prepare new execution evidence.",
        );
    }
}

export interface WorkflowAttempt extends HostValidationAttempt {
    readonly state: Readonly<ActiveExecutionWorkflow>;
    release(): Promise<void>;
    readProgress(options?: Pick<ReadWorkflowProgressOptions, "confirmDelivery">): Promise<WorkflowProgress>;
    acceptCompletion(report: ImplementationCompletion): Promise<PlanImplementationResult>;
}

export function bindAttempt(
    state: ActiveExecutionWorkflow,
    hostedSession?: ImplementationCompletionHost,
): WorkflowAttempt {
    const execution = structuredClone(state);
    const {
        project,
        executionId,
        triageMeta: { planId },
    } = execution;
    if (!project || !planId || !executionId) throw new SavedExecutionOriginError();
    const { plans } = openPlanStore(project);
    async function withWriter<T>(operation: (current: ActiveExecutionWorkflow) => Promise<T>) {
        const writer = execution.writer ?? (await plans.lock(planId!, "execution continuation"));
        try {
            const current = await plans.checkWriter(writer);
            if (current.id !== planId || current.state.executionId !== executionId)
                throw new WorkflowAttemptChangedError();
            return await operation({ ...execution, planName: current.name, writer });
        } finally {
            if (!execution.writer) await plans.unlock(writer).catch(() => {});
        }
    }
    const host = async (current: ActiveExecutionWorkflow) => {
        const { createHostValidationAttempt } = await import("./host-turn.ts");
        return createHostValidationAttempt(current);
    };
    return {
        get state() {
            return structuredClone(execution);
        },
        async release() {
            if (execution.writer) {
                await plans.unlock(execution.writer);
                execution.writer = undefined;
            }
        },
        async readProgress(options) {
            const progress = await readProjectWorkflowProgress(await readWorkflowSource(project, planId), {
                ...options,
                attemptId: executionId,
            });
            if (!progress || progress.planId !== planId) throw new WorkflowAttemptChangedError();
            return progress;
        },
        acceptCompletion: (report) =>
            withWriter((executionContext) =>
                finalizePlanImplementation({ ...report, executionContext, hostedSession }),
            ),
        async advanceHostValidation(options) {
            assertHostValidationLive(options?.signal);
            return await withWriter(async (current) => (await host(current)).advanceHostValidation(options));
        },
        async continueHostValidation(report, options) {
            assertHostValidationLive(options?.signal);
            return await withWriter(async (current) => (await host(current)).continueHostValidation(report, options));
        },
        async answerInteraction(answer, options) {
            assertHostValidationLive(options?.signal);
            return await withWriter(async (current) => (await host(current)).answerInteraction(answer, options));
        },
        async preflightHostValidation(response, options) {
            assertHostValidationLive(options?.signal);
            await withWriter(async (current) => (await host(current)).preflightHostValidation(response, options));
        },
        async readHostRepairDiff(identity) {
            return await withWriter(async (current) => (await host(current)).readHostRepairDiff(identity));
        },
    };
}

export async function resumeAttempt(
    source: WorkflowSource,
    options: HostedResumeAttemptOptions,
    savedWriter?: PlanWriter,
): Promise<WorkflowAttempt> {
    if (Object.hasOwn(options, "attemptId") && !options.attemptId) throw new SavedExecutionOriginError();
    const { project, plan, attemptId } = source;
    if (!attemptId || (options.attemptId && options.attemptId !== attemptId)) throw new WorkflowAttemptChangedError();
    const triageMeta = planTriage(plan);
    const settled = plan.state.status === PlanStatuses.VERIFIED || plan.state.status === PlanStatuses.USER_VERIFIED;
    const checkpoint = readValidationCheckpoint(plan);
    const acceptedRepair = checkpoint?.step === "publish" && checkpoint.publicationRepair?.commit;
    const evidence = settled || acceptedRepair ? {} : await executionLocation(project, plan);
    return bindAttempt(
        {
            ...evidence,
            project,
            writer: savedWriter,
            executionId: attemptId,
            planName: plan.name,
            projectRoot: project.root,
            triageMeta,
            executionAgent: executionRoles.planPolicyOwner(triageMeta),
        },
        options.hostedSession,
    );
}

export function resumeSavedAttempt(
    source: WorkflowSource,
    options: SavedResumeAttemptOptions,
): Promise<WorkflowAttempt> {
    const { workflow, hostedSession } = options;
    if (
        !workflow?.executionId ||
        workflow.triageMeta.planId !== source.plan.id ||
        (workflow.project && workflow.project.id !== source.project.id)
    )
        throw new SavedExecutionOriginError();
    return resumeAttempt(source, { attemptId: workflow.executionId, hostedSession }, workflow.writer);
}

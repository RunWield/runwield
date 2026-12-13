import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutPlanAccess, PlanAccessMismatchError, type PlanAccess } from "@runwield/plans/checkout-access";
import { readLegacyActiveCheckoutWorktree, readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { projects } from "@runwield/projects";
import { plans } from "@runwield/plans";
import { executionRoles } from "./execution-roles.ts";
import {
    finalizePlanImplementation,
    type ImplementationCompletionHost,
    type PlanImplementationResult,
} from "./implementation-checkpoint.ts";
import { recordedExecutionAttemptId, type ActiveExecutionWorkflow } from "./state.ts";
import { observeWorkflowAttempt, type WorkflowLocation, type WorkflowSource } from "./workflow-source.ts";
import { assertHostValidationLive, type HostValidationAttempt } from "./host-contract.ts";
import { deliveredWorkflowAttemptId } from "./publication-receipt.ts";
import { WorkflowAttemptChangedError, type ReadWorkflowProgressOptions, type WorkflowProgress } from "./progress.ts";
import type { WorkflowProjectBinding } from "./workflow-project.ts";

/** Carries the implementation report and optional revision checks for the Plan and its body. */
export interface ImplementationCompletion {
    executionReport?: string;
    expectedPlanRevision?: string;
    expectedPlanBodyRevision?: string;
}

/** Identifies the recorded attempt to reopen. */
export interface ResumeAttemptOptions {
    attemptId?: string;
}

export interface HostedResumeAttemptOptions extends ResumeAttemptOptions {
    hostedSession?: ImplementationCompletionHost;
}

/** The saved report's own execution snapshot and any retained approval evidence. */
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

/** Binds completion to the execution context captured when this attempt started or resumed. */
export interface WorkflowAttempt extends HostValidationAttempt {
    /** Read a detached snapshot of the bound execution context. */
    readonly state: Readonly<ActiveExecutionWorkflow>;
    /** Inspect this attempt and refuse evidence belonging to a later attempt. */
    readProgress(options?: Pick<ReadWorkflowProgressOptions, "confirmDelivery">): Promise<WorkflowProgress>;
    /** Checkpoint implementation for this attempt. Replaying a settled completion returns its recorded result. */
    acceptCompletion(report: ImplementationCompletion): Promise<PlanImplementationResult>;
}

interface RetainedAttemptAccess {
    selection: PlanAccess;
    attemptId: string;
}

interface BoundAttemptAccess {
    project?: WorkflowProjectBinding;
    retained?: RetainedAttemptAccess;
}

export function bindAttempt(
    location: WorkflowLocation,
    state: ActiveExecutionWorkflow,
    hostedSession?: ImplementationCompletionHost,
    access: BoundAttemptAccess = {},
): WorkflowAttempt {
    const executionContext = structuredClone(state);
    const { project, retained } = access;
    function execute<Result>(operation: () => Promise<Result>): Promise<Result> {
        const run = () =>
            retained
                ? checkoutPlanAccess.resumeAttempt(
                      location.cwd,
                      retained.selection,
                      retained.attemptId,
                      operation,
                      location.planName,
                  )
                : operation();
        return project ? project.run(run) : run();
    }
    let validation: Promise<HostValidationAttempt> | undefined;
    const hostValidation = () =>
        (validation ??= import("./host-turn.ts").then(({ createHostValidationAttempt }) =>
            createHostValidationAttempt(location, executionContext),
        ));
    return {
        get state() {
            return structuredClone(executionContext);
        },
        async readProgress(options) {
            const { readWorkflowProgress } = await import("./progress.ts");
            const attemptId =
                executionContext.packageAttemptId ??
                executionContext.worktreeId ??
                executionContext.inPlaceAttemptId ??
                (executionContext.nonGitInPlace ? "in-place" : undefined);
            if (!attemptId) throw new WorkflowAttemptChangedError();
            const requested = { ...options, attemptId };
            const planId = location.planId ?? plans.identity.parse(executionContext.triageMeta.planId);
            const progress =
                project && planId
                    ? await project.readProgress(planId, requested)
                    : await readWorkflowProgress({ ...location, planId }, requested);
            if (!progress || (planId && progress.planId !== planId)) throw new WorkflowAttemptChangedError();
            return progress;
        },
        acceptCompletion(report) {
            return execute(() =>
                finalizePlanImplementation({
                    ...report,
                    projectRoot: location.cwd,
                    planName: location.planName,
                    expectedPlanId: location.planId,
                    triageMeta: executionContext.triageMeta,
                    executionContext,
                    hostedSession,
                }),
            );
        },
        async advanceHostValidation(options) {
            assertHostValidationLive(options?.signal);
            return await execute(async () => (await hostValidation()).advanceHostValidation(options));
        },
        async continueHostValidation(report, options) {
            assertHostValidationLive(options?.signal);
            return await execute(async () => (await hostValidation()).continueHostValidation(report, options));
        },
        async answerInteraction(answer, options) {
            assertHostValidationLive(options?.signal);
            return await execute(async () => (await hostValidation()).answerInteraction(answer, options));
        },
        async preflightHostValidation(response, options) {
            return await execute(async () => (await hostValidation()).preflightHostValidation(response, options));
        },
        async readHostRepairDiff(identity) {
            return await execute(async () => (await hostValidation()).readHostRepairDiff(identity));
        },
    };
}

export async function resumeAttempt(
    location: WorkflowLocation,
    options: HostedResumeAttemptOptions,
    source?: WorkflowSource,
    project?: WorkflowProjectBinding,
): Promise<WorkflowAttempt> {
    const { cwd, planName, planId } = location;
    if (Object.hasOwn(options, "attemptId") && !options.attemptId) throw new SavedExecutionOriginError();
    if (source || !checkoutPlanAccess.capture()) {
        const selection = await checkoutPlanAccess.select(cwd, planName, planId);
        if (selection) {
            const retained = source?.retainedAttempt && { selection, attemptId: source.retainedAttempt.id };
            const run = () => resumeSelectedAttempt(location, options, source, { project, retained });
            return source?.localReservationId
                ? await checkoutPlanAccess.resumeAttempt(cwd, selection, source.localReservationId, run, planName)
                : await checkoutPlanAccess.withExecution(cwd, planName, run, planId);
        }
    }
    return await checkoutPlanAccess.withExecution(
        cwd,
        planName,
        () => resumeSelectedAttempt(location, options, source, { project }),
        planId,
    );
}

export async function resumeSavedAttempt(
    location: WorkflowLocation,
    { workflow, reviewOperationId, reviewAttemptId, hostedSession }: SavedResumeAttemptOptions,
    source?: WorkflowSource,
    project?: WorkflowProjectBinding,
): Promise<WorkflowAttempt> {
    if (
        !workflow ||
        workflow.planName !== location.planName ||
        (location.planId && workflow.triageMeta.planId && workflow.triageMeta.planId !== location.planId)
    )
        throw new SavedExecutionOriginError();
    const attemptId = recordedExecutionAttemptId(workflow);
    if (workflow.packageSelection) {
        if (!attemptId) throw new SavedExecutionOriginError();
        const { cwd, planName } = location;
        const selection = workflow.packageSelection;
        const access = { project, retained: { selection, attemptId } };
        return await checkoutPlanAccess.resumeAttempt(
            cwd,
            selection,
            attemptId,
            () => resumeSelectedAttempt(location, { attemptId, hostedSession }, source, access),
            planName,
        );
    }
    if (attemptId) return await resumeAttempt(location, { attemptId, hostedSession }, source, project);
    if (!reviewOperationId || (!workflow.nonGitInPlace && workflow.executionMode !== "non_git_in_place"))
        throw new SavedExecutionOriginError();
    const attrs = source?.attrs ?? (await checkoutPlanDocuments.open(location.cwd).load(location.planName))?.attrs;
    const proof = attrs?.retainedReviewExecution;
    if (
        attrs?.executionMode !== "non_git_in_place" ||
        proof?.reviewOperationId !== reviewOperationId ||
        (reviewAttemptId && proof.attemptId !== reviewAttemptId)
    )
        throw new SavedExecutionOriginError();
    return await resumeAttempt(location, { attemptId: proof.attemptId, hostedSession }, source, project);
}

async function resumeSelectedAttempt(
    location: WorkflowLocation,
    { attemptId, hostedSession }: HostedResumeAttemptOptions,
    source: WorkflowSource | undefined,
    access: BoundAttemptAccess,
): Promise<WorkflowAttempt> {
    const { cwd, planName, planId } = location;
    const projectRoot = projects.checkout.primaryRoot(cwd);
    const original = await checkoutPlanAccess.readImportedExecutionAttempt(planName);
    const entry =
        original ??
        (source
            ? await observeWorkflowAttempt(source, Boolean(attemptId))
            : attemptId
              ? await readCheckoutWorktree(projectRoot, attemptId)
              : await readLegacyActiveCheckoutWorktree(projectRoot, planName));
    if (
        entry &&
        ((!source && entry.planName !== planName) ||
            (planId && entry.planId !== planId) ||
            (attemptId && entry.id !== attemptId) ||
            entry.status === "planning" ||
            entry.status === "abandoned")
    ) {
        throw new WorkflowAttemptChangedError();
    }
    const executionCwd = entry?.path ?? projectRoot;
    const loadPlan = () => checkoutPlanDocuments.open(executionCwd).load(planName);
    const attrs = original ? (await loadPlan())?.attrs : (source?.attrs ?? (await loadPlan())?.attrs);
    if (planId && attrs?.planId && attrs.planId !== planId)
        throw new PlanAccessMismatchError("Workflow belongs to a different Plan.");
    const deliveredAttemptId = attrs && deliveredWorkflowAttemptId(attrs, source?.deliveredAttemptId);
    const delivered = !entry && deliveredAttemptId && (!attemptId || deliveredAttemptId === attemptId);
    const retained =
        checkoutPlanAccess.hasCanonicalAccess() && !delivered
            ? await checkoutPlanAccess.captureExecutionContext(planName)
            : undefined;
    if (attemptId && retained && retained.packageAttemptId !== attemptId) throw new WorkflowAttemptChangedError();
    if (entry && retained && entry.id !== retained.packageAttemptId) throw new WorkflowAttemptChangedError();
    const inPlaceAttemptId =
        attrs?.executionMode === "non_git_in_place"
            ? (attrs.inPlaceAttemptId ?? attrs.retainedReviewExecution?.attemptId)
            : undefined;
    if (
        !entry &&
        !delivered &&
        (attrs?.executionMode !== "non_git_in_place" || (attemptId && !retained && attemptId !== inPlaceAttemptId))
    ) {
        const detail = `Cannot complete ${planName}: durable execution context is missing.`;
        if (attemptId && (inPlaceAttemptId || deliveredAttemptId)) throw new PlanAccessMismatchError(detail);
        throw new Error(detail);
    }

    const triageMeta = attrs ?? (entry?.planId ? { planId: entry.planId } : {});
    return bindAttempt(
        location,
        {
            planName,
            projectRoot,
            executionCwd,
            triageMeta,
            executionAgent: executionRoles.planPolicyOwner(triageMeta),
            ...retained,
            ...(entry
                ? {
                      executionMode: "worktree" as const,
                      baselineTree: entry.executionBaselineTree || entry.baseTree,
                      worktreeId: entry.id,
                      worktreeBranch: entry.branch,
                      worktreeBaseBranch: entry.baseBranch,
                      worktreeBaseRef: entry.baseRef,
                      worktreeBaseCommit: entry.baseCommit,
                  }
                : delivered && attrs?.deliveryEvidence?.mode !== "non_git_in_place"
                  ? { executionMode: "worktree" as const, worktreeId: deliveredAttemptId }
                  : {
                        executionMode: "non_git_in_place" as const,
                        nonGitInPlace: true,
                        packageAttemptId: retained?.packageAttemptId ?? deliveredAttemptId,
                        ...(!retained && inPlaceAttemptId && { inPlaceAttemptId }),
                    }),
        },
        hostedSession,
        retained && original
            ? { ...access, retained: { selection: retained.packageSelection, attemptId: retained.packageAttemptId } }
            : access,
    );
}

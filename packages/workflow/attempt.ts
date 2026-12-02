import {
    capturePlanAccess,
    capturePlanExecutionContext,
    hasCanonicalPlanAccess,
    planDocumentsForCheckout,
    resumePlanAttempt,
    selectPlanAccess,
    withPlanAccess,
    type PlanAccess,
} from "../../src/plan-store/index.ts";
import { readLegacyActiveCheckoutWorktree, readCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { projects } from "@runwield/projects";
import { plans } from "@runwield/plans";
import { resolveExecutionOwner } from "../../src/shared/workflow/execution-collaboration.ts";
import {
    finalizePlanImplementation,
    type ImplementationCompletionHost,
    type PlanImplementationResult,
} from "./implementation-checkpoint.ts";
import type { ActiveExecutionWorkflow } from "./state.ts";
import { observeWorkflowAttempt, type WorkflowLocation, type WorkflowSource } from "./workflow-source.ts";
import type { HostValidationAttempt } from "./host-contract.ts";
import { deliveredWorkflowAttemptId } from "./publication-receipt.ts";
import type { ReadWorkflowProgressOptions, WorkflowProgress } from "./progress.ts";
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
                ? resumePlanAttempt(location.cwd, retained.selection, retained.attemptId, operation, location.planName)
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
            const { readWorkflowProgress, WorkflowAttemptChangedError } = await import("./progress.ts");
            const attemptId =
                executionContext.packageAttemptId ??
                executionContext.worktreeId ??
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
            return await execute(async () => (await hostValidation()).advanceHostValidation(options));
        },
        async continueHostValidation(report, options) {
            return await execute(async () => (await hostValidation()).continueHostValidation(report, options));
        },
        async answerInteraction(answer, options) {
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
    if (source || !capturePlanAccess()) {
        const selection = await selectPlanAccess(cwd, planName, planId);
        if (selection) {
            const retained = source?.retainedAttempt && { selection, attemptId: source.retainedAttempt.id };
            return await withPlanAccess(
                cwd,
                selection,
                () => resumeSelectedAttempt(location, options, source, { project, retained }),
                planName,
            );
        }
    }
    return await resumeSelectedAttempt(location, options, source, { project });
}

async function resumeSelectedAttempt(
    location: WorkflowLocation,
    { attemptId, hostedSession }: HostedResumeAttemptOptions,
    source: WorkflowSource | undefined,
    access: BoundAttemptAccess,
): Promise<WorkflowAttempt> {
    const { cwd, planName, planId } = location;
    const projectRoot = projects.checkout.primaryRoot(cwd);
    const entry = source
        ? await observeWorkflowAttempt(source)
        : attemptId
          ? await readCheckoutWorktree(projectRoot, attemptId)
          : await readLegacyActiveCheckoutWorktree(projectRoot, planName);
    if (
        entry &&
        ((!source && entry.planName !== planName) ||
            (planId && entry.planId !== planId) ||
            (attemptId && entry.id !== attemptId) ||
            entry.status === "planning" ||
            entry.status === "abandoned")
    ) {
        throw new Error("The recorded execution attempt changed.");
    }
    const executionCwd = entry?.path ?? projectRoot;
    const loadPlan = () => planDocumentsForCheckout(executionCwd).load(planName);
    const attrs = source?.attrs ?? (entry ? await loadPlan().catch(() => null) : await loadPlan())?.attrs;
    if (planId && attrs?.planId && attrs.planId !== planId) throw new Error("Workflow belongs to a different Plan.");
    const deliveredAttemptId = attrs && deliveredWorkflowAttemptId(attrs, source?.deliveredAttemptId);
    const delivered = !entry && deliveredAttemptId && (!attemptId || deliveredAttemptId === attemptId);
    const retained = hasCanonicalPlanAccess() && !delivered ? await capturePlanExecutionContext(planName) : undefined;
    if (attemptId && retained && retained.packageAttemptId !== attemptId)
        throw new Error("The recorded execution attempt changed.");
    if (entry && retained && entry.id !== retained.packageAttemptId)
        throw new Error("The recorded execution attempt changed.");
    if (!entry && !delivered && (attrs?.executionMode !== "non_git_in_place" || (attemptId && !retained))) {
        throw new Error(`Cannot complete ${planName}: durable execution context is missing.`);
    }

    const triageMeta = attrs ?? (entry?.planId ? { planId: entry.planId } : {});
    return bindAttempt(
        location,
        {
            planName,
            projectRoot,
            executionCwd,
            triageMeta,
            executionAgent: resolveExecutionOwner(triageMeta),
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
                    }),
        },
        hostedSession,
        access,
    );
}

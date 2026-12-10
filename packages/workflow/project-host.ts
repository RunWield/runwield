import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { plans, type PlanId } from "@runwield/plans";
import type { ProjectPlanStoreOptions } from "@runwield/plans/store";
import { projects, type ProjectId } from "@runwield/projects";
import { workflowActivityRoots } from "@runwield/plans/workflow-observations";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { readWorkflowActivity } from "./activity.ts";
import type { ExecutionStartOptions } from "./execution-start.ts";
import type { ImplementationCompletionHost } from "./implementation-checkpoint.ts";
import { observeWorkflowAttempt, readWorkflowSource, inspectExecutionCheckout } from "./workflow-source.ts";
import type { ProjectWorkflows, StartWorkflowOptions, Workflow, WorkflowPreparation } from "./index.ts";
import type { HostedResumeAttemptOptions, WorkflowAttempt } from "./attempt.ts";
import { WorkflowProjectBinding } from "./workflow-project.ts";

type HostedStartWorkflowOptions = StartWorkflowOptions &
    SavedStartApproval &
    (SessionStartBinding | { hostedSession?: never; executionHost?: never });

interface SavedStartApproval {
    reviewOperationId?: string;
    sequenceReview?: ExecutionStartOptions["sequenceReview"];
    expectedControllerEvidence?: string;
}

interface SessionStartBinding {
    hostedSession: ImplementationCompletionHost;
    executionHost: NonNullable<ExecutionStartOptions["host"]>;
}

export interface HostWorkflow extends Workflow {
    startOrResume(options?: HostedStartWorkflowOptions): Promise<WorkflowAttempt>;
    resumeAttempt(options?: HostedResumeAttemptOptions): Promise<WorkflowAttempt>;
}

interface HostProjectWorkflows extends ProjectWorkflows {
    forPlan(planId: PlanId): HostWorkflow;
}

function assertPlanId(planId: PlanId): void {
    if (!plans.identity.isValid(planId)) throw new Error("Invalid workflow Plan ID.");
}

/** Open a Project's workflows using its current registration or an already admitted owner. */
export function openHostProjectWorkflows(
    projectId: ProjectId,
    options: ProjectPlanStoreOptions = {},
): HostProjectWorkflows {
    const project = new WorkflowProjectBinding(projectId, options);
    return {
        forPlan(planId) {
            assertPlanId(planId);
            return {
                reconcilePreparation: () =>
                    project.run(async (cwd): Promise<WorkflowPreparation> => {
                        const source = await readWorkflowSource(cwd, planId);
                        if (!source?.attrs) return { admission: "unavailable" };
                        const {
                            attrs: { status },
                            registryRoot,
                        } = source;
                        if (status === "approved" || status === "ready_for_work") return { status, admission: "ready" };
                        if (status !== "in_progress") return { status, admission: "unavailable" };
                        const attempt = await observeWorkflowAttempt(source);
                        const inPlace =
                            source.attrs.executionMode === "non_git_in_place" &&
                            Boolean(
                                registryRoot &&
                                workflowExecutionPreferences.hasNonGitConsent(registryRoot, "featurePlan"),
                            );
                        return {
                            status,
                            admission: attempt?.status === "active" || inPlace ? "resume" : "unavailable",
                        };
                    }),
                async startOrResume(options = {}) {
                    options.executionHost?.assertLive();
                    return await project.run(async (cwd) => {
                        const source = await readWorkflowSource(cwd, planId);
                        if (!source) throw new Error(`Plan not found: ${planId}`);
                        const recorded = await observeWorkflowAttempt(source);
                        const owner = projects.checkout.inspect(cwd);
                        const projectCheckout = owner.kind === "existing" ? owner.identity : projects.home.current();
                        const hasRecordedExecution =
                            recorded || (source.attemptId && source.attrs?.worktreeStatus !== "abandoned");
                        if (hasRecordedExecution && !source.registryRoot)
                            throw new Error("The recorded execution checkout is unavailable to this host.");
                        const checkoutPath = hasRecordedExecution ? source.registryRoot : options.executionCheckout;
                        if (!checkoutPath) throw new Error("Starting execution requires the host's admitted checkout.");
                        const checkout = inspectExecutionCheckout(checkoutPath, projectId, projectCheckout);
                        const { startActiveExecutionWorkflow } = await import("./execution-start.ts");
                        options.executionHost?.assertLive();
                        const selection = await checkoutPlanAccess.select(
                            checkout.cwd,
                            source.location.planName,
                            planId,
                            projectId,
                        );
                        const start = () =>
                            startActiveExecutionWorkflow({
                                packageSelection: selection,
                                host: options.executionHost,
                                expectedRevision: options.expectedRevision,
                                reviewOperationId: options.reviewOperationId,
                                sequenceReview: options.sequenceReview,
                                expectedControllerEvidence: options.expectedControllerEvidence,
                                collaborationStyle: options.collaborationStyle,
                                collaborationRecommendation: options.collaborationRecommendation,
                                cwd: checkout.cwd,
                                planName: source.location.planName,
                                expectedPlanId: planId,
                            });
                        const state =
                            source.localReservationId && selection && hasRecordedExecution
                                ? await checkoutPlanAccess.resumeAttempt(
                                      checkout.cwd,
                                      selection,
                                      source.localReservationId,
                                      start,
                                      source.location.planName,
                                  )
                                : await start();
                        const { bindAttempt } = await import("./attempt.ts");
                        const retained =
                            source.retainedAttempt && selection
                                ? { selection, attemptId: source.retainedAttempt.id }
                                : undefined;
                        return bindAttempt(
                            { ...source.location, cwd: checkout.checkoutRoot },
                            state,
                            options.hostedSession,
                            { project, retained },
                        );
                    });
                },
                resumeAttempt: (options = {}) =>
                    project.run(async (cwd) => {
                        const source = await readWorkflowSource(cwd, planId);
                        if (!source) throw new Error(`Plan not found: ${planId}`);
                        if (!source.registryRoot)
                            throw new Error("The recorded execution checkout is unavailable to this host.");
                        const { resumeAttempt } = await import("./attempt.ts");
                        return await resumeAttempt(source.location, options, source, project);
                    }),
                resumeSavedAttempt: (options) =>
                    project.run(async (cwd) => {
                        const source = await readWorkflowSource(cwd, planId);
                        if (!source?.registryRoot)
                            throw new Error("The recorded execution checkout is unavailable to this host.");
                        const { resumeSavedAttempt } = await import("./attempt.ts");
                        return await resumeSavedAttempt(source.location, options, source, project);
                    }),
                readProgress: (options) => project.readProgress(planId, options),
            };
        },
        readActivity: (planIds) => {
            planIds.forEach(assertPlanId);
            return project.run(async (cwd) => {
                const roots = await workflowActivityRoots(cwd, planIds);
                const snapshots = await Promise.all([...roots].map(([root, ids]) => readWorkflowActivity(root, ids)));
                return new Map(snapshots.flatMap((snapshot) => [...snapshot]));
            });
        },
    };
}

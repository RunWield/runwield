import { PlanStatuses } from "@runwield/plan-lifecycle";
import { parseProjectId, projects, type Project, type ProjectId } from "@runwield/projects";
import type { ExecutionStartOptions } from "./execution-start.ts";
import type { ImplementationCompletionHost } from "./implementation-checkpoint.ts";
import { executionLocation, readWorkflowSource } from "./workflow-source.ts";
import type { ProjectWorkflows, StartWorkflowOptions, Workflow, WorkflowPreparation } from "./index.ts";
import type { HostedResumeAttemptOptions, WorkflowAttempt } from "./attempt.ts";
import type { WorkflowActivity } from "./activity.ts";
import { readProjectWorkflowProgress } from "./progress.ts";

interface HostedStartWorkflowOptions extends StartWorkflowOptions {
    reviewOperationId?: string;
    writer?: ExecutionStartOptions["writer"];
    hostedSession?: ImplementationCompletionHost;
    executionHost?: ExecutionStartOptions["host"];
}

export interface HostWorkflow extends Workflow {
    startOrResume(options?: HostedStartWorkflowOptions): Promise<WorkflowAttempt>;
    resumeAttempt(options?: HostedResumeAttemptOptions): Promise<WorkflowAttempt>;
}

interface HostProjectWorkflows extends ProjectWorkflows {
    forPlan(planId: string): HostWorkflow;
}

export function openHostProjectWorkflows(projectId: ProjectId, selected?: Project): HostProjectWorkflows {
    if (!parseProjectId(projectId) || (selected && selected.id !== projectId))
        throw new Error("Invalid Workflow Project ID.");
    async function project() {
        const current = selected ?? (await projects.byId(projectId));
        if (!current) throw new Error(`Project not found: ${projectId}`);
        return current;
    }
    return {
        forPlan(planId) {
            async function readSource() {
                const source = await readWorkflowSource(await project(), planId);
                return source?.plan.id === planId ? source : undefined;
            }
            async function requireSource() {
                const source = await readSource();
                if (!source) throw new Error(`Plan not found: ${planId}`);
                return source;
            }
            return {
                async reconcilePreparation(): Promise<WorkflowPreparation> {
                    const source = await readSource();
                    if (!source) return { admission: "unavailable" };
                    const { plan } = source;
                    const { status, heldFromStatus } = plan.state;
                    const runnable = status === PlanStatuses.ON_HOLD ? heldFromStatus : status;
                    if (plan.archived || plan.type !== "change" || !plan.state.approvedHash)
                        return { status, admission: "unavailable" };
                    if (
                        runnable === PlanStatuses.APPROVED ||
                        runnable === PlanStatuses.READY_FOR_WORK ||
                        (runnable === PlanStatuses.FAILED && !source.attemptId)
                    )
                        return { status, admission: "ready" };
                    if (runnable === PlanStatuses.IN_PROGRESS || runnable === PlanStatuses.FAILED) {
                        const location = await executionLocation(source.project, plan).catch(() => undefined);
                        if (location) return { status, admission: "resume" };
                    }
                    return { status, admission: "unavailable" };
                },
                async startOrResume(options = {}) {
                    options.executionHost?.assertLive();
                    const source = await requireSource();
                    const checkout = options.executionCheckout ?? source.project.root;
                    const bound = projects.inspect(checkout);
                    if (bound?.id !== projectId)
                        throw new Error("The execution checkout belongs to a different Project.");
                    const { startActiveExecutionWorkflow } = await import("./execution-start.ts");
                    const state = await startActiveExecutionWorkflow({
                        project: bound,
                        planId,
                        expectedRevision: options.expectedRevision,
                        signal: options.signal,
                        retryAfterRepair: options.retryAfterRepair,
                        repairLocalCommandBaseline: options.repairLocalCommandBaseline,
                        reviewOperationId: options.reviewOperationId,
                        collaborationStyle: options.collaborationStyle,
                        collaborationRecommendation: options.collaborationRecommendation,
                        writer: options.writer,
                        host: options.executionHost,
                    });
                    const { bindAttempt } = await import("./attempt.ts");
                    return bindAttempt(state, options.hostedSession);
                },
                async resumeAttempt(options = {}) {
                    const { resumeAttempt } = await import("./attempt.ts");
                    return resumeAttempt(await requireSource(), options);
                },
                async resumeSavedAttempt(options) {
                    const { resumeSavedAttempt } = await import("./attempt.ts");
                    return resumeSavedAttempt(await requireSource(), options);
                },
                async readProgress(options) {
                    return readProjectWorkflowProgress(await readSource(), options);
                },
            };
        },
        async readActivity(planIds) {
            const current = await project();
            const activity = new Map<string, WorkflowActivity>();
            for (const planId of new Set(planIds)) {
                const source = await readWorkflowSource(current, planId);
                if (source?.plan.id === planId && source.attemptId)
                    activity.set(planId, { attemptId: source.attemptId, status: source.plan.state.status });
            }
            return activity;
        },
    };
}

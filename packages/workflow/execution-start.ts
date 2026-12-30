import { PlanStatuses } from "@runwield/plan-lifecycle";
import { openPlanStore, planRevision, type PlanWriter } from "@runwield/plan-store";
import { projectGit, projects, type Project } from "@runwield/projects";
import { captureForegroundProcess, isMissingExecutableError } from "@runwield/resources/process";
import { executionGit } from "./execution-git.ts";
import { executionRoles } from "./execution-roles.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { SetupMovedHistory, SetupRejected, workflowExecutionSetup } from "./execution-setup.ts";
import type { ExecutionPreparationHost } from "./host-contract.ts";
import { planTriage, type ActiveExecutionWorkflow } from "./state.ts";
import { executionLocation } from "./workflow-source.ts";
import { ensurePlanBranch, repositoryDefaultBranch } from "./plan-branch.ts";
import { readTargetTip, refreshPlanningCheckout } from "./checkout-refresh.ts";
import { changedPlanAccepted, changedPlanPrompt, confirmChangedPlan } from "./plan-changed-text.ts";
import { planTakeoverPrompt, takeoverConfirmed } from "./plan-takeover.ts";
import { resolveExecutionDelivery } from "./plan-target.ts";

export interface ExecutionStartOptions {
    signal?: AbortSignal;
    cwd?: string;
    project?: Project;
    planId?: string;
    planName?: string;
    expectedRevision?: string;
    writer?: PlanWriter;
    existingExecution?: ActiveExecutionWorkflow | null;
    host?: ExecutionPreparationHost;
    reviewOperationId?: string;
    collaborationStyle?: "autonomous" | "pair";
    collaborationRecommendation?: "autonomous" | "pair";
    now?: () => number;
    retryAfterRepair?: boolean;
    repairLocalCommandBaseline?: string | null;
}

type Plans = ReturnType<typeof openPlanStore>["plans"];

async function confirm(host: ExecutionPreparationHost | undefined, prompt: string, label: string) {
    const response = await host?.requestInteraction({
        type: "select",
        prompt,
        options: [
            { value: "proceed", label },
            { value: "cancel", label: "Cancel execution" },
        ],
    });
    host?.assertLive();
    return response?.outcome === "selected" && response.value === "proceed";
}

async function confirmTakeover(host: ExecutionPreparationHost | undefined, planName: string, owner: string) {
    const response = await host?.requestInteraction({ type: "select", ...planTakeoverPrompt(planName, owner) });
    host?.assertLive();
    return response?.outcome === "selected" && takeoverConfirmed(response.value);
}

async function reviewedPlan(plans: Plans, writer: PlanWriter, host?: ExecutionPreparationHost) {
    if (!host) return (await plans.review(writer.id)).plan;
    const plan = await confirmChangedPlan(plans, writer, async (current) => {
        const { prompt, options } = changedPlanPrompt(current.name);
        const response = await host.requestInteraction({
            type: "select",
            prompt: `${prompt}\n\n${current.body}`,
            options,
        });
        host.assertLive();
        return response.outcome === "selected" && changedPlanAccepted(response.value);
    });
    if (!plan) throw new Error("Execution paused for the changed Plan.");
    return plan;
}

async function confirmInPlace(project: Project, host?: ExecutionPreparationHost) {
    if (workflowExecutionPreferences.hasNonGitConsent(project.root, "featurePlan")) return;
    if (
        !(await confirm(
            host,
            "Run this Plan in the current Project files? This execution uses no Git worktree or Git-based review.",
            "Proceed in current files and remember for future Plans",
        ))
    )
        throw new Error("In-place execution requires your confirmation.");
    workflowExecutionPreferences.rememberNonGitConsent(project.root, "featurePlan");
}

async function indexWorktree(path: string, host?: ExecutionPreparationHost) {
    host?.emitStatus("Indexing the worktree for code search...", "info");
    try {
        const result = await captureForegroundProcess("cymbal", { args: ["index", "."], cwd: path });
        if (!result.success) {
            const details = new TextDecoder().decode(result.stderr).trim();
            host?.emitStatus(`Cymbal index did not complete: ${details || `exit ${result.code}`}.`, "warning");
        }
    } catch (error) {
        if (!(error instanceof Error && isMissingExecutableError(error))) throw error;
        host?.emitStatus("Cymbal index did not run because the executable is unavailable.", "warning");
    }
}

/** Prepare the selected Plan and retain its writer for the active Session. */
export async function startActiveExecutionWorkflow(options: ExecutionStartOptions): Promise<ActiveExecutionWorkflow> {
    const { host } = options;
    host?.assertLive();
    const cwd = options.cwd ?? host?.cwd;
    if (!options.project && !cwd) throw new Error("Execution requires a Project folder.");
    const project = options.project ?? (await projects.open(cwd!));
    const ref = options.planId ?? options.planName;
    if (!ref) throw new Error("Execution requires a Plan.");
    const { plans } = openPlanStore(project);
    const selected = await plans.get(ref);
    if (selected.archived) throw new Error(`Restore the archived Plan ${selected.name} before executing it.`);
    if (selected.type !== "change") throw new Error("Choose a child Plan to execute this PROJECT Plan.");
    const startEligibility = await plans.productEligibility(selected.id, "start");
    if (!startEligibility.eligible) throw new Error(startEligibility.message);
    const existing = options.existingExecution ?? host?.getActiveWorkflow();
    const retained =
        existing?.project?.id === project.id && existing.writer?.id === selected.id ? existing.writer : undefined;
    const writer =
        options.writer ??
        (retained &&
            (await plans.checkWriter(retained).then(
                () => retained,
                (error: Error) => {
                    if (error.message !== "Plan lock lost") throw error;
                    return undefined;
                },
            ))) ??
        (await plans.lock(selected.id, "execution", (owner) => confirmTakeover(host, selected.name, owner)));
    let started = false;
    try {
        const current = await plans.get(writer.id);
        if (current.id !== selected.id) throw new Error("The Plan writer belongs to a different Plan.");
        if (options.expectedRevision && planRevision(current) !== options.expectedRevision)
            throw new Error("Plan revision changed after review. Open the current Plan before starting execution.");
        const plan = await reviewedPlan(plans, writer, host);
        const revision = planRevision(plan);
        await plans.checkStart(writer, revision);
        host?.assertLive();
        const recorded = plan.state.execution;
        let location;
        if (recorded?.mode === "worktree") {
            location = await executionLocation(project, plan);
            if (location.executionMode !== "worktree") throw new Error("The Plan has no worktree execution.");
        } else {
            const delivery = await resolveExecutionDelivery(project, plan);
            if (delivery.kind === "in_place") {
                await confirmInPlace(project, host);
                location = {
                    executionCwd: project.root,
                    executionMode: "non_git_in_place" as const,
                    nonGitInPlace: true,
                };
            } else {
                const baseBranch = delivery.target;
                if (delivery.legacyDefault) await repositoryDefaultBranch(project.root, baseBranch);
                await plans.checkStart(writer, revision);
                const landingBranch =
                    delivery.landingBranch ??
                    (
                        await ensurePlanBranch({
                            projectRoot: project.root,
                            planId: plan.id,
                            planName: plan.name,
                            sourceBranch: baseBranch,
                        })
                    ).branch;
                const existingWorktree = await projectGit.worktree(project, plan.id);
                const planningCheckout = await projectGit.planningCheckoutFor(project, plan.id);
                host?.emitStatus(
                    planningCheckout
                        ? `Updating the planning checkout from ${baseBranch}...`
                        : `${existingWorktree ? "Reusing" : "Creating"} the execution worktree from ${baseBranch}...`,
                    "info",
                );
                // Check pending Project setup against the same target commit that execution will use.
                const targetSnapshot = await readTargetTip(
                    project,
                    baseBranch,
                    `refs/runwield/refresh-target/${plan.id}`,
                );
                const worktree = await projectGit.prepareWorktree(project, plan.id, baseBranch, targetSnapshot.commit);
                if (worktree.branch !== worktree.ownedBranch)
                    throw new Error(
                        `The saved worktree is on ${worktree.branch}. Restore ${worktree.ownedBranch} to continue.`,
                    );
                const localBeforeRefresh =
                    options.retryAfterRepair && options.repairLocalCommandBaseline !== undefined && existingWorktree
                        ? workflowExecutionSetup.readLocalCommand(worktree.path)
                        : undefined;
                const initialTargetCommit = await refreshPlanningCheckout(
                    project,
                    { ...worktree, checkout: planningCheckout },
                    baseBranch,
                    targetSnapshot,
                );
                const { adjustment: setupHookAdjustment } = await workflowExecutionSetup
                    .prepare(worktree.path, {
                        projectRoot: project.root,
                        signal: options.signal,
                        interaction: host?.setupInteraction,
                        targetCommit: targetSnapshot.commit,
                        retryAfterRepair: options.retryAfterRepair,
                        // A target refresh can bring in a repository setting. Only trust a repair edit that survives the refresh.
                        repairLocalCommandBaseline:
                            localBeforeRefresh !== undefined &&
                            localBeforeRefresh === workflowExecutionSetup.readLocalCommand(worktree.path)
                                ? options.repairLocalCommandBaseline
                                : undefined,
                    })
                    .catch(async (error: Error) => {
                        if (
                            (error instanceof SetupRejected || error instanceof SetupMovedHistory) &&
                            plan.state.status === PlanStatuses.APPROVED
                        ) {
                            await plans.checkStart(writer, revision);
                            await plans.advance(writer, { type: "set_status", status: PlanStatuses.READY_FOR_WORK });
                        }
                        throw error;
                    });
                const baseCommit = await executionGit(worktree.path, "rev-parse", "HEAD^{commit}");
                const baselineTree = await executionGit(worktree.path, "rev-parse", "HEAD^{tree}");
                if (!existingWorktree || planningCheckout) await indexWorktree(worktree.path, host);
                await workflowExecutionSetup.complete(worktree.path);
                location = {
                    executionCwd: worktree.path,
                    executionMode: "worktree" as const,
                    worktreeId: worktree.id,
                    worktreeBranch: worktree.branch,
                    worktreeBaseBranch: baseBranch,
                    worktreeBaseRef: `refs/heads/${baseBranch}`,
                    initialTargetCommit,
                    worktreeBaseCommit: baseCommit,
                    landingBranch,
                    baselineTree,
                    setupHookAdjustment,
                };
            }
        }
        host?.assertLive();
        options.signal?.throwIfAborted();
        const active = await plans.start(
            writer,
            revision,
            location.executionMode === "worktree"
                ? {
                      mode: "worktree",
                      baselineTree: location.baselineTree,
                      setupHookAdjustment: location.setupHookAdjustment,
                      baseCommit: location.worktreeBaseCommit,
                      baseBranch: location.worktreeBaseBranch,
                      targetCommit: location.initialTargetCommit,
                      landingBranch: location.landingBranch,
                  }
                : { mode: "non_git_in_place" },
        );
        const triageMeta = planTriage(active);
        const workflow: ActiveExecutionWorkflow = {
            ...location,
            project,
            writer,
            planName: active.name,
            projectRoot: project.root,
            executionId: active.state.executionId,
            executionStarted: true,
            executionAttemptStartedAtMs: (options.now ?? Date.now)(),
            executionAgent: executionRoles.planPolicyOwner(triageMeta),
            triageMeta,
            collaborationStyle: options.collaborationStyle ?? "autonomous",
            collaborationRecommendation:
                options.collaborationRecommendation ?? triageMeta.collaborationRecommendation ?? "autonomous",
            pairCheckpointCount: 0,
        };
        host?.assertLive();
        host?.setWorkflowContext({ planName: active.name, triageMeta });
        host?.recordPlanAssociation({
            planId: active.id,
            planName: active.name,
            purpose: "execution",
            reviewOperationId: options.reviewOperationId,
            reviewAttemptId: active.state.executionId,
        });
        host?.setActiveWorkflow(workflow);
        started = true;
        return workflow;
    } finally {
        if (!started && !retained) await plans.unlock(writer).catch(() => {});
    }
}

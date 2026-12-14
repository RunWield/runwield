import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { stat as fsStat } from "node:fs/promises";
import { captureForegroundProcess } from "@runwield/resources/process";
import { transitionRecovery } from "./transition-recovery.ts";
import {
    readInspectedWorktreeRegistry,
    type WorktreeRegistryEntry,
} from "@runwield/project-runtime/registry-inspection";
import { plans } from "./index.ts";
import { projects } from "@runwield/projects";
import { checkoutPlanningTarget, type PlanningPlanAttributes } from "./planning-target.ts";
import type { LoadedPlan } from "./project-plan-catalog.ts";
import {
    loadPlanningSourceForPreparation,
    loadPlanningTargetForPreparation,
    withPlanningPlanIdentity,
    assertPlanningDocumentAvailable,
    bindPlanningDocument,
    installPlanningDocument,
} from "./planning-source.ts";

import { checkoutPlanAccess } from "./checkout-access.ts";
import { openHostCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { prepareTargetBranchRef, resolveTargetBranchName } from "@runwield/project-runtime/retained-worktree-git";
import { runExecutionPreparationTransition } from "./checkout-transitions.ts";
import { enterProjectRuntime, ProjectRuntimeReadPendingError } from "@runwield/project-runtime/layout";
import { refreshPlanningWorktree } from "./planning-worktree-refresh.ts";

async function planningCheckoutExists(path: string): Promise<boolean> {
    try {
        await fsStat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

type PlanningWorktree = Pick<
    WorktreeRegistryEntry,
    | "id"
    | "path"
    | "branch"
    | "planName"
    | "planId"
    | "status"
    | "baseBranch"
    | "baseRef"
    | "baseCommit"
    | "baseTree"
    | "createdAt"
    | "updatedAt"
>;

interface PlanningPreparationEffect {
    effect: string;
}

export interface PlanningWorktreeResult {
    entry: PlanningWorktree;
    plan: LoadedPlan;
    reused: boolean;
}

export async function preparePlanningWorktreeForPlan(
    cwd: string,
    planName: string,
    planAttrs: PlanningPlanAttributes,
): Promise<PlanningWorktreeResult> {
    for (;;) {
        try {
            const { entry, plan, reused } = await preparePlanningWorktreeForPlanEntered(cwd, planName, planAttrs);
            return {
                entry: {
                    id: entry.id,
                    path: entry.path,
                    branch: entry.branch,
                    planName: entry.planName,
                    planId: entry.planId,
                    status: entry.status,
                    baseBranch: entry.baseBranch,
                    baseRef: entry.baseRef,
                    baseCommit: entry.baseCommit,
                    baseTree: entry.baseTree,
                    createdAt: entry.createdAt,
                    updatedAt: entry.updatedAt,
                },
                plan,
                reused,
            };
        } catch (error) {
            if (!(error instanceof ProjectRuntimeReadPendingError)) throw error;
            // A concurrent admission can briefly hold the migration lock after our
            // entry returns. The action, unlike a browser read, owns recovery.
            await enterProjectRuntime(cwd);
        }
    }
}

async function preparePlanningWorktreeForPlanEntered(
    cwd: string,
    planName: string,
    planAttrs: PlanningPlanAttributes,
): Promise<PlanningWorktreeResult> {
    const projectRoot = projects.checkout.primaryRoot(cwd);
    const canonicalPlan = checkoutPlanAccess.hasCanonicalAccess();
    const optsOutOfEpicTarget = planAttrs.inheritEpicTargetBranch === false;
    await enterProjectRuntime(projectRoot);
    const planId = plans.identity.parse(planAttrs.planId);
    if (!planId)
        return await withPlanningPlanIdentity(cwd, planName, planAttrs, (stablePlanId) =>
            preparePlanningWorktreeForPlan(cwd, planName, { ...planAttrs, planId: stablePlanId }),
        );

    const worktrees = await openHostCheckoutWorktrees(projectRoot);
    let existing: PlanningWorktree | undefined = readInspectedWorktreeRegistry(await worktrees.inspect()).find(
        (entry) => entry.planId === planId && entry.status !== "abandoned",
    );
    const interruptedAttempt =
        existing?.status === "planning" &&
        (await transitionRecovery.list(projectRoot)).some(
            (record) =>
                record.operation === "execution_preparation" &&
                record.planName === planName &&
                record.beforeFacts?.worktreeRegistry?.some(({ id, entry }) => id === existing?.id && entry === null) &&
                !(record.completedEffects || []).some(
                    ({ effect }: PlanningPreparationEffect) => effect === "execution_prepared",
                ),
        )
            ? existing.id
            : undefined;
    if (existing && !interruptedAttempt) {
        if (!canonicalPlan && (await planningCheckoutExists(existing.path))) {
            await assertPlanningDocumentAvailable(projectRoot, existing.id);
        }
        if (existing.planName !== planName) {
            if (existing.status !== "planning") {
                throw new Error(
                    `Planning worktree for ${planName} found a different registered Plan: ${existing.planName}.`,
                );
            }
            const target = await checkoutPlanningTarget.prepareSnapshot(
                projectRoot,
                checkoutPlanningTarget.branchForPlan(planAttrs),
            );
            const targetPlan = canonicalPlan
                ? await checkoutPlanDocuments.open(projectRoot).load(planName)
                : await loadPlanningTargetForPreparation(
                      cwd,
                      planName,
                      target.baseBranch,
                      target.baseRef,
                      optsOutOfEpicTarget,
                  );
            if (!targetPlan || targetPlan.attrs.planId !== planId || existing.baseBranch !== target.baseBranch) {
                throw new Error(`Target Plan ${planName} does not match the saved planning identity.`);
            }
            existing = await refreshPlanningWorktree(projectRoot, existing, target.baseRef, target.targetRef);
            const renamed = await checkoutPlanDocuments.open(existing.path).load(planName);
            if (!renamed || renamed.attrs.planId !== planId) {
                throw new Error(`Refreshed planning worktree is missing ${planName}. Your saved work is preserved.`);
            }
            existing = await worktrees.forAttempt(existing.id).syncPlanning({
                kind: "rename",
                planId,
                expectedName: existing.planName,
                nextName: planName,
            });
        }
        if (await planningCheckoutExists(existing.path)) {
            const plan = await checkoutPlanDocuments.open(existing.path).load(planName);
            if (!plan) throw new Error(`Registered worktree is missing its Plan: ${existing.path}`);
            if (plan.attrs.planId !== planId) {
                throw new Error(`Registered worktree contains a different Plan ID. Your files were not changed.`);
            }
            if (existing.status !== "planning") return { entry: existing, plan, reused: true };
            const target = await checkoutPlanningTarget.prepareSnapshot(
                projectRoot,
                checkoutPlanningTarget.branchForPlan(planAttrs),
            );
            if (existing.baseBranch !== target.baseBranch) {
                throw new Error(
                    `Planning worktree targets ${existing.baseBranch}, but Plan targets ${target.baseBranch}.`,
                );
            }
            if (!canonicalPlan && target.baseRef !== existing.baseCommit) {
                const targetPlan = await loadPlanningTargetForPreparation(
                    cwd,
                    planName,
                    target.baseBranch,
                    target.baseRef,
                    optsOutOfEpicTarget,
                );
                if (!targetPlan || (targetPlan.attrs.planId && targetPlan.attrs.planId !== planId)) {
                    throw new Error(
                        `Target Plan ${planName} is missing or has a different Plan ID. Your files were not changed.`,
                    );
                }
            }
            const entry = await refreshPlanningWorktree(projectRoot, existing, target.baseRef, target.targetRef);
            const refreshedPlan = await checkoutPlanDocuments.open(entry.path).load(planName);
            if (!refreshedPlan) throw new Error(`Registered worktree is missing its Plan: ${entry.path}`);
            return { entry, plan: refreshedPlan, reused: true };
        }
    }

    const targetBranch = checkoutPlanningTarget.branchForPlan(planAttrs);
    const branch = await resolveTargetBranchName(projectRoot, targetBranch);
    const interrupted = interruptedAttempt ? existing : undefined;
    if (interrupted && interrupted.baseBranch !== branch)
        throw new Error(`Planning worktree targets ${interrupted.baseBranch}, but Plan targets ${branch}.`);
    if (!interrupted && !(await checkoutPlanningTarget.hasLocalBranch(projectRoot, branch))) {
        await prepareTargetBranchRef(projectRoot, targetBranch);
    }
    const target = interrupted
        ? { baseRef: interrupted.baseCommit, baseBranch: interrupted.baseBranch, targetRef: interrupted.baseRef }
        : await checkoutPlanningTarget.prepareSnapshot(projectRoot, targetBranch);
    const source = canonicalPlan
        ? { plan: await checkoutPlanDocuments.open(projectRoot).load(planName), independent: undefined }
        : await loadPlanningSourceForPreparation(cwd, planName, target.baseBranch, target.baseRef, optsOutOfEpicTarget);
    const targetPlan = source.plan;
    if (!targetPlan) throw new Error(`Plan ${planName} does not exist on target ${target.baseBranch}.`);
    if (targetPlan.attrs.planId && targetPlan.attrs.planId !== planId) {
        throw new Error(`Target Plan ${planName} has a different Plan ID. Your files were not changed.`);
    }
    const attemptId = interruptedAttempt ?? crypto.randomUUID().slice(0, 8);
    const transition = await runExecutionPreparationTransition({
        projectRoot,
        planName,
        planId,
        worktreeId: attemptId,
        targetRef: targetBranch,
        expectedPlanEvent: false,
        resumeInterrupted: Boolean(interruptedAttempt),
        prepare: async ({ markEffect, registerRollback }) => {
            const concurrentExisting = readInspectedWorktreeRegistry(await worktrees.inspect()).find(
                (entry) => entry.planId === planId && entry.status !== "abandoned",
            );
            if (concurrentExisting && concurrentExisting.id !== interruptedAttempt) {
                if (concurrentExisting.planName !== planName) {
                    throw new Error(
                        `Planning worktree for ${planName} found a different registered Plan: ${concurrentExisting.planName}.`,
                    );
                }
                const plan = await checkoutPlanDocuments.open(concurrentExisting.path).load(planName);
                if (!plan) throw new Error(`Registered worktree is missing its Plan: ${concurrentExisting.path}`);
                if (plan.attrs.planId !== planId) {
                    throw new Error(`Registered worktree contains a different Plan ID. Your files were not changed.`);
                }
                return { entry: concurrentExisting, plan, reused: true };
            }
            const attempt = worktrees.forAttempt(attemptId);
            let preparationCommit: string | undefined;
            registerRollback("remove_clean_created_worktree_and_registry_entry", async () => {
                const result = await attempt.cleanup({
                    kind: "preparation_failed",
                    planId,
                    ownedPreparationCommit: preparationCommit,
                });
                if (result.worktree === "blocked") throw new Error(result.details.join("\n"));
            });
            const entry = await attempt.prepare({
                planName,
                planId,
                purpose: "planning",
                targetBranch: target.baseBranch,
                baseRef: target.baseRef,
                targetRef: target.targetRef,
            });
            await markEffect("git_worktree_created", {
                worktreeId: entry.id,
                path: entry.path,
                branch: entry.branch,
                baseCommit: entry.baseCommit,
            });
            await markEffect("worktree_registry_settled", {
                worktreeId: entry.id,
                path: entry.path,
                branch: entry.branch,
                status: entry.status,
            });
            if (canonicalPlan) {
                const plan = await checkoutPlanDocuments.open(projectRoot).load(planName);
                if (!plan || plan.attrs.planId !== planId)
                    throw new Error("Canonical Plan identity changed during planning preparation.");
                return { entry, plan, reused: false };
            }
            const planFile = await installPlanningDocument({
                projectRoot,
                executionCwd: entry.path,
                planName,
                planId,
                baseBranch: target.baseBranch,
                baseRef: entry.baseCommit,
                independent: source.independent,
            });
            if (!["present", "restored", "reconciled"].includes(planFile.kind)) {
                throw new Error(
                    `Cannot prepare planning Plan file ${planFile.relativePath}: ${planFile.reason || planFile.kind}`,
                );
            }
            const status = await captureForegroundProcess("git", {
                cwd: entry.path,
                env: { GIT_NO_LAZY_FETCH: "1" },
                args: ["status", "--porcelain"],
            });
            const stdout = new TextDecoder().decode(status.stdout);
            if (!status.success) {
                const output = new TextDecoder().decode(status.stderr) || stdout;
                throw new Error(`git status --porcelain failed: ${output}`.trim());
            }
            if (stdout.trim()) {
                const preparation = await attempt.checkpoint({
                    phase: "preparation",
                    purpose: "planning",
                    planId,
                    planRelativePath: planFile.relativePath,
                });
                preparationCommit = preparation.commit;
                await markEffect("planning_preparation_checkpoint_settled", {
                    preparationCommit,
                    worktreeId: entry.id,
                });
            }
            const plan = await checkoutPlanDocuments.open(entry.path).load(planName);
            if (!plan) throw new Error(`Planning worktree is missing its Plan after preparation: ${entry.path}`);
            await bindPlanningDocument(projectRoot, planName, planId, entry.id);
            await markEffect("controller_document_worktree_recorded", { worktreeId: entry.id });
            return { entry: (await attempt.read()) ?? entry, plan, reused: false };
        },
        verifyPreparation: (result) => ({
            planName,
            worktreeId: result.entry.id,
            status: result.entry.status,
            documentWorktreeId: result.entry.id,
        }),
    });
    if (transition.status !== "committed") {
        throw new Error(transition.message || `Planning worktree preparation did not commit for ${planName}.`);
    }
    return transition.value;
}

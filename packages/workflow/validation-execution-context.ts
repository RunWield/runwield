/** Resolve the checkout and baseline that Workflow Validation can safely use. */
import { resolve } from "node:path";
import type { PlanFrontMatter } from "@runwield/plans";
import { checkoutExecutionBindings } from "@runwield/plans/checkout-execution";
import { checkoutExecutionDocuments, type ExecutionPlanFileResult } from "@runwield/plans/checkout-execution-documents";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { ensurePlanIdentity } from "@runwield/plans/checkout-plan-identity";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { isPlannedChangeClassification, normalizeExecutionMode, parsePlanFrontMatter } from "@runwield/plans/format";
import { isInValidation } from "@runwield/plans/lifecycle";
import { findExistingProjectPath } from "@runwield/project-runtime/checkout";
import { getWorkflowDiff } from "@runwield/project-runtime/git-snapshot";
import {
    enterProjectRuntime,
    ProjectRuntimeReadPendingError,
    withProjectRuntimeReadScope,
} from "@runwield/project-runtime/layout";
import { restoreRetainedCheckout, type RetainedWorktreeReference } from "@runwield/project-runtime/retained-recovery";
import { describeRegistryAmbiguity } from "@runwield/project-runtime/retained-registry";
import {
    executionWorktreePathExists,
    openHostCheckoutWorktrees,
    readCheckoutWorktree,
    readCheckoutWorktreeForPlan,
    readLegacyActiveCheckoutWorktree,
    requireWorktreePlanId,
} from "@runwield/project-runtime/retained-worktrees";
import { projects } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { hasImplementationDiff, requiresImplementationDiff, type ValidationRecoveryNotice } from "./decisions.ts";
import { workflowMetrics } from "./metrics.ts";
import { resolveReviewTarget, type ReviewTarget } from "./review-target.ts";

const VALIDATION_ELIGIBLE_WORKTREE_STATUSES = new Set(["active", "completed", "validation_failed", "validated"]);

/** Which input supplied candidate facts when saved records did not provide them. */
export type ValidationContextSource = "explicit" | "active_session" | "durable_recovery";

/** Legacy and live execution facts that can supplement the stored Plan and attempt. */
export interface ExecutionContextCandidate {
    /** Plan name associated with these execution facts. */
    planName?: string;
    /** Plan identity saved with the candidate, for reconciliation against the canonical Plan. */
    triageMeta?: Pick<PlanFrontMatter, "planId">;
    executionMode?: "worktree" | "non_git_in_place" | null;
    executionCwd?: string | null;
    /** Git tree from which the implementation can be reviewed. */
    baselineTree?: string | null;
    worktreeId?: string | null;
    worktreeBranch?: string | null;
    worktreeBaseBranch?: string | null;
    worktreeBaseRef?: string | null;
    worktreeBaseCommit?: string | null;
    /** Legacy marker for execution in the Project directory without Git. */
    nonGitInPlace?: boolean;
    /** Legacy alias for the worktree creation commit. */
    baseCommit?: string;
    /** Legacy alias for the worktree base ref. */
    baseRef?: string;
}

interface ValidationCheckoutContext {
    planName: string;
    /** Project checkout from which the host requested validation. */
    projectRoot: string;
    /** Directory in which validation should run. */
    executionCwd: string;
    source: ValidationContextSource;
}

/** Git checkout and comparison range selected for validation. */
export interface ResolvedWorktreeValidationContext extends ValidationCheckoutContext {
    executionMode: "worktree";
    /** Verified review baseline for a planned change. Direct validation can omit this. */
    baselineTree?: string;
    worktreeId?: string;
    worktreeBranch?: string;
    /** Delivery target branch and ref resolved from the latest Plan. */
    worktreeBaseBranch?: string;
    worktreeBaseRef?: string;
    /** Commit and tree retained as evidence of where the attempt started. */
    worktreeBaseCommit?: string;
    worktreeBaseTree?: string;
}

/** In-place validation uses the Project directory without a Git comparison range. */
export interface ResolvedNonGitValidationContext extends ValidationCheckoutContext {
    executionMode: "non_git_in_place";
}

export type ResolvedValidationContext = ResolvedWorktreeValidationContext | ResolvedNonGitValidationContext;

type UnusableExecutionPlanFile = Exclude<ExecutionPlanFileResult["kind"], "present" | "restored" | "reconciled">;

/** Stable reason codes for a failed validation preflight. */
export type ValidationContextBlockReason =
    | "missing_plan"
    | "plan_not_implemented"
    | "plan_name_mismatch"
    | "unknown_execution_mode"
    | "incomplete_worktree_identity"
    | "worktree_registry_ambiguous"
    | "missing_registry_entry"
    | "registry_plan_mismatch"
    | "registry_status_not_validation_eligible"
    | "primary_checkout_is_not_execution_worktree"
    | "worktree_inspection_failed"
    | "worktree_recovery_blocked"
    | "worktree_path_mismatch"
    | "git_common_dir_mismatch"
    | "worktree_branch_mismatch"
    | "invalid_target_branch"
    | "missing_target_branch"
    | "baseline_tree_mismatch"
    | `execution_plan_${UnusableExecutionPlanFile}`;

/** Validation cannot proceed on the available execution evidence. */
export interface BlockedValidationContext {
    kind: "blocked";
    reason: ValidationContextBlockReason;
    /** User-facing description with recovery choices where available. */
    message: string;
}

/** A safe execution location and any repairs made while resolving it. */
export interface ValidationContextResolutionOk {
    kind: "ok";
    context: ResolvedValidationContext;
    /** The resolver found a legacy Plan that lacked the resolved execution mode. */
    persistedLegacyExecutionMode?: boolean;
    /** The missing Plan was restored at this path relative to the execution checkout. */
    restoredPlanFile?: { relativePath: string };
    /** Repairs the host can report before starting validation. */
    selfHealNotices?: ValidationRecoveryNotice[];
}

export type ValidationContextResolution = ValidationContextResolutionOk | BlockedValidationContext;

/** Select a Plan and optionally provide the caller's and active Session's execution facts. */
export interface ResolveValidationExecutionContextOptions {
    projectRoot: string;
    planName: string;
    /** Fallback metadata when the canonical Plan cannot be loaded. */
    triageMeta?: Partial<PlanFrontMatter>;
    /** Explicit attempt facts have priority over a named active workflow. */
    explicitContext?: ExecutionContextCandidate;
    /** Live state supplies candidates without taking precedence over saved evidence. */
    activeWorkflow?: ExecutionContextCandidate | null;
}

interface CandidateSelection {
    source: ValidationContextSource;
    context: ExecutionContextCandidate | null;
}

interface ResolutionMetricOptions {
    cwd: string;
    planName: string;
    reason: ValidationContextSource | ValidationContextBlockReason;
    recovered?: boolean;
    planFileRestored?: boolean;
    worktreeId?: string;
}

type ScalarValue = string | number | boolean | null | undefined;

async function runGit(cwd: string, args: string[]): Promise<string> {
    const command = captureForegroundProcess("git", { cwd, args });
    const output = await command;
    const stdout = new TextDecoder().decode(output.stdout).trim();
    const stderr = new TextDecoder().decode(output.stderr).trim();
    if (output.code !== 0) throw new Error(stderr || stdout || `git ${args.join(" ")} failed`);
    return stdout;
}

type AttachedWorktree = { path: string; head?: string; branch?: string };

async function listAttachedWorktrees(projectRoot: string): Promise<AttachedWorktree[]> {
    const output = await runGit(projectRoot, ["worktree", "list", "--porcelain"]);
    return output
        .trim()
        .split(/\n\n+/)
        .filter(Boolean)
        .map((block) => {
            const fields = new Map(
                block.split("\n").map((line) => {
                    const split = line.indexOf(" ");
                    return split < 0 ? [line, ""] : [line.slice(0, split), line.slice(split + 1)];
                }),
            );
            const branchRef = fields.get("branch");
            return {
                path: fields.get("worktree") || "",
                ...(fields.get("HEAD") ? { head: fields.get("HEAD") } : {}),
                ...(branchRef?.startsWith("refs/heads/") ? { branch: branchRef.slice("refs/heads/".length) } : {}),
            };
        })
        .filter((entry) => entry.path.length > 0);
}

function asString(value: ScalarValue): string | undefined {
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizePlanIdentity(value: ScalarValue): string {
    return String(value || "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}

function planIdentityMatches(left: ScalarValue, right: ScalarValue): boolean {
    const normalizedLeft = normalizePlanIdentity(left);
    const normalizedRight = normalizePlanIdentity(right);
    return normalizedLeft.length > 0 && normalizedLeft === normalizedRight;
}

function blocked(reason: ValidationContextBlockReason, message: string): BlockedValidationContext {
    return { kind: "blocked", reason, message };
}

async function conflictsWithRetainedWorktree(plan: Partial<PlanFrontMatter>, expected: RetainedWorktreeReference) {
    return Boolean(
        (plan.planId && plan.planId !== expected.planId) ||
        (plan.worktreeId && plan.worktreeId !== expected.id) ||
        (plan.worktreeBranch && plan.worktreeBranch !== expected.branch) ||
        (plan.worktreeBaseBranch && plan.worktreeBaseBranch !== expected.baseBranch) ||
        (plan.worktreeBaseCommit && plan.worktreeBaseCommit !== expected.baseCommit) ||
        (plan.worktreePath && (await findExistingProjectPath(plan.worktreePath)) !== expected.path),
    );
}

function selectCandidateContext({
    explicitContext,
    activeWorkflow,
}: Pick<ResolveValidationExecutionContextOptions, "explicitContext" | "activeWorkflow">): CandidateSelection {
    if (explicitContext?.planName) return { source: "explicit", context: explicitContext };
    if (activeWorkflow?.planName) return { source: "active_session", context: activeWorkflow };
    return { source: "durable_recovery", context: null };
}

async function recordResolutionMetric({
    cwd,
    planName,
    reason,
    recovered = false,
    planFileRestored = false,
    worktreeId,
}: ResolutionMetricOptions): Promise<void> {
    if (planFileRestored) {
        await workflowMetrics.outcomes.recordWithAttempt(cwd, {
            category: "validation",
            event: "execution_context_resolution",
            operationId: crypto.randomUUID(),
            planName,
            attemptId: worktreeId,
            outcome: "succeeded",
        });
        return;
    }
    await workflowMetrics.recording
        .record(
            {
                category: "validation",
                event: "execution_context_resolution",
                planName,
                details: { reason, recovered, planFileRestored },
            },
            cwd,
        )
        .catch(() => {});
}

async function resolveValidationExecutionContext(
    options: ResolveValidationExecutionContextOptions,
): Promise<ValidationContextResolution> {
    const { projectRoot, planName } = options;
    try {
        const recorded = await readLegacyActiveCheckoutWorktree(projectRoot, planName).catch(async (error) => {
            if (!(error instanceof ProjectRuntimeReadPendingError)) throw error;
            await enterProjectRuntime(projectRoot);
            return await readLegacyActiveCheckoutWorktree(projectRoot, planName);
        });
        if (recorded && (await executionWorktreePathExists(recorded.path))) {
            const primary = await findExistingProjectPath(projects.checkout.primaryRoot(projectRoot));
            if (primary && (await findExistingProjectPath(recorded.path)) === primary)
                return blocked(
                    "primary_checkout_is_not_execution_worktree",
                    "The recorded execution path is the primary checkout.",
                );
            const attempt = (await openHostCheckoutWorktrees(projectRoot)).forAttempt(recorded.id);
            if (recorded.reattachment) {
                const recovery = await attempt.recover();
                if (recovery.kind === "blocked") return blocked("worktree_recovery_blocked", recovery.reason);
            }
            const attachment = await attempt.inspectGit();
            if (attachment.kind !== "attached")
                return blocked(
                    "worktree_recovery_blocked",
                    attachment.kind === "unattached" ? attachment.reason : "The saved worktree is missing.",
                );
        }
    } catch (error) {
        const ambiguity = describeRegistryAmbiguity(error);
        if (ambiguity) return blocked("worktree_registry_ambiguous", ambiguity);
        throw error;
    }
    const documentRoot = await checkoutWorkflowPreparation.prepareController(options.projectRoot, options.planName);
    const document = await checkoutPlanDocuments.open(documentRoot).load(options.planName);
    if (document && !document.attrs.planId) await ensurePlanIdentity(documentRoot, options.planName);
    return await withProjectRuntimeReadScope(() => resolveValidationExecutionContextInScope(options));
}

async function resolveValidationExecutionContextInScope({
    projectRoot,
    planName,
    triageMeta = {},
    explicitContext,
    activeWorkflow,
}: ResolveValidationExecutionContextOptions): Promise<ValidationContextResolution> {
    const selected = selectCandidateContext({ explicitContext, activeWorkflow });
    const selectedExecutionCwd =
        selected.context?.executionMode === "worktree" ? asString(selected.context.executionCwd) : undefined;
    let plan;
    try {
        // Resolve the controller's directory before opening any primary Plan.
        // The identity/Git recovery below owns validation's legacy-ID repair.
        const recorded = await readLegacyActiveCheckoutWorktree(projectRoot, planName);
        plan =
            (recorded && (await executionWorktreePathExists(recorded.path))
                ? await checkoutPlanDocuments.open(recorded.path).load(planName)
                : null) ||
            (!recorded && selectedExecutionCwd
                ? await checkoutPlanDocuments
                      .open(selectedExecutionCwd)
                      .load(planName)
                      .catch(() => null)
                : null) ||
            (await checkoutPlanDocuments.open(projectRoot).load(planName));
    } catch (error) {
        const described = describeRegistryAmbiguity(error);
        if (!described) throw error;
        return blocked("worktree_registry_ambiguous", described);
    }
    let attrs = plan?.attrs || triageMeta || {};
    if (!plan && isPlannedChangeClassification(attrs.classification)) {
        await recordResolutionMetric({
            cwd: projectRoot,
            planName,
            reason: "missing_plan",
        });
        return blocked(
            "missing_plan",
            `Plan ${planName} could not be loaded; Workflow Validation requires a canonical implemented planned-change Plan.`,
        );
    }
    if (!isPlannedChangeClassification(attrs.classification)) {
        const directContext = explicitContext || activeWorkflow;
        const executionMode =
            directContext?.nonGitInPlace === true || directContext?.executionMode === "non_git_in_place"
                ? "non_git_in_place"
                : "worktree";
        return {
            kind: "ok",
            context: {
                executionMode,
                planName,
                projectRoot,
                executionCwd:
                    executionMode === "non_git_in_place" ? projectRoot : directContext?.executionCwd || projectRoot,
                baselineTree: executionMode === "worktree" ? asString(directContext?.baselineTree) : undefined,
                worktreeId: executionMode === "worktree" ? asString(directContext?.worktreeId) : undefined,
                worktreeBranch: executionMode === "worktree" ? asString(directContext?.worktreeBranch) : undefined,
                worktreeBaseBranch:
                    executionMode === "worktree" ? asString(directContext?.worktreeBaseBranch) : undefined,
                worktreeBaseRef: executionMode === "worktree" ? asString(directContext?.worktreeBaseRef) : undefined,
                worktreeBaseCommit:
                    executionMode === "worktree" ? asString(directContext?.worktreeBaseCommit) : undefined,
                source: explicitContext ? "explicit" : activeWorkflow?.planName ? "active_session" : "durable_recovery",
            },
        };
    }
    // Session and caller data fill only facts the durable records do not have.
    // Registry and Git facts below always override them, so stale process state
    // cannot veto a proven attempt.
    const candidate = selected.context || {};
    const candidateMode = candidate.nonGitInPlace === true ? "non_git_in_place" : candidate.executionMode;
    const normalizedCandidateMode = normalizeExecutionMode(candidateMode);
    const durableMode = normalizeExecutionMode(attrs.executionMode);
    const candidateWorktreeId = asString(attrs.worktreeId) || asString(candidate.worktreeId);
    const canonicalPlanId = asString(attrs.planId);
    let recoveredRegistryEntry: Awaited<ReturnType<typeof readCheckoutWorktree>>;
    try {
        recoveredRegistryEntry = candidateWorktreeId
            ? await readCheckoutWorktree(projectRoot, candidateWorktreeId)
            : null;
        if (!recoveredRegistryEntry && canonicalPlanId) {
            recoveredRegistryEntry = await readCheckoutWorktreeForPlan(projectRoot, canonicalPlanId);
        }
        if (!recoveredRegistryEntry) {
            recoveredRegistryEntry = await readLegacyActiveCheckoutWorktree(projectRoot, planName);
        }
    } catch (error) {
        // A damaged registry is RunWield's bookkeeping, not the user's mistake. Let it
        // block the operation, but as a blocked result carrying the commands that fix
        // it — an escaping exception here reached the user as a bare stack trace.
        const described = describeRegistryAmbiguity(error);
        if (!described) throw error;
        return blocked("worktree_registry_ambiguous", described);
    }
    const executionMode = durableMode || (recoveredRegistryEntry ? "worktree" : undefined) || normalizedCandidateMode;
    if (!executionMode) {
        const hasCompleteLegacyWorktree = attrs.worktreeId && attrs.worktreePath && attrs.worktreeBranch;
        if (!hasCompleteLegacyWorktree) {
            await recordResolutionMetric({
                cwd: projectRoot,
                planName,
                reason: "unknown_execution_mode",
            });
            return blocked(
                "unknown_execution_mode",
                `RunWield cannot tell where "${planName}" was implemented because the Plan has no execution mode and no recoverable worktree record. It will not validate the current checkout automatically, because that could mark unrelated changes as this Plan. Use /load-plan ${planName}, inspect the recovery report, then choose "Delete/recreate worktree and start over", "Reset tree and start over", or "Re-open for review".`,
            );
        }
    }

    if (executionMode === "non_git_in_place") {
        if (plan && !isInValidation(typeof attrs.status === "string" ? attrs.status : undefined)) {
            return blocked(
                "plan_not_implemented",
                `Plan ${planName} is ${
                    attrs.status || "unknown"
                }; Workflow Validation requires a validation lifecycle status.`,
            );
        }
        if (plan && attrs.executionMode !== "non_git_in_place" && selected.source !== "durable_recovery") {
            await checkoutExecutionBindings.restoreNonGit({ projectRoot, planName, expectedRevision: plan.revision });
        }
        await recordResolutionMetric({
            cwd: projectRoot,
            planName,
            reason: selected.source,
            recovered: selected.source === "durable_recovery",
        });
        return {
            kind: "ok",
            context: {
                executionMode: "non_git_in_place",
                planName,
                projectRoot,
                executionCwd: projectRoot,
                source: selected.source,
            },
            persistedLegacyExecutionMode: attrs.executionMode !== "non_git_in_place",
        };
    }

    const candidateWorktreePath =
        asString(candidate.executionCwd) && candidate.executionCwd !== projectRoot
            ? asString(candidate.executionCwd)
            : undefined;
    const recordedWorktreePath = asString(attrs.worktreePath);
    const worktreeId = asString(recoveredRegistryEntry?.id) || candidateWorktreeId;
    let worktreePath = asString(recoveredRegistryEntry?.path) || candidateWorktreePath || recordedWorktreePath;
    const worktreeBranch =
        asString(recoveredRegistryEntry?.branch) ||
        asString(candidate.worktreeBranch) ||
        asString(attrs.worktreeBranch);
    const worktreeBaseBranch =
        asString(recoveredRegistryEntry?.baseBranch) ||
        asString(candidate.worktreeBaseBranch) ||
        asString(attrs.worktreeBaseBranch);
    if (!worktreeId || !worktreePath || !worktreeBranch || !worktreeBaseBranch) {
        await recordResolutionMetric({
            cwd: projectRoot,
            planName,
            reason: "incomplete_worktree_identity",
        });
        return blocked(
            "incomplete_worktree_identity",
            `RunWield found that "${planName}" should validate from a worktree, but the recorded worktree identity is incomplete. Use /load-plan ${planName}, inspect the recovery report, then choose "Delete/recreate worktree and start over" or "Re-open for review".`,
        );
    }
    let attachedWorktrees: AttachedWorktree[];
    try {
        attachedWorktrees = await listAttachedWorktrees(projectRoot);
    } catch {
        return blocked(
            "worktree_inspection_failed",
            "Git could not verify the recorded execution worktree. Recovery was left unchanged.",
        );
    }
    const primaryPath = await findExistingProjectPath(attachedWorktrees[0]?.path);
    const recordedPath = await findExistingProjectPath(worktreePath);
    const branchCheckout = attachedWorktrees.find((entry) => entry.branch === worktreeBranch);
    const branchCheckoutPath = await findExistingProjectPath(branchCheckout?.path);
    if (primaryPath && (recordedPath === primaryPath || branchCheckoutPath === primaryPath)) {
        return blocked(
            "primary_checkout_is_not_execution_worktree",
            "Recovery cannot use the primary checkout as an execution worktree. Its branch and files were left unchanged.",
        );
    }
    const authoritativePlan = await checkoutPlanDocuments
        .open(worktreePath)
        .load(planName)
        .catch(() => null);
    if (authoritativePlan) {
        plan = authoritativePlan;
        attrs = authoritativePlan.attrs;
    }
    if (plan && !isInValidation(typeof attrs.status === "string" ? attrs.status : undefined)) {
        return blocked(
            "plan_not_implemented",
            `Plan ${planName} is ${
                attrs.status || "unknown"
            }; Workflow Validation requires a validation lifecycle status.`,
        );
    }
    if (candidate.planName && !planIdentityMatches(candidate.planName, planName)) {
        return blocked("plan_name_mismatch", `Execution context belongs to ${candidate.planName}, not ${planName}.`);
    }
    const selfHealNotices: ValidationRecoveryNotice[] = [];
    if (attrs.planId && candidate.triageMeta?.planId && attrs.planId !== candidate.triageMeta.planId) {
        // The Plan name already matched above, which binds this context to this Plan.
        // A differing id therefore means the id was minted twice, not that two
        // different Plans met, so the canonical Plan's id wins and validation
        // continues. `attrs` is what flows downstream, and the session-scoped triage
        // copy is not durable state, so nothing is written and nothing is lost.
        // Blocking here stranded Plans at "implemented" over metadata RunWield owns.
        selfHealNotices.push({ kind: "session_plan_fixed", planName });
    }
    let registryEntry = recoveredRegistryEntry || (await readCheckoutWorktree(projectRoot, worktreeId));
    // The projected Plan can omit legacy worktree fields before an attempt is
    // registered. Verify both the view and the saved document before recovery.
    const savedCheckout = authoritativePlan ? parsePlanFrontMatter(authoritativePlan.markdown).attrs : undefined;
    const checkoutPlanId = asString(authoritativePlan?.attrs.planId);
    const sessionBaseCommit = asString(candidate.worktreeBaseCommit) || asString(candidate.baseCommit);
    const savedBaseCommit = asString(attrs.worktreeBaseCommit) || asString(savedCheckout?.worktreeBaseCommit);
    const retainedBaseCommit = savedBaseCommit || sessionBaseCommit;
    if (!registryEntry && checkoutPlanId && branchCheckoutPath && savedCheckout) {
        const expected = {
            id: worktreeId,
            planId: checkoutPlanId,
            planName,
            branch: worktreeBranch,
            path: branchCheckoutPath,
            baseBranch: worktreeBaseBranch,
            baseCommit: retainedBaseCommit,
        };
        const projectedBaseline = asString(attrs.executionBaselineTree);
        const explicitBaseline = asString(savedCheckout.executionBaselineTree);
        if (
            (savedBaseCommit && sessionBaseCommit && savedBaseCommit !== sessionBaseCommit) ||
            (projectedBaseline && explicitBaseline && projectedBaseline !== explicitBaseline) ||
            (await conflictsWithRetainedWorktree(attrs, expected)) ||
            (await conflictsWithRetainedWorktree(savedCheckout, expected))
        )
            return blocked(
                "missing_registry_entry",
                `The saved Plan's checkout evidence disagrees with execution attempt ${worktreeId}. Your files are preserved.`,
            );
    }
    const worktree = (await openHostCheckoutWorktrees(projectRoot)).forAttempt(worktreeId);
    if (
        !registryEntry ||
        !registryEntry.planId ||
        ("reattachmentPending" in registryEntry && registryEntry.reattachmentPending) ||
        (branchCheckoutPath && branchCheckoutPath !== recordedPath)
    ) {
        const recovered = await worktree.recover();
        if (recovered.kind === "blocked") return blocked("worktree_recovery_blocked", recovered.reason);
        if (recovered.kind === "recovered") {
            const repairedPath = recovered.worktree.path !== registryEntry?.path;
            const repairedIdentity = recovered.worktree.planId !== registryEntry?.planId;
            if (!registryEntry) selfHealNotices.push({ kind: "worktree_record_rebuilt", planName });
            else if (repairedIdentity) selfHealNotices.push({ kind: "execution_plan_fixed", planName });
            if (registryEntry && repairedPath) selfHealNotices.push({ kind: "worktree_path_fixed", planName });
            registryEntry = recovered.worktree;
            worktreePath = registryEntry.path;
        }
    }
    const savedCheckoutBaseline =
        asString(authoritativePlan?.attrs.executionBaselineTree) || asString(savedCheckout?.executionBaselineTree);
    const retainedBaselineTree =
        savedCheckoutBaseline || asString(candidate.baselineTree) || asString(attrs.executionBaselineTree);
    if (!registryEntry) {
        const agreesWithSavedPlan =
            (attrs.worktreeId || savedCheckout?.worktreeId) === worktreeId &&
            (attrs.worktreeBranch || savedCheckout?.worktreeBranch) === worktreeBranch &&
            Boolean(attrs.worktreePath || savedCheckout?.worktreePath);
        // Pre-registry Session continuations carried the attempt ID, checkout,
        // branch and baseline separately from the saved execution document.
        const agreesWithRetainedContext =
            selected.source !== "durable_recovery" &&
            candidate.planName === planName &&
            normalizedCandidateMode === "worktree" &&
            candidate.worktreeId === worktreeId &&
            candidate.worktreeBranch === worktreeBranch &&
            candidate.worktreeBaseBranch === worktreeBaseBranch &&
            Boolean(candidate.baselineTree) &&
            Boolean(selectedExecutionCwd) &&
            (await findExistingProjectPath(selectedExecutionCwd)) === branchCheckoutPath &&
            (!candidate.triageMeta?.planId || candidate.triageMeta.planId === checkoutPlanId);
        if (
            !checkoutPlanId ||
            (!agreesWithSavedPlan && !agreesWithRetainedContext) ||
            !branchCheckoutPath ||
            branchCheckoutPath !== recordedPath
        ) {
            return blocked(
                "missing_registry_entry",
                `RunWield cannot match the saved Plan to execution attempt ${worktreeId}. Your files are preserved.`,
            );
        }
        try {
            const { restored, entry } = await restoreRetainedCheckout(
                projectRoot,
                {
                    id: worktreeId,
                    planName,
                    planId: checkoutPlanId,
                    baseBranch: worktreeBaseBranch,
                    baseCommit: retainedBaseCommit,
                    executionBaselineTree: retainedBaselineTree,
                    branch: worktreeBranch,
                    path: worktreePath,
                },
                "completed",
                "resume",
            );
            registryEntry = entry;
            if (restored) selfHealNotices.push({ kind: "worktree_record_rebuilt", planName });
        } catch (error) {
            return blocked(
                "missing_registry_entry",
                `RunWield has worktree metadata for "${planName}", but could not restore attempt ${worktreeId}: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    if (!planIdentityMatches(registryEntry.planName, planName)) {
        return blocked(
            "registry_plan_mismatch",
            `Worktree registry entry ${worktreeId} belongs to ${registryEntry.planName}.`,
        );
    }
    if (!VALIDATION_ELIGIBLE_WORKTREE_STATUSES.has(registryEntry.status)) {
        return blocked(
            "registry_status_not_validation_eligible",
            `Worktree registry entry ${worktreeId} is ${registryEntry.status}, not validation-eligible.`,
        );
    }
    let baselineTree =
        asString(registryEntry.executionBaselineTree) || asString(registryEntry.baseTree) || retainedBaselineTree;
    const candidateBaseCommit =
        asString(registryEntry.baseCommit) || asString(candidate.worktreeBaseCommit) || asString(candidate.baseCommit);
    const candidateBaseRef =
        asString(registryEntry.baseRef) || asString(candidate.worktreeBaseRef) || asString(candidate.baseRef);
    if (!baselineTree) {
        const baselineRef =
            candidateBaseCommit ||
            asString(registryEntry.baseCommit) ||
            candidateBaseRef ||
            asString(registryEntry.baseRef);
        if (baselineRef) {
            baselineTree = await runGit(projectRoot, ["rev-parse", `${baselineRef}^{tree}`]);
        }
    }
    if (!baselineTree) {
        await recordResolutionMetric({
            cwd: projectRoot,
            planName,
            reason: "incomplete_worktree_identity",
        });
        return blocked(
            "incomplete_worktree_identity",
            `RunWield found the worktree for "${planName}", but it cannot recover the execution baseline needed for validation. Use /load-plan ${planName}, inspect the recovery report, then choose "Delete/recreate worktree and start over" or "Re-open for review".`,
        );
    }
    let canonicalRegistryPath = await findExistingProjectPath(registryEntry.path);
    let canonicalWorktreePath = await findExistingProjectPath(worktreePath);
    if (branchCheckoutPath && branchCheckoutPath !== canonicalRegistryPath) {
        return blocked("worktree_path_mismatch", "Git does not attach the recorded branch at the recorded path.");
    }
    if (!canonicalRegistryPath && !canonicalWorktreePath) {
        const restored = await checkoutPlanLocations.recoverMissingExecutionCheckout(projectRoot, registryEntry);
        if (restored.recovered) {
            canonicalRegistryPath = await findExistingProjectPath(registryEntry.path);
            canonicalWorktreePath = canonicalRegistryPath;
            if (restored.sourceRef !== `refs/heads/${worktreeBranch}`) {
                selfHealNotices.push({ kind: "branch_restored", branch: worktreeBranch });
            }
            selfHealNotices.push({ kind: "worktree_restored", planName, branch: worktreeBranch });
        } else if (restored.reason) {
            return blocked("worktree_path_mismatch", restored.reason);
        }
    }
    if (!canonicalRegistryPath || !canonicalWorktreePath || canonicalRegistryPath !== canonicalWorktreePath) {
        return blocked("worktree_path_mismatch", `The saved worktree path is not ready. RunWield kept all files.`);
    }
    const projectCommonDir = await runGit(projectRoot, ["rev-parse", "--git-common-dir"]);
    const worktreeCommonDir = await runGit(canonicalWorktreePath, ["rev-parse", "--git-common-dir"]);
    const projectCommonReal = await findExistingProjectPath(resolve(projectRoot, projectCommonDir));
    const worktreeCommonReal = await findExistingProjectPath(resolve(canonicalWorktreePath, worktreeCommonDir));
    if (!projectCommonReal || !worktreeCommonReal || projectCommonReal !== worktreeCommonReal) {
        return blocked(
            "git_common_dir_mismatch",
            `Execution worktree ${worktreeId} is not attached to the Project repository.`,
        );
    }
    const attachment = await worktree.inspectGit();
    if (attachment.kind !== "attached" || attachment.path !== canonicalWorktreePath)
        return blocked(
            "worktree_recovery_blocked",
            attachment.kind === "unattached"
                ? attachment.reason
                : "The saved worktree attachment could not be verified.",
        );
    await enterProjectRuntime(canonicalWorktreePath);
    const checkedOutBranch = await runGit(canonicalWorktreePath, ["branch", "--show-current"]);
    if (checkedOutBranch !== worktreeBranch) {
        return blocked(
            "worktree_branch_mismatch",
            `Execution worktree is on ${checkedOutBranch || "detached HEAD"}, not ${worktreeBranch}.`,
        );
    }
    // The registry describes where execution started. The freshly loaded Plan
    // owns where it will be delivered; session snapshots cannot override an edit.
    let reviewTarget: ReviewTarget;
    try {
        reviewTarget = await resolveReviewTarget(projectRoot, attrs, {
            branch: registryEntry.baseBranch,
            baseRef: registryEntry.baseRef,
        });
    } catch (error) {
        return blocked("invalid_target_branch", error instanceof Error ? error.message : String(error));
    }
    const targetBranchExists = await runGit(projectRoot, ["rev-parse", `refs/heads/${reviewTarget.branch}`])
        .then(() => true)
        .catch(() => false);
    if (!targetBranchExists) {
        return blocked(
            "missing_target_branch",
            `Target branch ${reviewTarget.branch} is missing. Restore or create that branch, then run validation again.`,
        );
    }
    const actualBaselineTree = await runGit(canonicalWorktreePath, ["rev-parse", `${baselineTree}^{tree}`]);
    if (!actualBaselineTree) {
        return blocked(
            "baseline_tree_mismatch",
            `Execution baseline tree for ${planName} is not valid in this repository.`,
        );
    }
    baselineTree = actualBaselineTree;

    const worktreeBaseTree = asString(registryEntry.baseTree);
    if (
        worktreeBaseTree &&
        worktreeBaseTree !== baselineTree &&
        requiresImplementationDiff(attrs) &&
        !hasImplementationDiff(await getWorkflowDiff(canonicalWorktreePath, baselineTree), planName) &&
        hasImplementationDiff(await getWorkflowDiff(canonicalWorktreePath, worktreeBaseTree), planName)
    ) {
        // The attempt's creation tree is durable Git evidence. If the newer saved
        // baseline hides all implementation work but the creation tree proves it,
        // a resume accidentally replaced the review range. Repair that owned state
        // instead of asking the user to reconstruct internal metadata.
        baselineTree = worktreeBaseTree;
        if (!registryEntry.planId || registryEntry.status === "planning") {
            return blocked("worktree_recovery_blocked", "The execution baseline has no stable worktree attempt.");
        }
        await worktree.recordOutcome({
            planId: requireWorktreePlanId(registryEntry.planId),
            status: registryEntry.status,
            expectedStatus: registryEntry.status,
            expectedExecutionBaselineTree: registryEntry.executionBaselineTree,
            executionBaselineTree: worktreeBaseTree,
        });
        selfHealNotices.push({ kind: "review_range_fixed", planName });
    }

    const planFile = await checkoutExecutionDocuments.prepare({
        projectRoot,
        executionCwd: canonicalWorktreePath,
        planName,
        executionAuthoritative: true,
    });
    if (planFile.kind !== "present" && planFile.kind !== "restored" && planFile.kind !== "reconciled") {
        return blocked(
            `execution_plan_${planFile.kind}`,
            `Execution worktree Plan file ${planFile.relativePath} is not usable: ${planFile.reason || planFile.kind}`,
        );
    }
    const restoredPlanFile = planFile.kind === "restored" ? { relativePath: planFile.relativePath } : undefined;
    if (planFile.healedPlanId) {
        selfHealNotices.push({ kind: "execution_plan_fixed", planName });
    }

    await enterProjectRuntime(canonicalWorktreePath);
    await checkoutWorkflowPreparation.prepareController(canonicalWorktreePath, planName);
    const bindingRepair = await checkoutExecutionBindings.reconcileWorktree({
        executionCwd: canonicalWorktreePath,
        planName,
        worktreeId,
    });
    if (bindingRepair.identityRepaired) selfHealNotices.push({ kind: "execution_plan_fixed", planName });
    const persistedLegacyExecutionMode = bindingRepair.legacyExecutionMode;
    // A host reviewer or repair continuation resolves the same round again. Its checkpoint
    // already records that round's context; process re-entry is not another check.
    if (
        !attrs.validationCheckpoint?.hostReview &&
        !attrs.validationCheckpoint?.pendingRepair &&
        !(
            attrs.validationCheckpoint?.repairCompletedOperationId &&
            attrs.validationCheckpoint.repairCompletedOperationId !== attrs.validationCheckpoint.lastSettledOperationId
        )
    ) {
        await recordResolutionMetric({
            cwd: projectRoot,
            planName,
            reason: selected.source,
            recovered: selected.source === "durable_recovery",
            planFileRestored: Boolean(restoredPlanFile),
            worktreeId,
        });
    }

    return {
        kind: "ok",
        context: {
            executionMode: "worktree",
            planName,
            projectRoot,
            executionCwd: canonicalWorktreePath,
            baselineTree,
            worktreeId,
            worktreeBranch,
            worktreeBaseBranch: reviewTarget.branch,
            worktreeBaseRef: reviewTarget.baseRef,
            worktreeBaseCommit: candidateBaseCommit,
            worktreeBaseTree,
            source: selected.source,
        },
        persistedLegacyExecutionMode,
        restoredPlanFile,
        ...(selfHealNotices.length > 0 ? { selfHealNotices } : {}),
    };
}

/** Workflow owns validation execution resolution and reconciliation across native hosts. */
export const workflowValidationContext = {
    /** Verify the execution evidence, repair owned records where possible, and return the checkout or a blocked result. */
    resolve: resolveValidationExecutionContext,
} as const;

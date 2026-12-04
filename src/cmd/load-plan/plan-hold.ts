import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
/**
 * @module cmd/load-plan/plan-hold
 * Putting a Plan on hold, and the checks that decide whether it can come back.
 *
 * A hold records where the Plan was so resuming can return it there, and a
 * staleness baseline so the Resume Check can tell what moved underneath it.
 */

import { projects } from "@runwield/projects";
import { CLI_BIN } from "../../constants.ts";

import { isProjectPlan } from "@runwield/plans/format";
import { applyObservedPlanEventAndRead, observeCheckoutPlan } from "../../plan-store/index.ts";
import { listCommitsTouchingPathsSince } from "@runwield/project-runtime/git-snapshot";
import { runPlanRecoveryEffects } from "../../plan-store/index.ts";
import { resolveWorkRecordSupersessionProposalsWithUi } from "../../shared/workflow/validation-helpers.ts";
import {
    autoGenerateWorkRecordForCompletedPlan,
    formatWorkRecordAutoGenerationResult,
} from "../../shared/work-records/auto-generation.ts";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";
import { getWorktreeStatus, inspectExecutionWorktreeMergeRisk } from "@runwield/project-runtime/retained-worktree-git";
import { formatCommitHeadsUp } from "./plan-presentation.ts";
import { buildPlanSummary } from "../../shared/plan-presentation.ts";
import { formatEpicProgressSummary } from "./plan-epic-children.ts";
import { confirmWorktreeAction, hasWorktreeContext, resolveRecoveryWorktree } from "./plan-recovery-worktree.ts";
import { cleanupConfirmedCheckoutWorktree, settleDiscardedRecoveryAttempt } from "./plan-recovery-discard.ts";
import { inspectCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";
import { detachPlanExecution } from "../../plan-store/index.ts";

import { resolveWorkflowPlanLocation } from "../../plan-store/index.ts";
import { completeUserVerification } from "./user-verification-completion.ts";
import type { PlanFrontMatter } from "@runwield/plans";
import type { UiAPI } from "../../ui/tui/api.ts";
import type { PlanSessionSurface } from "./plan-session-types.ts";

/** A Plan the hold flow reads Front Matter from. */
export interface HoldablePlan {
    planName: string;
    revision?: string;
    attrs: PlanFrontMatter;
}

/** A Plan loaded far enough to be summarised while held. */
export interface HeldPlanWithBody extends HoldablePlan {
    body: string;
    markdown?: string;
}

export interface PutPlanOnHoldOptions {
    projectRoot: string;
    plan: HoldablePlan;
    uiAPI: UiAPI;
}

export interface MarkPlanUserVerifiedOptions {
    projectRoot: string;
    plan: HoldablePlan;
    uiAPI: UiAPI;
    session: PlanSessionSurface;
}

export interface RunResumeCheckOptions {
    projectRoot: string;
    plan: HoldablePlan;
    uiAPI: UiAPI;
}

/** What the Resume Check concluded, and what to tell the user about it. */
export interface ResumeCheckResult {
    status: "pass" | "warn" | "fail";
    messages: string[];
}

export interface ResetHeldPlanOptions {
    projectRoot: string;
    plan: HoldablePlan;
    uiAPI: UiAPI;
}

export interface HandleOnHoldPlanOptions {
    projectRoot: string;
    plan: HeldPlanWithBody;
    uiAPI: UiAPI;
    session: PlanSessionSurface;
    runAction?<T>(action: () => Promise<T>): Promise<T>;
}

/**
 * @param {string | undefined} status
 * @returns {boolean}
 */
export function isHoldableStatus(status: string): boolean {
    return (
        Boolean(status) &&
        status !== "validated" &&
        status !== "verified" &&
        status !== "user_verified" &&
        status !== "closed_without_verification" &&
        status !== "on_hold"
    );
}

/**
 * @param {string | undefined} status
 * @returns {boolean}
 */
export function isUserVerifiableStatus(status: string): boolean {
    return (
        Boolean(status) &&
        [
            "draft",
            "approved",
            "ready_for_decomposition",
            "ready_for_work",
            "in_progress",
            "implemented",
            "validated_ci",
            "reviewed",
        ].includes(String(status))
    );
}

/**
 * @param {Partial<import('@runwield/plans').PlanFrontMatter>} attrs
 * @returns {string | undefined}
 */
export function getHoldStalenessBaseline(attrs: PlanFrontMatter): string | undefined {
    return attrs.updatedAt || attrs.implementedAt || attrs.failedAt || attrs.createdAt || undefined;
}

/**
 * @param {Partial<import('@runwield/plans').PlanFrontMatter>} attrs
 * @returns {boolean}
 */
export function hasRecordedWorktreeMetadata(attrs: PlanFrontMatter): boolean {
    return Boolean(attrs.worktreeId || attrs.worktreePath || attrs.worktreeBranch || attrs.worktreeStatus);
}

/**
 * @param {import('../../ui/tui/api.ts').UiAPI} uiAPI
 * @param {string} message
 * @returns {Promise<boolean>}
 */
export async function confirmHoldWarning(uiAPI: UiAPI, message: string): Promise<boolean> {
    uiAPI.appendSystemMessage(message, true, "RunWield");
    const answer = await uiAPI.promptSelect("Put on hold?", [
        { value: "confirm", label: "Put on hold" },
        { value: "cancel", label: "Cancel" },
    ]);
    return answer === "confirm";
}

/**
 * @param {Object} opts
 * @param {string} opts.projectRoot
 * @param {{ planName: string, attrs: import('@runwield/plans').PlanFrontMatter }} opts.plan
 * @param {import('../../ui/tui/api.ts').UiAPI} opts.uiAPI
 * @returns {Promise<boolean>}
 */
export async function putPlanOnHold({ projectRoot, plan, uiAPI }: PutPlanOnHoldOptions): Promise<boolean> {
    if (!isHoldableStatus(plan.attrs.status)) {
        uiAPI.appendSystemMessage(`Plans with status ${plan.attrs.status} cannot be put on hold.`, true, "RunWield");
        return false;
    }

    const observed = await observeCheckoutPlan(projectRoot, plan);
    if (isProjectPlan(plan.attrs)) {
        const children = await checkoutPlanDocuments.open(projectRoot).children(plan.planName);
        const childSummary = children.length > 0 ? `\n\n${formatEpicProgressSummary(children)}` : "";
        const confirmed = await confirmHoldWarning(
            uiAPI,
            `Child Plans will be hidden/blocked while this Epic is on hold. Their statuses will not change.${childSummary}`,
        );
        if (!confirmed) return false;
    } else if (plan.attrs.parentPlan) {
        const confirmed = await confirmHoldWarning(
            uiAPI,
            "Only this child Planned Change will be held. The parent Epic and sibling Planned Change Plans stay active.",
        );
        if (!confirmed) return false;
    }

    let holdReason = "";
    if (typeof uiAPI.promptText === "function") {
        holdReason = String((await uiAPI.promptText("Optional hold reason:")) || "").trim();
    }

    const updatedAttrs = await applyObservedPlanEventAndRead(projectRoot, observed, "plan_held", {
        holdReason: holdReason || undefined,
        holdStalenessBaseline: getHoldStalenessBaseline(plan.attrs),
    });
    plan.attrs = { ...plan.attrs, ...updatedAttrs };
    const refreshed = await checkoutPlanDocuments.open(projectRoot).load(plan.planName);
    if (refreshed) Object.assign(plan, refreshed);
    uiAPI.appendSystemMessage(
        `Plan put on hold. Resume later with: ${CLI_BIN} load-plan ${plan.planName}`,
        false,
        "RunWield",
    );
    return true;
}

/**
 * @param {Object} opts
 * @param {string} opts.projectRoot
 * @param {{ planName: string, attrs: import('@runwield/plans').PlanFrontMatter }} opts.plan
 * @param {import('../../ui/tui/api.ts').UiAPI} opts.uiAPI
 * @returns {Promise<boolean>}
 */
export async function markPlanUserVerified({
    projectRoot,
    plan,
    uiAPI,
    session,
}: MarkPlanUserVerifiedOptions): Promise<boolean> {
    const primaryRoot = projects.checkout.primaryRoot(projectRoot);
    if (!isUserVerifiableStatus(plan.attrs.status)) {
        uiAPI.appendSystemMessage(
            `Plans with status ${plan.attrs.status} must be re-opened before User Verification.`,
            true,
            "RunWield",
        );
        return false;
    }
    const observed = await observeCheckoutPlan(projectRoot, plan);
    uiAPI.appendSystemMessage(
        "User Verification records your attestation. RunWield Workflow Validation, verifiedAt, and Delivery Evidence will not be claimed.",
        false,
        "RunWield",
    );
    let note = "";
    while (!note) {
        if (typeof uiAPI.promptText !== "function") {
            uiAPI.appendSystemMessage(
                "Cannot mark User Verified: this UI cannot collect the required verification note.",
                true,
                "RunWield",
            );
            return false;
        }
        const entered = await uiAPI.promptText("Required user verification note (blank cancels):");
        if (entered === null || entered === undefined) return false;
        note = String(entered).trim();
        if (!note) {
            uiAPI.appendSystemMessage("A User Verification note is required.", true, "RunWield");
        }
    }
    const updatedAttrs = await applyObservedPlanEventAndRead(projectRoot, observed, "manual_user_verified", {
        userVerificationNote: note,
    });
    plan.attrs = { ...plan.attrs, ...updatedAttrs };
    const { plan: refreshed } = await resolveWorkflowPlanLocation(projectRoot, plan.planName, { readOnly: true });
    if (refreshed) Object.assign(plan, refreshed);
    await completeUserVerification({ projectRoot, plan, uiAPI, session });
    projectRoot = primaryRoot;
    let workRecordMessage = "";
    let workRecordResult: Awaited<ReturnType<typeof autoGenerateWorkRecordForCompletedPlan>> | undefined;
    try {
        workRecordResult = await autoGenerateWorkRecordForCompletedPlan({
            cwd: projectRoot,
            planName: plan.planName,
            mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
        });
        workRecordMessage = ` ${workRecordResult.message}`;
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        workRecordMessage = ` ${formatWorkRecordAutoGenerationResult({
            status: "failed",
            planName: plan.planName,
            error: reason,
            message: "",
        })}`;
    }
    uiAPI.appendSystemMessage(
        `Plan marked User Verified. RunWield Workflow Validation was not claimed.${workRecordMessage}`,
        false,
        "RunWield",
    );
    if (
        workRecordResult &&
        (workRecordResult.status === "generated" || workRecordResult.status === "linked") &&
        workRecordResult.recordId &&
        workRecordResult.supersessionProposals?.length
    ) {
        await resolveWorkRecordSupersessionProposalsWithUi({
            projectRoot,
            successorRecordId: workRecordResult.recordId,
            proposals: workRecordResult.supersessionProposals,
            mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
            uiAPI,
        });
    }
    return true;
}

/**
 * @param {Object} opts
 * @param {string} opts.projectRoot
 * @param {{ planName: string, attrs: import('@runwield/plans').PlanFrontMatter }} opts.plan
 * @param {import('../../ui/tui/api.ts').UiAPI} opts.uiAPI
 * @returns {Promise<{ status: "pass" | "warn" | "fail", messages: string[] }>}
 */
export async function runResumeCheck({
    projectRoot,
    plan,
    uiAPI: _uiAPI,
}: RunResumeCheckOptions): Promise<ResumeCheckResult> {
    const warnings = [];
    const failures = [];
    const worktreeContext = await resolveRecoveryWorktree(projectRoot, plan);

    if (hasRecordedWorktreeMetadata(plan.attrs)) {
        if (!worktreeContext?.path) {
            failures.push("Recorded worktree metadata exists, but no worktree path could be resolved.");
        } else {
            try {
                const status = await getWorktreeStatus({
                    projectRoot: projectRoot,
                    path: worktreeContext.path,
                    branch: worktreeContext.branch,
                    baseTree:
                        plan.attrs.executionBaselineTree ||
                        worktreeContext.executionBaselineTree ||
                        worktreeContext.baseTree ||
                        worktreeContext.baseCommit,
                });
                if (!status.exists) failures.push(`Recorded worktree is missing: ${worktreeContext.path}`);
                if (
                    status.exists &&
                    worktreeContext.branch &&
                    status.branch &&
                    status.branch !== worktreeContext.branch
                ) {
                    failures.push(
                        `Recorded branch mismatch: expected ${worktreeContext.branch}, found ${status.branch}.`,
                    );
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                failures.push(`Could not inspect recorded worktree: ${message}`);
            }
        }

        if (worktreeContext?.branch) {
            try {
                /** @type {string[]} */
                const allowedDirtyPaths = [`docs/plans/${plan.planName}.md`];
                const attempt = worktreeContext.id
                    ? inspectCheckoutWorktrees(projectRoot)?.forAttempt(worktreeContext.id)
                    : undefined;
                const risk =
                    attempt && (await attempt.read())
                        ? await attempt.inspectIntegration({ allowedDirtyPaths })
                        : await inspectExecutionWorktreeMergeRisk({
                              projectRoot,
                              branch: worktreeContext.branch,
                              allowedDirtyPaths,
                          });
                warnings.push(...risk.warnings);
                failures.push(...risk.failures);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                warnings.push(`Could not inspect merge risk against primary checkout: ${message}`);
            }
        }
    }

    const affectedPaths = Array.isArray(plan.attrs.affectedPaths) ? plan.attrs.affectedPaths : [];
    const baseline = plan.attrs.holdStalenessBaseline || plan.attrs.updatedAt || plan.attrs.createdAt;
    if (baseline && affectedPaths.length > 0) {
        try {
            const commits = await listCommitsTouchingPathsSince(projectRoot, baseline, affectedPaths);
            if (commits.length > 0) {
                warnings.push(
                    [
                        `${commits.length} commit(s) touched affected paths since the Resume Check baseline (${baseline}).`,
                        ...formatCommitHeadsUp(commits),
                    ].join("\n"),
                );
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            warnings.push(`Could not check affected path history for Resume Check: ${message}`);
        }
    }

    if (failures.length > 0) return { status: "fail", messages: failures };
    if (warnings.length > 0) return { status: "warn", messages: warnings };
    return { status: "pass", messages: ["Resume Check passed."] };
}

/**
 * @param {Object} opts
 * @param {string} opts.projectRoot
 * @param {{ planName: string, attrs: import('@runwield/plans').PlanFrontMatter }} opts.plan
 * @param {import('../../ui/tui/api.ts').UiAPI} opts.uiAPI
 * @returns {Promise<boolean>}
 */
export async function resetHeldPlanToDraft({ projectRoot, plan, uiAPI }: ResetHeldPlanOptions): Promise<boolean> {
    const observed = await observeCheckoutPlan(projectRoot, plan);
    const worktreeContext = await resolveRecoveryWorktree(projectRoot, plan);
    let action = "reset_keep";
    if (hasWorktreeContext(worktreeContext)) {
        action = String(
            (await uiAPI.promptSelect("Reset status to draft and handle the recorded worktree:", [
                { value: "reset_keep", label: "Reset metadata and keep worktree for manual rescue" },
                { value: "reset_delete", label: "Delete worktree and reset metadata" },
                { value: "cancel", label: "Cancel" },
            ])) || "cancel",
        );
        if (action === "cancel") return false;
        if (action === "reset_delete") {
            const confirmed = await confirmWorktreeAction(
                plan.planName,
                uiAPI,
                "Delete worktree and reset status to draft",
            );
            if (!confirmed) return false;
        }
    } else {
        const confirmed = await uiAPI.promptSelect("Reset status to draft?", [
            { value: "confirm", label: "Reset status to draft" },
            { value: "cancel", label: "Cancel" },
        ]);
        if (confirmed !== "confirm") return false;
    }

    let cleanupMessage = "";
    const transition = await runPlanRecoveryEffects({
        projectRoot,
        planName: plan.planName,
        planId: plan.attrs.planId,
        worktreeId: worktreeContext?.id,
        expectedRevision: observed.revision,
        action: action === "reset_delete" ? "abandon" : "reset",
        recover: async ({ beforePlan, markEffect }) => {
            let retained = action === "reset_keep" && hasWorktreeContext(worktreeContext);
            if (action === "reset_delete" && worktreeContext) {
                const cleanup = await cleanupConfirmedCheckoutWorktree(projectRoot, worktreeContext, {
                    kind: "abandonment",
                    planName: plan.planName,
                    planId: plan.attrs.planId || "",
                });
                cleanupMessage = cleanup.details.join("\n");
                if (cleanup.worktree !== "removed" || cleanup.branch === "blocked") throw new Error(cleanupMessage);
                retained = cleanup.branch === "retained";
                await markEffect(`recovery_discard_${retained ? "retained" : "complete"}`, {
                    ...worktreeContext,
                    ...cleanup,
                });
            }
            await settleDiscardedRecoveryAttempt(
                projectRoot,
                plan.planName,
                plan.attrs.planId,
                worktreeContext,
                retained,
            );
            await markEffect("recovery_discard_registry_settled", { worktreeId: worktreeContext?.id, retained });
            await detachPlanExecution(projectRoot, plan.planName, plan.attrs.planId, beforePlan?.controllerRevision);
            return await applyObservedPlanEventAndRead(
                projectRoot,
                await observeCheckoutPlan(projectRoot, { ...plan, revision: undefined }),
                "hold_reset_to_draft",
            );
        },
    });
    if (transition.status !== "committed") {
        uiAPI.appendSystemMessage(
            transition.message || "Worktree cleanup could not finish. Recovery was kept active.",
            true,
            "RunWield",
        );
        return false;
    }
    const transitionValue = (transition.value || {}) as { value?: PlanFrontMatter };
    const updatedAttrs = transitionValue.value as PlanFrontMatter;
    plan.attrs = { ...plan.attrs, ...updatedAttrs };
    const refreshed = await checkoutPlanDocuments.open(projectRoot).load(plan.planName);
    if (refreshed) Object.assign(plan, refreshed);
    uiAPI.appendSystemMessage(
        action === "reset_delete"
            ? `Plan reset to draft. ${cleanupMessage}`
            : "Plan reset to draft. Recorded worktree was left untouched for manual rescue if present.",
        false,
        "RunWield",
    );
    return true;
}

/**
 * @param {Object} opts
 * @param {string} opts.projectRoot
 * @param {{ planName: string, attrs: import('@runwield/plans').PlanFrontMatter, body: string, markdown?: string }} opts.plan
 * @param {import('../../ui/tui/api.ts').UiAPI} opts.uiAPI
 * @param {PlanSessionSurface} opts.session
 * @returns {Promise<"resume" | "handled">}
 */
export async function handleOnHoldPlan({
    projectRoot,
    plan,
    uiAPI,
    session,
    runAction = (action) => action(),
}: HandleOnHoldPlanOptions): Promise<"resume" | "handled"> {
    while (plan.attrs.status === "on_hold") {
        const answer = await uiAPI.promptSelect("This plan is on hold. What would you like to do?", [
            { value: "resume", label: "Resume from hold" },
            { value: "view", label: "View plan details" },
            { value: "reset", label: "Reset status to draft" },
            { value: "cancel", label: "Cancel / Keep on hold" },
        ]);
        if (!answer || answer === "cancel") return "handled";

        if (answer === "view") {
            uiAPI.appendSystemMessage(buildPlanSummary(plan), false, "Plan");
            continue;
        }

        if (answer === "reset") {
            const reset = await runAction(() =>
                resetHeldPlanToDraft({
                    projectRoot,
                    plan,
                    uiAPI,
                }),
            );
            if (reset) {
                await session.activateForPlan(plan.planName);
                return "resume";
            }
            continue;
        }

        if (answer === "resume") {
            const restoredStatus = plan.attrs.heldFromStatus;
            if (!restoredStatus) {
                uiAPI.appendSystemMessage(
                    "Cannot resume from hold because heldFromStatus is missing. Use Reset status to draft or repair the plan metadata.",
                    true,
                    "RunWield",
                );
                continue;
            }
            const resumed = await runAction(async () => {
                const observed = await observeCheckoutPlan(projectRoot, plan);
                const check = await runResumeCheck({
                    projectRoot,
                    plan,
                    uiAPI,
                });
                uiAPI.appendSystemMessage(
                    ["Resume Check:", ...check.messages.map((message) => `- ${message}`)].join("\n"),
                    check.status !== "pass",
                    "RunWield",
                );
                if (check.status === "fail") {
                    uiAPI.appendSystemMessage(
                        "Resume Check failed. The Plan will stay on hold until you choose recovery.",
                        true,
                        "RunWield",
                    );
                    return false;
                }
                if (check.status === "warn") {
                    const proceed = await uiAPI.promptSelect(
                        "Resume Check found warnings. What would you like to do?",
                        [
                            { value: "proceed", label: "Proceed with resume" },
                            { value: "keep", label: "Keep on hold" },
                        ],
                    );
                    if (proceed !== "proceed") return false;
                }
                const updatedAttrs = await applyObservedPlanEventAndRead(projectRoot, observed, "hold_resumed", {
                    heldFromStatus: restoredStatus,
                });
                plan.attrs = { ...plan.attrs, ...updatedAttrs };
                const refreshed = await checkoutPlanDocuments.open(projectRoot).load(plan.planName);
                if (refreshed) Object.assign(plan, refreshed);
                uiAPI.appendSystemMessage(
                    `Resumed from hold. Restored status: ${plan.attrs.status}.`,
                    false,
                    "RunWield",
                );
                if (isProjectPlan(plan.attrs)) {
                    const children = await checkoutPlanDocuments.open(projectRoot).children(plan.planName);
                    if (children.length > 0) {
                        uiAPI.appendSystemMessage(formatEpicProgressSummary(children), false, "RunWield");
                    }
                }
                await session.activateForPlan(plan.planName);
                return true;
            });
            if (!resumed) continue;
            return "resume";
        }
    }
    return "resume";
}

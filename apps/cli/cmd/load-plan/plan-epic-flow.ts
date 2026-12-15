import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { epicChildOrderProblem } from "@runwield/workflow/epic-child-order";
import {
    isSequencePlan,
    projectPlanType,
    compareChildPlansByOrder,
    isTerminalArchivableStatus,
    isProjectPlan,
    isPlannedChangeClassification,
} from "@runwield/plans/format";
/**
 * @module cmd/load-plan/plan-epic-flow
 * The Epic action menu: decomposition, child selection, and done-enough.
 *
 * An Epic is never executed itself — it is decomposed into child Planned
 * Changes, and closed either when every child verifies or when the user
 * explicitly declares it done enough.
 */

import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { isInValidation } from "@runwield/plans/lifecycle";
import { resolveWorkRecordSupersessionProposalsWithUi } from "../../../tui/work-record-supersession.ts";
import { openNativeWorkRecordRecording } from "@runwield/session-runtime/host/work-records";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";
import { checkoutEpicBranches } from "@runwield/plans/checkout-epic-branches";
import { readEpicDeliveryState } from "@runwield/plans/checkout-epic-delivery";
import { confirmReviewedEpicDelivery, reconcileEpicDelivery } from "@runwield/workflow/epic-integration";
import { archiveEpicWithChildren } from "./plan-epic-archive.ts";
import { resolveSavedPlan } from "@runwield/plans/checkout-plan-resolution";
import { buildPlanSummary } from "@runwield/workflow/plan-summary";
import { readPlanExecution } from "@runwield/plans/checkout-execution";
import {
    buildEpicDoneEnoughSummary,
    buildEpicPlanSummary,
    formatChildPlanDescription,
    formatChildPlanLabel,
    formatEpicProgressSummary,
    formatNextChildLabel,
    isActionableNextChild,
    isDecomposedEpicStatus,
    isDoneEnoughEpic,
    type EpicChildPlan,
} from "./plan-epic-children.ts";
import { isHoldableStatus, isUserVerifiableStatus, markPlanUserVerified, putPlanOnHold } from "./plan-hold.ts";
import { validatePlanExecutionPolicyForReadiness } from "@runwield/session-runtime/plan-execution";
import type { PlanFrontMatter } from "@runwield/plans";
import type { UiAPI } from "../../../tui/api.ts";
import type { PlanSessionSurface } from "./plan-session-types.ts";

/** The Epic being acted on, loaded with its body for the detail view. */
export interface EpicPlanWithBody {
    planName: string;
    revision?: string;
    body: string;
    markdown: string;
    attrs: PlanFrontMatter;
}

/** Everything the Epic action menu needs to run. */
export interface HandleEpicPlanOptions {
    projectRoot: string;
    plan: EpicPlanWithBody;
    uiAPI: UiAPI;
    runSlicerAgent: PlanSessionSurface["runSlicerAgent"];
    loadChildPlan: (childPlanName: string) => Promise<void>;
    session: PlanSessionSurface;
    savedChildren?: EpicChildPlan[];
    runAction?<T>(action: () => Promise<T>): Promise<T>;
}

/**
 * @param {Object} opts
 * @param {string} opts.projectRoot
 * @param {{ planName: string, body: string, markdown: string, attrs: import('@runwield/plans').PlanFrontMatter }} opts.plan
 * @param {import('../../../tui/api.ts').UiAPI} opts.uiAPI
 * @param {PlanSessionSurface["runSlicerAgent"]} opts.runSlicerAgent
 * @param {(childPlanName: string) => Promise<void>} opts.loadChildPlan
 * @param {PlanSessionSurface} opts.session
 * @returns {Promise<"handled" | "archiving" | "continue" | "review" | "direct_review" | "architect_re_review">}
 */
export async function handleEpicPlan({
    projectRoot,
    plan,
    uiAPI,
    runSlicerAgent,
    loadChildPlan,
    session,
    savedChildren,
    runAction = (action) => action(),
}: HandleEpicPlanOptions): Promise<
    "handled" | "archiving" | "continue" | "review" | "direct_review" | "architect_re_review"
> {
    if (!isProjectPlan(plan.attrs)) return "continue";
    projectPlanType(plan.attrs);
    const sequence = isSequencePlan(plan.attrs);

    const canReconcilePublication =
        !sequence &&
        (plan.attrs.status === "reviewed" || plan.attrs.status === "validated") &&
        plan.attrs.epicCompletionMode !== "done_enough" &&
        Boolean(plan.attrs.epicDeliveryTargetBranch && plan.attrs.validatedCommit);

    const canonical = savedChildren !== undefined || checkoutPlanAccess.hasCanonicalAccess();
    const documents = checkoutPlanDocuments.open(projectRoot);
    const retainedFamily =
        canonical || sequence
            ? undefined
            : await checkoutEpicBranches.inspectRetainedFamily(projectRoot, plan.planName);
    const familyChildren = savedChildren ?? retainedFamily?.children ?? (await documents.children(plan.planName));
    const children = familyChildren
        .filter((child) => isPlannedChangeClassification(child.attrs.classification))
        .sort(compareChildPlansByOrder);
    const orderProblem = epicChildOrderProblem(children);
    if (orderProblem) uiAPI.appendSystemMessage(orderProblem, true, "RunWield");
    const hasChildren = children.length > 0;
    const pendingPublication = (
        await Promise.all(
            children.map(async (child) => {
                if (child.attrs.status !== "reviewed" && child.attrs.status !== "validated") return null;
                if (canonical) return child.attrs.worktreeId ? child : null;
                const attempt = await readPlanExecution(projectRoot, {
                    planName: child.name,
                    planId: child.attrs.planId,
                });
                return attempt ? child : null;
            }),
        )
    ).filter((child) => child !== null);
    const gateState =
        !sequence &&
        hasChildren &&
        !isDoneEnoughEpic(plan) &&
        pendingPublication.length === 0 &&
        ["ready_for_work", "implemented", "reviewed", "validated"].includes(plan.attrs.status)
            ? await readEpicDeliveryState(projectRoot, plan.planName)
            : null;
    const openRepairDrafts =
        gateState?.children.filter(({ openRepairDraft }) => openRepairDraft).map(({ name }) => name) ?? [];
    const epicGateReady = Boolean(gateState?.allSettled);
    const epicGateRetryReady =
        Boolean(gateState?.head) &&
        openRepairDrafts.length > 0 &&
        (gateState?.children.every(({ settled, openRepairDraft }) => settled || openRepairDraft) ?? false);
    const isApprovedEpic = plan.attrs.status === "approved";
    const hasLegacyExecutableEpicStatus =
        ["in_progress", "failed"].includes(plan.attrs.status) || isInValidation(plan.attrs.status);
    const canPickChild =
        hasChildren &&
        (sequence
            ? plan.attrs.status === "ready_for_work"
            : isDecomposedEpicStatus(plan.attrs) || isApprovedEpic || hasLegacyExecutableEpicStatus);
    let epicReadinessRecorded = false;

    async function ensureEpicReadinessPassed() {
        if (plan.attrs.status !== "approved" || epicReadinessRecorded) return true;
        if (!validatePlanExecutionPolicyForReadiness(plan, uiAPI)) return false;
        const updatedAttrs = await checkoutPlanLifecycle.applyObservedEventAndRead(
            projectRoot,
            await checkoutPlanLifecycle.observe(projectRoot, plan),
            "epic_readiness_passed",
        );
        plan.attrs = { ...plan.attrs, ...updatedAttrs };
        const refreshed = await checkoutPlanDocuments.open(projectRoot).load(plan.planName);
        if (refreshed) Object.assign(plan, refreshed);
        epicReadinessRecorded = true;
        uiAPI.appendSystemMessage(
            `PROJECT Epic ready for decomposition or child plan selection: ${plan.planName}`,
            false,
            "RunWield",
        );
        return true;
    }

    if (hasChildren) {
        uiAPI.appendSystemMessage(formatEpicProgressSummary(children), false, "RunWield");
    }
    if (epicGateRetryReady) {
        uiAPI.appendSystemMessage(
            `Open integration repair drafts: ${openRepairDrafts.join(", ")}. ` +
                `Report: ${plan.attrs.epicIntegrationReport || "No report recorded"}. ` +
                "Retry the integration gate or plan the repair child.",
            false,
            "RunWield",
        );
    }
    if (pendingPublication.length > 0) {
        for (const child of pendingPublication) {
            uiAPI.appendSystemMessage(
                `Publication is still pending for ${child.name}. Its checks passed, but delivery has not finished. Choose Resume publication to continue.`,
                false,
                "RunWield",
            );
        }
    } else if (isDoneEnoughEpic(plan)) {
        const summary = plan.attrs.epicDoneEnoughSummary ? ` ${plan.attrs.epicDoneEnoughSummary}` : "";
        uiAPI.appendSystemMessage(
            `This Epic is marked done enough for now.${summary} Remaining child plans stay visible and loadable.`,
            false,
            "RunWield",
        );
    }

    const canReviewWithArchitect =
        plan.attrs.status === "draft" ||
        (sequence && plan.attrs.status === "approved") ||
        (sequence &&
            plan.attrs.status === "ready_for_work" &&
            children.every((child) => ["draft", "approved", "ready_for_work"].includes(child.attrs.status)));
    const canDirectReview =
        !sequence &&
        (plan.attrs.status === "draft" || plan.attrs.status === "approved" || plan.attrs.status === "ready_for_work");
    const canSendBackToArchitect =
        !sequence && ["ready_for_decomposition", "ready_for_work"].includes(plan.attrs.status);
    const canOpenSlicer =
        !sequence &&
        (isApprovedEpic ||
            hasLegacyExecutableEpicStatus ||
            plan.attrs.status === "ready_for_decomposition" ||
            plan.attrs.status === "ready_for_work");

    if (canReviewWithArchitect) {
        const action = sequence
            ? "Review the Sequence and all children with Planner."
            : "Open Epic review or resume planning with Architect.";
        uiAPI.appendSystemMessage(
            `This PROJECT ${sequence ? "Sequence" : "Epic"} contains child Plans. ${action}`,
            false,
            "RunWield",
        );
    } else if (!hasChildren) {
        uiAPI.appendSystemMessage("This PROJECT Epic has no child plans yet.", false, "RunWield");
    }

    while (true) {
        /** @type {Array<{ value: string, label: string }>} */
        const epicOptions = [
            ...(canReconcilePublication ? [{ value: "resume_publication", label: "Resume Epic publication" }] : []),
            ...pendingPublication.map((child) => ({
                value: `publish:${child.name}`,
                label: `Resume publication: ${child.name}`,
            })),
            ...(canPickChild ? [{ value: "pick_child", label: "Pick a child Planned Change plan" }] : []),
            ...(canDirectReview ? [{ value: "direct_review", label: "Open Epic review" }] : []),
            ...(canReviewWithArchitect
                ? [
                      {
                          value: "review",
                          label: sequence ? "Review Sequence with Planner" : "Resume planning with Architect",
                      },
                  ]
                : []),
            ...(canSendBackToArchitect
                ? [{ value: "architect_re_review", label: "Send back to Architect for re-review" }]
                : []),
            ...(canOpenSlicer ? [{ value: "slicer", label: "Open or resume Slicer decomposition" }] : []),
            ...((epicGateReady || epicGateRetryReady) && session.runEpicIntegrationGate
                ? [
                      {
                          value: "integration_gate",
                          label: epicGateReady
                              ? "Run the integration gate on the Epic branch"
                              : "Retry the integration gate",
                      },
                  ]
                : []),
            ...(hasChildren && (plan.attrs.status === "ready_for_work" || plan.attrs.status === "implemented")
                ? [{ value: "done_enough", label: `Mark ${sequence ? "Sequence" : "Epic"} done enough for now` }]
                : []),
            ...(isUserVerifiableStatus(plan.attrs.status)
                ? [
                      {
                          value: "user_verify",
                          label: "Mark Epic as User Verified (user attestation; no Workflow Validation claim)",
                      },
                  ]
                : []),
            ...(isHoldableStatus(plan.attrs.status) ? [{ value: "hold", label: "Put Epic on hold" }] : []),
            ...(isTerminalArchivableStatus(plan.attrs.status) && pendingPublication.length === 0
                ? [{ value: "archive_epic", label: "Archive Epic" }]
                : []),
            { value: "view", label: "View Epic details" },
            { value: "cancel", label: "Cancel" },
        ];

        const answer = await uiAPI.promptSelect("What would you like to do with this Epic?", epicOptions);
        if (!answer || answer === "cancel") return "handled";

        if (answer === "resume_publication" && canReconcilePublication) {
            try {
                await runAction(async () => {
                    const result =
                        plan.attrs.status === "reviewed"
                            ? await confirmReviewedEpicDelivery(projectRoot, plan.planName, plan.attrs)
                            : await reconcileEpicDelivery(projectRoot, plan.planName);
                    if (result?.status === "verified") {
                        const record = await openNativeWorkRecordRecording(projectRoot).automatic(plan.planName);
                        if (record.status === "failed") uiAPI.appendSystemMessage(record.message, true, "RunWield");
                    }
                });
                await loadChildPlan(plan.planName);
                return "handled";
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                uiAPI.appendSystemMessage(`Could not reconcile Epic publication: ${message}`, true, "RunWield");
                continue;
            }
        }

        const publicationChild = pendingPublication.find((child) => answer === `publish:${child.name}`);
        if (publicationChild) {
            await loadChildPlan(publicationChild.name);
            return "handled";
        }

        if (answer === "view") {
            uiAPI.appendSystemMessage(buildEpicPlanSummary(plan, children), false, "Plan");
            continue;
        }

        if (answer === "integration_gate" && session.runEpicIntegrationGate) {
            const gate = await runAction(async () => {
                await session.activateForPlan(plan.planName);
                return await session.runEpicIntegrationGate!(plan.planName);
            });
            if (gate.kind === "findings" && gate.repairChild.childPlanName) {
                await loadChildPlan(gate.repairChild.childPlanName);
            } else if (gate.kind === "not_ready" || gate.kind === "paused") {
                uiAPI.appendSystemMessage(gate.reason, false, "RunWield");
            }
            return "handled";
        }

        if (answer === "hold") {
            await runAction(() => putPlanOnHold({ projectRoot, plan, uiAPI }));
            return "handled";
        }

        if (answer === "user_verify") {
            await runAction(() =>
                markPlanUserVerified({
                    projectRoot,
                    plan,
                    uiAPI,
                    session,
                }),
            );
            return "handled";
        }

        if (answer === "archive_epic") {
            const archived = await runAction(() => archiveEpicWithChildren({ projectRoot, plan, uiAPI }));
            if (archived) return "archiving";
            continue;
        }

        if (answer === "direct_review") {
            return "direct_review";
        }

        if (answer === "review") {
            return "review";
        }

        if (answer === "architect_re_review" && canSendBackToArchitect) {
            return "architect_re_review";
        }

        if (answer === "slicer") {
            await runAction(async () => {
                if (!(await ensureEpicReadinessPassed())) return;
                await session.activateForPlan(plan.planName);
                await runSlicerAgent({ planName: plan.planName, triageMeta: plan.attrs });
            });
            return "handled";
        }

        if (answer === "done_enough") {
            const observed = await checkoutPlanLifecycle.observe(projectRoot, plan);
            const summary = buildEpicDoneEnoughSummary(children);
            uiAPI.appendSystemMessage(
                [
                    formatEpicProgressSummary(children),
                    "Marking this Epic done enough closes it without claiming verification.",
                    "Unverified child plans remain visible and loadable.",
                ].join("\n"),
                false,
                "RunWield",
            );
            const confirm = await uiAPI.promptSelect("Mark this Epic done enough for now?", [
                { value: "confirm", label: "Yes, mark done enough for now" },
                { value: "cancel", label: "Cancel" },
            ]);
            if (confirm !== "confirm") {
                uiAPI.appendSystemMessage("Epic done-enough update canceled.", false, "RunWield");
                continue;
            }
            const updatedAttrs = await runAction(() =>
                checkoutPlanLifecycle.applyObservedEventAndRead(projectRoot, observed, "epic_done_enough", {
                    epicDoneEnoughSummary: summary,
                }),
            );
            plan.attrs = { ...plan.attrs, ...updatedAttrs };
            uiAPI.appendSystemMessage(
                `Epic marked done enough for now. ${plan.attrs.epicDoneEnoughSummary || summary}`,
                false,
                "RunWield",
            );
            const workRecordResult = await runAction(() =>
                openNativeWorkRecordRecording(projectRoot).automatic(plan.planName),
            );
            if (workRecordResult.status !== "skipped" || workRecordResult.reason !== "parent_not_terminal") {
                uiAPI.appendSystemMessage(workRecordResult.message, workRecordResult.status === "failed", "RunWield");
            }
            if (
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
            continue;
        }

        if (answer === "pick_child") {
            while (true) {
                const nextChild = orderProblem ? undefined : children.find(isActionableNextChild);
                const childOptions = [
                    ...(nextChild
                        ? [
                              {
                                  value: "__next_child__",
                                  label: formatNextChildLabel(nextChild),
                                  description: formatChildPlanDescription(nextChild),
                              },
                          ]
                        : []),
                    ...children.map((child) => ({
                        value: child.name,
                        label: formatChildPlanLabel(child),
                        description: formatChildPlanDescription(child),
                    })),
                ];
                const childPlanName = await uiAPI.promptSelect("Load child Plan:", childOptions);
                if (!childPlanName) break;
                if (childPlanName === "__next_child__") {
                    if (!nextChild) break;
                    await loadChildPlan(nextChild.name);
                    return "handled";
                }

                const child = children.find((candidate) => candidate.name === childPlanName);
                if (!child) break;

                while (true) {
                    const childAction = await uiAPI.promptSelect(
                        "What would you like to do with this Planned Change?",
                        [
                            { value: "load", label: "Load this Planned Change" },
                            { value: "view", label: "View Planned Change details" },
                            { value: "back", label: "Back to child list" },
                        ],
                    );
                    if (!childAction || childAction === "back") break;

                    if (childAction === "load") {
                        await loadChildPlan(String(childPlanName));
                        return "handled";
                    }

                    if (childAction === "view") {
                        try {
                            const childPlan = canonical
                                ? await checkoutPlanDocuments.open(projectRoot).menu(child)
                                : (await resolveSavedPlan(projectRoot, String(childPlanName))).plan;
                            uiAPI.appendSystemMessage(
                                `Planned Change: ${childPlan.planName}\n\n${buildPlanSummary(childPlan)}`,
                                false,
                                "Plan",
                            );
                        } catch (err) {
                            const message = err instanceof Error ? err.message : String(err);
                            uiAPI.appendSystemMessage(
                                `Could not load Planned Change details for ${String(childPlanName)}: ${message}`,
                                false,
                                "RunWield",
                            );
                            break;
                        }
                    }
                }
            }
        }
    }
}

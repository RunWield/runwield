import { agentRegistry } from "@runwield/agents";
import {
    canTransition,
    isClosed,
    isComplete,
    isUserVerifiedWithoutChanges,
    PlanStatuses,
    resetReturnsToDraft,
} from "@runwield/plan-lifecycle";
import {
    canResetPlanExecution,
    openPlanStore,
    PlanInUse,
    planRevision,
    type Plan,
    type PlanSummary,
    type PlanStore,
    type PlanWriter,
} from "@runwield/plan-store";
import { getWorktreeReviewDiff, projectGit, type Project } from "@runwield/projects";
import type { DirectReviewIntent } from "@runwield/session-runtime/saved-plan-review";
import { withReviewWriter } from "@runwield/session-runtime/plan-review";
import { epicChildOrderProblem } from "@runwield/workflow/epic-child-order";
import {
    checkPlanResume,
    executePlanAction,
    loadPlanActionEvidence,
    preparePlanWorktreeReset,
    type PlanActionEvidence,
    type PlanActionRequest,
} from "@runwield/workflow/plan-actions";
import { changedPlanAccepted, changedPlanPrompt, confirmChangedPlan } from "@runwield/workflow/plan-changed-text";
import { planTakeoverPrompt, takeoverConfirmed } from "@runwield/workflow/plan-takeover";
import { planningAgentForPlan } from "@runwield/workflow/routing";
import type { SelectOption, UiAPI } from "../../../tui/api.ts";
import { compareChildren, comparePlans, planPicker } from "./plan-picker.ts";

type PlanMenuUi = Pick<UiAPI, "appendSystemMessage" | "promptSelect" | "promptText">;
type Plans = PlanStore["plans"];

type LifecycleAction = Pick<
    PlanActionRequest,
    | "action"
    | "holdReason"
    | "acceptResumeWarnings"
    | "userVerificationNote"
    | "closedWithoutVerificationReason"
    | "confirmedWorktreeRevision"
>;

interface PlanWorkflows {
    leaveDraft?(): Promise<void>;
    getDraftWriter?(planId: string): PlanWriter | undefined;
    review(plan: Plan, intent: DirectReviewIntent): Promise<void>;
    execute(plan: Plan, evidence: PlanActionEvidence): Promise<void>;
    validate(plan: Plan): Promise<void>;
    followUp?(plan: Plan, confirm: (owner: string) => Promise<boolean>): Promise<void>;
    decompose(plan: Plan): Promise<void>;
    integrate(plan: Plan): Promise<void>;
    reconcileEpicDelivery(plan: Plan, confirm: (owner: string) => Promise<boolean>): Promise<Plan>;
}

function confirmTakeover(ui: PlanMenuUi, plan: Plan) {
    return async (owner: string) => {
        const { prompt, options } = planTakeoverPrompt(plan.name, owner);
        return takeoverConfirmed(await ui.promptSelect(prompt, options));
    };
}

async function withWriter<T>(
    plans: Plans,
    plan: Plan,
    ui: PlanMenuUi,
    action: (writer: PlanWriter) => Promise<T>,
    retained?: PlanWriter,
) {
    try {
        const confirm = confirmTakeover(ui, plan);
        return await withReviewWriter(plans, plan, "load-plan", (_name, owner) => confirm(owner), action, retained);
    } catch (error) {
        if (!(error instanceof PlanInUse)) throw error;
        ui.appendSystemMessage(error.message, false, "RunWield");
    }
}

async function confirmCurrentBody(plans: Plans, plan: Plan, ui: PlanMenuUi): Promise<Plan | undefined> {
    const initial = await plans.review(plan.id);
    if (planRevision({ ...initial.plan, body: plan.body }) !== planRevision(plan)) {
        throw new Error("Plan changed. Open the current Plan before continuing.");
    }
    if (!initial.changed) return initial.plan;
    return withWriter(plans, plan, ui, (writer) =>
        confirmChangedPlan(plans, writer, async (current) => {
            ui.appendSystemMessage(current.body, false, current.name);
            const { prompt, options } = changedPlanPrompt(current.name);
            return changedPlanAccepted(await ui.promptSelect(prompt, options));
        }),
    );
}

async function actionEvidence(project: Project, plan: Plan) {
    const observed = await loadPlanActionEvidence(project.root, plan.id);
    if (observed.kind !== "success") throw new Error(observed.message);
    if (observed.evidence.revision !== planRevision(plan))
        throw new Error("Plan changed. Open the current Plan before continuing.");
    return observed.evidence;
}

async function runLifecycleAction(
    project: Project,
    plan: Plan,
    ui: PlanMenuUi,
    action: LifecycleAction,
    writer?: PlanWriter,
) {
    const evidence = await actionEvidence(project, plan);
    const result = await executePlanAction(
        project.root,
        {
            planId: plan.id,
            expectedRevision: evidence.revision,
            expectedStatus: evidence.status,
            expectedWorktree: evidence.worktree,
            ...action,
        },
        confirmTakeover(ui, plan),
        writer,
    );
    ui.appendSystemMessage(result.message, result.kind !== "success", "RunWield");
    return result.kind === "success";
}

/** What moves the Plan forward from its current status. The first one is what Enter picks. */
function nextStepOptions(plan: Plan, children: PlanSummary[], canFollowUp: boolean): SelectOption[] {
    const { status, execution, executionResetPending } = plan.state;
    const worktree = execution?.mode === "worktree";
    const openChild = children.length ? [{ value: "children", label: "Open a child Plan" }] : [];
    const validate = { value: "validate", label: "Continue validation and publication" };
    if (plan.archived) return openChild;
    if (isUserVerifiedWithoutChanges(plan.state) && plan.validationCheckpoint)
        return [{ value: "validate", label: "Finish recording completion" }, ...openChild];
    if (isClosed(status)) return openChild;
    if (status === PlanStatuses.DRAFT) return [{ value: "plan", label: "Resume planning" }, ...openChild];
    if (status === PlanStatuses.ON_HOLD)
        return executionResetPending ? openChild : [{ value: "resume", label: "Resume Plan" }, ...openChild];
    if (plan.type === "change") {
        switch (status) {
            case PlanStatuses.APPROVED:
            case PlanStatuses.READY_FOR_WORK:
                return [{ value: "execute", label: "Execute Plan" }, ...openChild];
            case PlanStatuses.IN_PROGRESS:
            case PlanStatuses.FAILED:
                return [{ value: "execute", label: "Resume execution" }, ...openChild];
            case PlanStatuses.IMPLEMENTED:
            case PlanStatuses.REVIEWED:
                return [
                    validate,
                    ...(canFollowUp && worktree ? [{ value: "follow_up", label: "Continue with Engineer" }] : []),
                    ...openChild,
                ];
        }
        return openChild;
    }
    if (plan.type === "epic") {
        if (status === PlanStatuses.READY_FOR_DECOMPOSITION)
            return [{ value: "slicer", label: "Split Epic into child Plans" }, ...openChild];
        if (status === PlanStatuses.REVIEWED)
            return [{ value: "confirm_delivery", label: "Check Epic delivery on the target branch" }, ...openChild];
        if (children.length && (status === PlanStatuses.IN_PROGRESS || status === PlanStatuses.IMPLEMENTED)) {
            const integrate = { value: "integrate", label: "Run Epic integration review" };
            // The integration review cannot run while a child still needs work.
            return children.every((child) => child.status && isClosed(child.status))
                ? [integrate, ...openChild]
                : [...openChild, integrate];
        }
    }
    return status === PlanStatuses.IMPLEMENTED || status === PlanStatuses.REVIEWED
        ? [validate, ...openChild]
        : openChild;
}

const STOP_OR_FINISH = "stop_or_finish";

/** Ways to stop or finish an open Plan. */
function finishOptions(plan: Plan): SelectOption[] {
    const { status, executionId } = plan.state;
    if (plan.archived || isClosed(status)) return [];
    const finish: SelectOption[] = [];
    if (status !== PlanStatuses.ON_HOLD) finish.push({ value: "hold", label: "Put Plan on hold" });
    // Drafts have no approved work to verify. Failed and held Plans must resume first.
    if (!new Set<string>([PlanStatuses.DRAFT, PlanStatuses.ON_HOLD, PlanStatuses.FAILED]).has(status))
        finish.push({ value: "verify", label: "Mark as User Verified" });
    if (status !== PlanStatuses.DRAFT || executionId)
        finish.push({ value: "close", label: "Close without verification" });
    else if (!plan.parentId) finish.push({ value: "archive", label: "Archive Plan" });
    return finish;
}

/** List the next step first, then ways to inspect the Plan, undo work, and finally stop or finish it. */
function menuOptions(plan: Plan, children: PlanSummary[], canFollowUp: boolean, textChanged: boolean): SelectOption[] {
    const { status, execution, executionResetPending } = plan.state;
    const next = nextStepOptions(plan, children, canFollowUp);
    if (plan.archived) return next;
    if (isClosed(status)) return plan.parentId ? next : [...next, { value: "archive", label: "Archive Plan" }];

    const inspect: SelectOption[] = [
        { value: "review", label: textChanged ? "Review Plan and its changed text" : "Review Plan" },
    ];
    if (execution?.mode === "worktree") inspect.push({ value: "inspect", label: "Inspect execution worktree" });

    const undo: SelectOption[] = [];
    if (planningAction(plan)) undo.push({ value: "return_to_planning", label: "Return to planning" });
    if (canResetPlanExecution(plan)) {
        const label = resetReturnsToDraft(plan.state)
            ? "Reset worktree and return Plan to draft"
            : "Reset execution worktree to baseline";
        const reset = { value: "reset_worktree", label };
        // An unfinished reset must be confirmed again before anything else can continue.
        if (executionResetPending) next.unshift(reset);
        else undo.push(reset);
    }

    const finish = finishOptions(plan);
    return [
        ...next,
        ...inspect,
        ...undo,
        ...(finish.length > 1 ? [{ value: STOP_OR_FINISH, label: "Stop or finish this Plan" }] : finish),
    ];
}

/** The lifecycle action that makes this Plan a draft without discarding files, if one is available. */
function planningAction(plan: Plan) {
    const { state, type } = plan;
    const { status } = state;
    if (status === PlanStatuses.ON_HOLD && state.executionId) return;
    if (status === PlanStatuses.READY_FOR_WORK && type === "sequence") return;
    if (status === PlanStatuses.READY_FOR_DECOMPOSITION && type !== "epic") return;
    if ((status === PlanStatuses.IN_PROGRESS || status === PlanStatuses.IMPLEMENTED) && type !== "change") return;
    return (["return_to_planning", "reset_to_draft"] as const).find((action) => canTransition(state, { type: action }));
}

function pickPlan(ui: PlanMenuUi, label: string, entries: PlanSummary[]) {
    const { options, layout } = planPicker(entries);
    return ui.promptSelect(label, options, { layout, persistResult: false });
}

/** Pick an Epic child. The next child that still needs work comes first when the saved order is clear. */
async function pickEpicChild(ui: PlanMenuUi, label: string, children: PlanSummary[]) {
    const next = children.find(({ status }) => status && !isClosed(status));
    if (!next) return pickPlan(ui, label, children);
    const problem = epicChildOrderProblem(children.map(({ name, order }) => ({ name, attrs: { order } })));
    if (problem) {
        ui.appendSystemMessage(problem, false, "RunWield");
        return pickPlan(ui, label, children);
    }
    const { options, layout } = planPicker(children);
    const shortcut = { value: "next_child", label: `Work on next incomplete child — ${next.title}` };
    const selected = await ui.promptSelect(label, [shortcut, ...options], { layout, persistResult: false });
    return selected === shortcut.value ? next.id : selected;
}

async function showWorktreeChanges(project: Project, plan: Plan, ui: PlanMenuUi) {
    const worktree = await projectGit.worktree(project, plan.id);
    const execution = plan.state.execution;
    if (!worktree || execution?.mode !== "worktree") throw new Error("The saved execution worktree is unavailable.");
    const diff = await getWorktreeReviewDiff(
        worktree.path,
        execution.baseBranch,
        `refs/heads/${execution.baseBranch}`,
        execution.targetCommit,
    );
    ui.appendSystemMessage(
        `Worktree ${worktree.path}\nBranch ${worktree.branch}\n\n${diff || "No implementation changes."}`,
        false,
        plan.name,
    );
}

/** Run one menu choice. Reports when the user cancels its question, so the menu can open again. */
async function runMenuAction(
    project: Project,
    plan: Plan,
    action: string | null,
    ui: PlanMenuUi,
    workflows: PlanWorkflows,
): Promise<"canceled" | void> {
    const { plans } = openPlanStore(project);
    const finishDraft = async (ready: Plan, outcome: LifecycleAction) => {
        const writer = workflows.getDraftWriter?.(ready.id);
        if (!writer) return runLifecycleAction(project, ready, ui, outcome);
        await withWriter(
            plans,
            ready,
            ui,
            async (current) => {
                if (await runLifecycleAction(project, ready, ui, outcome, current)) await workflows.leaveDraft?.();
            },
            writer,
        );
    };
    switch (action) {
        case "plan":
            return workflows.review(plan, "resume");
        case "return_to_planning": {
            const action = planningAction(plan);
            if (!action) return;
            const { status, execution } = plan.state;
            const worktree = execution?.mode === "worktree";
            const started = status === PlanStatuses.IN_PROGRESS || status === PlanStatuses.IMPLEMENTED;
            const agent = agentRegistry.displayName(planningAgentForPlan(plan), project.root);
            const files = worktree
                ? ` ${agent} continues in the Plan's worktree. Its commits and uncommitted changes stay.`
                : started
                  ? " No execution worktree is recorded, so existing files stay as they are."
                  : "";
            const confirmed = await ui.promptSelect(
                `Return ${plan.name} to planning? This clears its approval, makes it a draft, and opens it with ${agent}.${files}`,
                [
                    { value: "cancel", label: "Keep current status" },
                    { value: "confirm", label: "Return to planning" },
                ],
            );
            if (confirmed !== "confirm") return "canceled";
            // The review checks the worktree before it changes the Plan.
            if (worktree) return workflows.review(plan, "replan");
            if (await runLifecycleAction(project, plan, ui, { action }))
                await workflows.review(await plans.get(plan.id), "resume");
            return;
        }
        case "archive": {
            const writer = workflows.getDraftWriter?.(plan.id);
            await plans.archive(plan.id, plan, writer);
            if (writer) await workflows.leaveDraft?.();
            ui.appendSystemMessage(`Archived ${plan.name}.`, false, "RunWield");
            return;
        }
        case "reset_worktree": {
            const { cwd, revision } = await preparePlanWorktreeReset(project, plan);
            const outcome = resetReturnsToDraft(plan.state) ? " and return the Plan to draft, clearing approval" : "";
            const confirmed = await ui.promptSelect(
                `Reset ${plan.name}'s execution worktree to its saved baseline${outcome}? This discards later commits and changes, including untracked files, in ${cwd}.`,
                [
                    { value: "cancel", label: "Keep worktree changes" },
                    { value: "confirm", label: "Reset execution worktree" },
                ],
            );
            if (confirmed !== "confirm") return "canceled";
            await runLifecycleAction(project, plan, ui, {
                action: "reset_worktree",
                confirmedWorktreeRevision: revision,
            });
            return;
        }
        case "review":
            return workflows.review(plan, "review");
        case "execute": {
            const ready = await confirmCurrentBody(plans, plan, ui);
            if (ready) await workflows.execute(ready, await actionEvidence(project, ready));
            return;
        }
        case "slicer": {
            const ready = await confirmCurrentBody(plans, plan, ui);
            if (ready) await workflows.decompose(ready);
            return;
        }
        case "validate": {
            const ready = await confirmCurrentBody(plans, plan, ui);
            if (ready) await workflows.validate(ready);
            return;
        }
        case "follow_up": {
            const ready = await confirmCurrentBody(plans, plan, ui);
            if (ready) await workflows.followUp?.(ready, confirmTakeover(ui, ready));
            return;
        }
        case "confirm_delivery": {
            const ready = await confirmCurrentBody(plans, plan, ui);
            if (!ready) return;
            const saved = await workflows.reconcileEpicDelivery(ready, confirmTakeover(ui, ready));
            if (saved.state.status !== PlanStatuses.VERIFIED)
                ui.appendSystemMessage(
                    "The target branch does not yet contain the reviewed Epic commit.",
                    false,
                    "RunWield",
                );
            return;
        }
        case "integrate": {
            const ready = await confirmCurrentBody(plans, plan, ui);
            if (ready) await workflows.integrate(ready);
            return;
        }
        case "hold": {
            const reason = await ui.promptText("Why are you putting this Plan on hold?", { allowEmpty: true });
            if (reason === null) return "canceled";
            await finishDraft(plan, { action: "put_on_hold", holdReason: reason });
            return;
        }
        case "resume": {
            const check = await checkPlanResume(project, plan.id);
            if (!check.ok) throw new Error(check.failures.join("\n"));
            if (check.warnings.length) {
                const resume = await ui.promptSelect(check.warnings.join("\n"), [
                    { value: "cancel", label: "Keep on hold" },
                    { value: "resume", label: "Resume Plan" },
                ]);
                if (resume !== "resume") return "canceled";
            }
            const ready = await confirmCurrentBody(plans, plan, ui);
            if (ready) {
                const resumed = await runLifecycleAction(project, ready, ui, {
                    action: "resume_from_hold",
                    acceptResumeWarnings: check.warnings.length > 0,
                });
                if (resumed) await runSavedPlanMenu(project, plan.id, ui, workflows);
            }
            return;
        }
        case "verify": {
            const ready = await confirmCurrentBody(plans, plan, ui);
            if (!ready) return;
            const note = await ui.promptText("What did you verify?", { allowEmpty: false });
            if (!note?.trim()) return "canceled";
            await finishDraft(ready, { action: "user_verify", userVerificationNote: note });
            return;
        }
        case "close": {
            const prompt = "Why are you closing this Plan without verification?";
            const reason = await ui.promptText(
                plan.state.execution?.mode === "worktree"
                    ? `${prompt} RunWield will keep the execution worktree and any unpublished changes.`
                    : prompt,
                { allowEmpty: false },
            );
            if (!reason?.trim()) return "canceled";
            await finishDraft(plan, {
                action: "close_without_verification",
                closedWithoutVerificationReason: reason,
            });
        }
    }
}

export async function runSavedPlanMenu(
    project: Project,
    ref: string | undefined,
    ui: PlanMenuUi,
    workflows: PlanWorkflows,
) {
    const { plans } = openPlanStore(project);
    let entries: PlanSummary[] | undefined;
    if (!ref) {
        entries = await plans.summaries();
        const topLevel = entries.filter((entry) => !entry.parentId);
        if (!topLevel.length) {
            ui.appendSystemMessage("There are no saved Plans in this Project.", false, "RunWield");
            return;
        }
        ref = (await pickPlan(ui, "Load Plan", topLevel.sort(comparePlans))) ?? undefined;
        if (!ref) return;
    }
    let plan = await plans.get(ref, { refreshTitle: true });
    entries ??= plan.type === "change" ? [] : await plans.summaries();
    let action: string | null;
    let described: string | undefined;
    while (true) {
        const children = entries.filter((entry) => entry.parentId === plan.id);
        const { state } = plan;
        const status = state.status.replaceAll("_", " ");
        const details = [
            `${plan.name} · ${status}${plan.archived ? " · archived" : ""}`,
            state.progress,
            state.holdReason,
        ];
        if (isUserVerifiedWithoutChanges(state)) {
            details.push("No repository files changed. Checks, reviews, and publication did not run.");
        } else if (
            state.executionId ||
            state.validation.status !== "pending" ||
            state.publication.status !== "pending"
        ) {
            details.push(
                `Validation ${state.validation.status} · publication ${state.publication.status.replaceAll("_", " ")}`,
            );
            if (state.publication.status === "published") {
                details.push(`Published ${state.publication.commit} to ${state.publication.landingBranch}.`);
            }
        }
        if (
            plan.type === "sequence" &&
            children.some(({ status }) => status === PlanStatuses.USER_VERIFIED) &&
            children.every(({ status }) => status !== null && isComplete(status))
        )
            details.push("All children complete");
        const description = details.filter(Boolean).join("\n");
        // Coming back to the same menu does not repeat its description.
        if (description !== described) ui.appendSystemMessage(description, false, "RunWield");
        described = description;
        const textChanged =
            !plan.archived &&
            state.status !== PlanStatuses.DRAFT &&
            !isClosed(state.status) &&
            (await plans.review(plan.id)).changed;
        const choices = menuOptions(plan, children, Boolean(workflows.followUp), textChanged);
        if (!choices.length) return;
        action = await ui.promptSelect(`Work on ${plan.name}`, choices);
        if (!choices.some(({ value }) => value === action)) return;
        if (action === STOP_OR_FINISH) {
            const finish = finishOptions(plan);
            action = await ui.promptSelect(`Stop or finish ${plan.name}`, finish);
            if (!finish.some(({ value }) => value === action)) continue;
        }
        if (action === "inspect") {
            await showWorktreeChanges(project, plan, ui);
            plan = await plans.get(plan.id, { refreshTitle: true });
            continue;
        }
        if (action !== "children") {
            if ((await runMenuAction(project, plan, action, ui, workflows)) !== "canceled") return;
            plan = await plans.get(plan.id, { refreshTitle: true });
            continue;
        }
        const pickChild = plan.type === "epic" && !plan.archived ? pickEpicChild : pickPlan;
        const child = await pickChild(ui, "Open child Plan", children.sort(compareChildren));
        if (!child) continue;
        plan = await plans.get(child, { refreshTitle: true });
    }
}

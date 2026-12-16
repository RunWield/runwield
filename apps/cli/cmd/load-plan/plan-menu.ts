import { isComplete, resetReturnsToDraft } from "@runwield/plan-lifecycle";
import {
    canResetPlanExecution,
    openPlanStore,
    PlanInUse,
    planRevision,
    type Entry,
    type Plan,
    type PlanSummary,
    type PlanStore,
    type PlanWriter,
} from "@runwield/plan-store";
import { getWorktreeReviewDiff, projectGit, type Project } from "@runwield/projects";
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
    review(plan: Plan, intent: "review" | "resume" | "replan"): Promise<void>;
    execute(plan: Plan, evidence: PlanActionEvidence): Promise<void>;
    validate(plan: Plan): Promise<void>;
    followUp?(plan: Plan, confirm: (owner: string) => Promise<boolean>): Promise<void>;
    decompose(plan: Plan): Promise<void>;
    integrate(plan: Plan): Promise<void>;
    reconcileEpicDelivery(plan: Plan, confirm: (owner: string) => Promise<boolean>): Promise<Plan>;
}

function confirmTakeover(ui: PlanMenuUi, plan: Plan) {
    return async (owner: string) =>
        (await ui.promptSelect(`"${plan.name}" is in use by ${owner}. Take over this Plan?`, [
            { value: "cancel", label: "Cancel" },
            { value: "takeover", label: "Take over Plan" },
        ])) === "takeover";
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
    return withWriter(plans, plan, ui, async (writer) => {
        let review = await plans.review(plan.id);
        while (review.changed) {
            ui.appendSystemMessage(review.plan.body, false, review.plan.name);
            const accepted = await ui.promptSelect("The Plan changed after approval. Accept the current text?", [
                { value: "cancel", label: "Leave the Plan paused" },
                { value: "accept", label: "Accept changed Plan" },
            ]);
            try {
                const result = await plans.decideDeviation(
                    plan.id,
                    review.hash,
                    accepted === "accept" ? "Accepted by the user in load-plan." : null,
                    writer,
                );
                return accepted === "accept" ? result : undefined;
            } catch (error) {
                const latest = await plans.review(plan.id);
                if (latest.hash === review.hash) throw error;
                review = latest;
            }
        }
        return review.plan;
    });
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

function menuOptions(plan: Plan, children: Entry[], canFollowUp: boolean): SelectOption[] {
    const { status } = plan.state;
    const childOption = { value: "children", label: "Open a child Plan" };
    const options: SelectOption[] = [];
    if (children.length && (status !== "draft" || plan.archived)) options.push(childOption);
    if (plan.archived) return options;
    if (isComplete(status) || status === "closed_without_verification") {
        if (!plan.parentId) options.push({ value: "archive", label: "Archive Plan" });
        return options;
    }
    if (status === "draft") options.push({ value: "plan", label: "Resume planning" });
    if (plan.state.execution?.mode === "worktree") {
        options.push({ value: "inspect", label: "Inspect execution worktree" });
        if (canResetPlanExecution(plan)) {
            const label = resetReturnsToDraft(plan.state)
                ? "Reset worktree and return Plan to draft"
                : "Reset execution worktree to baseline";
            options.push({ value: "reset_worktree", label });
        }
    } else if (plan.type === "change" && (status === "in_progress" || status === "implemented")) {
        options.push({ value: "reset_draft", label: "Return Plan to draft without changing files" });
    }

    if (plan.type === "epic" && status === "ready_for_decomposition")
        options.push({ value: "slicer", label: "Split Epic into child Plans" });
    if (status === "on_hold") {
        if (!plan.state.executionResetPending) options.push({ value: "resume", label: "Resume Plan" });
        if (!plan.state.executionId) options.push({ value: "reset_draft", label: "Reset Plan to draft" });
    } else {
        if (plan.type === "change" && ["approved", "ready_for_work", "in_progress", "failed"].includes(status)) {
            options.push({
                value: "execute",
                label: status === "in_progress" || status === "failed" ? "Resume execution" : "Execute Plan",
            });
        }
        if (plan.type === "epic" && children.length && (status === "in_progress" || status === "implemented")) {
            options.push({ value: "integrate", label: "Run Epic integration review" });
        } else if (plan.type === "epic" && status === "reviewed") {
            options.push({ value: "confirm_delivery", label: "Check Epic delivery on the target branch" });
        } else if (status === "implemented" || status === "reviewed") {
            options.push({ value: "validate", label: "Continue validation and publication" });
            if (canFollowUp && plan.type === "change" && plan.state.execution?.mode === "worktree")
                options.push({ value: "follow_up", label: "Continue with Engineer" });
        }
        options.push({ value: "hold", label: "Put Plan on hold" });
        if (status !== "failed") options.push({ value: "verify", label: "Mark as User Verified" });
    }
    if (plan.type === "change" && status === "implemented")
        options.push({
            value: "planner_re_review",
            label:
                plan.state.execution?.mode === "worktree"
                    ? "Re-review with Planner in the current worktree"
                    : "Re-review with Planner (no saved worktree)",
        });
    if (plan.type === "change" && status === "ready_for_work")
        options.push({ value: "planner_re_review", label: "Send back to Planner for re-review" });
    if (plan.type === "epic" && (status === "ready_for_decomposition" || status === "ready_for_work"))
        options.push({ value: "architect_re_review", label: "Send back to Architect for re-review" });
    options.splice(1, 0, { value: "review", label: "Review Plan" });
    if (status === "draft" && !plan.state.executionId) {
        if (!plan.parentId) options.push({ value: "archive", label: "Archive Plan" });
    } else {
        options.push({ value: "close", label: "Close without verification" });
    }
    if (status === "draft" && children.length) options.push(childOption);
    return options;
}

async function pickPlan(ui: PlanMenuUi, label: string, entries: PlanSummary[], epic = false) {
    const { options, layout } = planPicker(entries);
    const prompt = (choices: SelectOption[]) => ui.promptSelect(label, choices, { layout, persistResult: false });
    if (!epic) return prompt(options);
    const next = entries.find(
        ({ status }) => status && !isComplete(status) && status !== "closed_without_verification",
    );
    if (!next) return prompt(options);
    const problem = epicChildOrderProblem(entries.map(({ name, order }) => ({ name, attrs: { order } })));
    if (problem) {
        ui.appendSystemMessage(problem, false, "RunWield");
        return prompt(options);
    }
    const shortcut = { value: "next_child", label: `Work on next incomplete child — ${next.title}` };
    const selected = await prompt([shortcut, ...options]);
    return selected === shortcut.value ? next.id : selected;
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
    while (true) {
        const children = entries.filter((entry) => entry.parentId === plan.id);
        const { state } = plan;
        const status = state.status.replaceAll("_", " ");
        const details = [
            `${plan.name} · ${status}${plan.archived ? " · archived" : ""}`,
            state.progress,
            state.holdReason,
        ];
        if (state.executionId || state.validation.status !== "pending" || state.publication.status !== "pending") {
            details.push(
                `Validation ${state.validation.status} · publication ${state.publication.status.replaceAll("_", " ")}`,
            );
            if (state.publication.status === "published") {
                details.push(`Published ${state.publication.commit} to ${state.publication.landingBranch}.`);
            }
        }
        ui.appendSystemMessage(details.filter(Boolean).join("\n"), false, "RunWield");
        const choices = menuOptions(plan, children, Boolean(workflows.followUp));
        if (!choices.length) return;
        if (
            state.status !== "draft" &&
            choices.some(({ value }) => value === "review") &&
            (await plans.review(plan.id)).changed
        ) {
            choices.splice(2, 0, { value: "confirm", label: "Review and confirm changed Plan text" });
        }
        action = await ui.promptSelect(`Work on ${plan.name}`, choices);
        if (!choices.some(({ value }) => value === action)) return;
        if (action !== "children") break;
        const child = await pickPlan(
            ui,
            "Open child Plan",
            children.sort(compareChildren),
            plan.type === "epic" && !plan.archived,
        );
        if (!child) return;
        plan = await plans.get(child, { refreshTitle: true });
    }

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
        case "planner_re_review":
        case "architect_re_review": {
            if (plan.state.status === "implemented") {
                if (plan.state.execution?.mode === "worktree") return workflows.review(plan, "replan");
                const confirmed = await ui.promptSelect(
                    `No execution worktree is recorded. Return ${plan.name} to draft, clear approval and open Planner in ${project.root}?`,
                    [
                        { value: "cancel", label: "Keep current status" },
                        { value: "confirm", label: "Open Planner in the project folder" },
                    ],
                );
                if (
                    confirmed === "confirm" &&
                    (await runLifecycleAction(project, plan, ui, { action: "reset_to_draft" }))
                )
                    await workflows.review(await plans.get(plan.id), "resume");
                return;
            }
            if (await runLifecycleAction(project, plan, ui, { action: "return_to_planning" }))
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
        case "inspect": {
            const worktree = await projectGit.worktree(project, plan.id);
            const execution = plan.state.execution;
            if (!worktree || execution?.mode !== "worktree")
                throw new Error("The saved execution worktree is unavailable.");
            const diff = await getWorktreeReviewDiff(worktree.path, execution.baseBranch);
            ui.appendSystemMessage(
                `Worktree ${worktree.path}\nBranch ${worktree.branch}\n\n${diff || "No implementation changes."}`,
                false,
                plan.name,
            );
            return;
        }
        case "reset_draft": {
            const prompt =
                plan.state.status === "on_hold"
                    ? `Reset ${plan.name} to draft and clear its approval?`
                    : `No execution worktree is recorded. Reset ${plan.name} to draft and clear approval without changing files?`;
            const confirmed = await ui.promptSelect(prompt, [
                { value: "cancel", label: "Keep current status" },
                { value: "confirm", label: "Reset to draft" },
            ]);
            if (confirmed === "confirm") await runLifecycleAction(project, plan, ui, { action: "reset_to_draft" });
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
            if (confirmed === "confirm")
                await runLifecycleAction(project, plan, ui, {
                    action: "reset_worktree",
                    confirmedWorktreeRevision: revision,
                });
            return;
        }
        case "review":
            return workflows.review(plan, "review");
        case "confirm":
            await confirmCurrentBody(plans, plan, ui);
            return;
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
            if (saved.state.status !== "verified")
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
            if (reason !== null) await finishDraft(plan, { action: "put_on_hold", holdReason: reason });
            return;
        }
        case "resume": {
            const check = await checkPlanResume(project, plan.id);
            if (!check.ok) throw new Error(check.failures.join("\n"));
            const resume = await ui.promptSelect(check.warnings.join("\n") || "Resume work on this Plan?", [
                { value: "cancel", label: "Keep on hold" },
                { value: "resume", label: "Resume Plan" },
            ]);
            if (resume !== "resume") return;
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
            if (note?.trim()) await finishDraft(ready, { action: "user_verify", userVerificationNote: note });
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
            if (reason?.trim())
                await finishDraft(plan, {
                    action: "close_without_verification",
                    closedWithoutVerificationReason: reason,
                });
        }
    }
}

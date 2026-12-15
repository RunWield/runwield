import { isComplete } from "@runwield/plan-lifecycle";
import {
    openPlanStore,
    PlanInUse,
    planRevision,
    type Entry,
    type Plan,
    type PlanStore,
    type PlanWriter,
} from "@runwield/plan-store";
import type { Project } from "@runwield/projects";
import {
    checkPlanResume,
    executePlanAction,
    loadPlanActionEvidence,
    type PlanActionEvidence,
    type PlanActionRequest,
} from "@runwield/workflow/plan-actions";
import type { SelectOption, UiAPI } from "../../../tui/api.ts";

type PlanMenuUi = Pick<UiAPI, "appendSystemMessage" | "promptSelect" | "promptText" | "promptComposerText">;
type Plans = PlanStore["plans"];

type LifecycleAction = Pick<
    PlanActionRequest,
    "action" | "holdReason" | "acceptResumeWarnings" | "userVerificationNote" | "closedWithoutVerificationReason"
>;

interface PlanWorkflows {
    review(plan: Plan, intent: "review" | "resume"): Promise<void>;
    execute(plan: Plan, evidence: PlanActionEvidence): Promise<void>;
    validate(plan: Plan): Promise<void>;
    integrate(plan: Plan): Promise<void>;
}

function confirmTakeover(ui: PlanMenuUi, plan: Plan) {
    return async (owner: string) =>
        (await ui.promptSelect(`"${plan.name}" is in use by ${owner}. Take over this Plan?`, [
            { value: "cancel", label: "Cancel" },
            { value: "takeover", label: "Take over Plan" },
        ])) === "takeover";
}

async function withWriter<T>(plans: Plans, plan: Plan, ui: PlanMenuUi, action: (writer: PlanWriter) => Promise<T>) {
    try {
        const writer = await plans.lock(plan.id, "load-plan", confirmTakeover(ui, plan));
        try {
            return await action(writer);
        } finally {
            await plans.unlock(writer);
        }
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

async function runLifecycleAction(project: Project, plan: Plan, ui: PlanMenuUi, action: LifecycleAction) {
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
    );
    ui.appendSystemMessage(result.message, result.kind !== "success", "RunWield");
    return result.kind === "success";
}

function menuOptions(plan: Plan, children: Entry[]): SelectOption[] {
    const options: SelectOption[] = [{ value: "view", label: "View Plan" }];
    if (children.length) options.push({ value: "children", label: "Open a child Plan" });
    const { status } = plan.state;
    if (plan.archived || isComplete(status) || status === "closed_without_verification") return options;

    if (status === "draft") options.push({ value: "plan", label: "Resume planning" });
    if (status === "on_hold") {
        options.push({ value: "resume", label: "Resume Plan" });
    } else {
        if (plan.type === "change" && ["approved", "ready_for_work", "in_progress", "failed"].includes(status)) {
            options.push({
                value: "execute",
                label: status === "in_progress" || status === "failed" ? "Resume execution" : "Execute Plan",
            });
        }
        if (plan.type === "epic" && children.length && (status === "in_progress" || status === "implemented")) {
            options.push({ value: "integrate", label: "Run Epic integration review" });
        } else if (status === "implemented" || status === "reviewed") {
            options.push({ value: "validate", label: "Continue validation and publication" });
        }
        options.push({ value: "hold", label: "Put Plan on hold" });
        if (status !== "failed") options.push({ value: "verify", label: "Mark as User Verified" });
    }
    options.push(
        { value: "review", label: "Review Plan" },
        { value: "edit", label: "Edit Plan text" },
        { value: "close", label: "Close without verification" },
    );
    return options;
}

function pickPlan(ui: PlanMenuUi, label: string, entries: Entry[]) {
    return ui.promptSelect(
        label,
        entries.map(({ id, name }) => ({ value: id, label: name })),
    );
}

export async function runSavedPlanMenu(
    project: Project,
    ref: string | undefined,
    ui: PlanMenuUi,
    workflows: PlanWorkflows,
) {
    const { plans } = openPlanStore(project);
    const entries = (await plans.list()).toSorted((a, b) => a.name.localeCompare(b.name));
    if (!ref) {
        const topLevel = entries.filter((entry) => !entry.parentId);
        if (!topLevel.length) {
            ui.appendSystemMessage("There are no saved Plans in this Project.", false, "RunWield");
            return;
        }
        ref = (await pickPlan(ui, "Load Plan", topLevel)) ?? undefined;
        if (!ref) return;
    }
    let plan = await plans.get(ref);
    let action: string | null;
    while (true) {
        const children = entries.filter((entry) => entry.parentId === plan.id);
        const status = plan.state.status.replaceAll("_", " ");
        ui.appendSystemMessage(`${plan.name} · ${status}${plan.archived ? " · archived" : ""}`, false, "RunWield");
        const choices = menuOptions(plan, children);
        if (
            !plan.archived &&
            !isComplete(plan.state.status) &&
            plan.state.status !== "closed_without_verification" &&
            (await plans.review(plan.id)).changed
        ) {
            choices.unshift({ value: "confirm", label: "Review and confirm changed Plan text" });
        }
        action = await ui.promptSelect(`Work on ${plan.name}`, choices);
        if (!choices.some(({ value }) => value === action)) return;
        if (action !== "children") break;
        const child = await pickPlan(ui, "Open child Plan", children);
        if (!child) return;
        plan = await plans.get(child);
    }

    switch (action) {
        case "view": {
            const current = await plans.get(plan.id);
            const { state } = current;
            ui.appendSystemMessage(current.body, false, current.name);
            const details = [state.progress, state.holdReason].filter(Boolean);
            if (state.executionId || state.validation.status !== "pending" || state.publication.status !== "pending") {
                details.push(
                    `Validation ${state.validation.status} · publication ${state.publication.status.replaceAll("_", " ")}`,
                );
                if (state.publication.status === "published") {
                    details.push(`Published ${state.publication.commit} to ${state.publication.landingBranch}.`);
                }
            }
            if (details.length) ui.appendSystemMessage(details.join("\n"), false, "RunWield");
            return;
        }
        case "plan":
            return workflows.review(plan, "resume");
        case "review":
            return workflows.review(plan, "review");
        case "edit":
            await withWriter(plans, plan, ui, async (writer) => {
                const current = await plans.get(plan.id);
                const prompt = ui.promptComposerText ?? ui.promptText;
                const body = await prompt(`Edit ${current.name}`, { defaultValue: current.body, allowEmpty: true });
                if (body === null || body === current.body) return;
                await plans.write({ id: current.id, body, expectedBody: current.body }, writer);
                ui.appendSystemMessage(`Saved ${current.name}.`, false, "RunWield");
            });
            return;
        case "confirm":
            await confirmCurrentBody(plans, plan, ui);
            return;
        case "execute": {
            const ready = await confirmCurrentBody(plans, plan, ui);
            if (ready) await workflows.execute(ready, await actionEvidence(project, ready));
            return;
        }
        case "validate": {
            const ready = await confirmCurrentBody(plans, plan, ui);
            if (ready) await workflows.validate(ready);
            return;
        }
        case "integrate": {
            const ready = await confirmCurrentBody(plans, plan, ui);
            if (ready) await workflows.integrate(ready);
            return;
        }
        case "hold": {
            const reason = await ui.promptText("Why are you putting this Plan on hold?", { allowEmpty: true });
            if (reason !== null)
                await runLifecycleAction(project, plan, ui, { action: "put_on_hold", holdReason: reason });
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
            if (note?.trim())
                await runLifecycleAction(project, ready, ui, { action: "user_verify", userVerificationNote: note });
            return;
        }
        case "close": {
            const reason = await ui.promptText("Why are you closing this Plan without verification?", {
                allowEmpty: false,
            });
            if (reason?.trim())
                await runLifecycleAction(project, plan, ui, {
                    action: "close_without_verification",
                    closedWithoutVerificationReason: reason,
                });
        }
    }
}

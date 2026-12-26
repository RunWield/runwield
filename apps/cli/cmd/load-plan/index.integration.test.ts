import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    approvalHash,
    openPlanStore,
    planRevision,
    type Plan,
    type PlanStatus,
    type PlanSummary,
} from "@runwield/plan-store";
import { projectGit, projects, type Project } from "@runwield/projects";
import { executePlanAction, type PlanActionEvidence } from "@runwield/workflow/plan-actions";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { runSavedPlanMenu } from "./plan-menu.ts";
import { comparePlans } from "./plan-picker.ts";
import { getLoadPlanCompletions } from "./getArgumentCompletions.ts";
import { PromptSelectBlock } from "../../../tui/blocks.ts";
import { initRunWieldTheme } from "@runwield/terminal-theme";
import { visibleWidth } from "@earendil-works/pi-tui";
import stripAnsi from "strip-ansi";
import { createSilentUiApi, type UiAPI } from "../../../tui/api.ts";
import { createInteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { runLoadPlanCommand } from "./index.ts";

async function withProject(run: (project: Project) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), "load-saved-plan-"));
    try {
        await run(await projects.open(root));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

function scenario(selections: string[], text?: string) {
    const messages: string[] = [];
    const prompts: string[] = [];
    const menus: string[][] = [];
    const reviewed: string[] = [];
    const intents: string[] = [];
    const executed: PlanActionEvidence[] = [];
    const validated: string[] = [];
    return {
        messages,
        prompts,
        menus,
        reviewed,
        intents,
        executed,
        validated,
        ui: {
            appendSystemMessage: (message: string) => {
                messages.push(message);
            },
            promptSelect: (prompt: string, options: { value: string; label?: string }[]) => {
                prompts.push(prompt);
                menus.push(options.map(({ label, value }) => label ?? value));
                const selected = selections.shift();
                if (selected) expect(options.map(({ value }) => value)).toContain(selected);
                return Promise.resolve(selected ?? null);
            },
            promptText: (prompt: string) => {
                prompts.push(prompt);
                return Promise.resolve(text ?? null);
            },
        },
        workflows: {
            decompose: () => Promise.resolve(),
            review: (plan: Plan, intent: "resume" | "review" | "replan") => {
                intents.push(intent);
                reviewed.push(plan.id);
                return Promise.resolve();
            },
            execute: (_plan: Plan, evidence: PlanActionEvidence) => {
                executed.push(evidence);
                return Promise.resolve();
            },
            validate: (plan: Plan) => {
                validated.push(plan.id);
                return Promise.resolve();
            },
            integrate: () => Promise.resolve(),
            reconcileEpicDelivery: (plan: Plan) => Promise.resolve(plan),
        },
    };
}

test("the picker prioritizes failed and reviewable work and treats both verification outcomes equally", () => {
    const statuses: PlanStatus[] = [
        "failed",
        "implemented",
        "reviewed",
        "ready_for_work",
        "ready_for_decomposition",
        "draft",
        "approved",
        "in_progress",
        "verified",
        "user_verified",
        "closed_without_verification",
        "on_hold",
    ];
    const row = (status: PlanStatus): PlanSummary => ({
        id: status,
        name: status,
        kind: "plan",
        type: "change",
        archived: false,
        status,
        title: status === "verified" ? "Alpha" : "Beta",
    });
    expect(
        statuses
            .map(row)
            .reverse()
            .sort(comparePlans)
            .map((p) => p.status),
    ).toEqual(statuses);
    expect(comparePlans({ ...row("user_verified"), title: "A" }, row("verified"))).toBeLessThan(0);
});

test("a broken Plan leaves healthy Plans available by picker, completion and ID", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const broken = await plans.write({ name: "broken", body: "# Damaged" });
        const healthy = await plans.write({ name: "healthy", body: "# Original" });
        await writeFile(join(project.path, "plans", broken.name, broken.id + ".json"), "{");
        await writeFile(join(project.path, "plans", healthy.name, "body.md"), "# Changed externally");
        expect((await getLoadPlanCompletions("hea", project.root)).map((c) => c.value)).toEqual(["healthy"]);
        const flow = scenario([healthy.id, "review", "review"]);
        await runSavedPlanMenu(project, undefined, flow.ui, flow.workflows);
        expect((await plans.summaries()).find((p) => p.id === healthy.id)?.title).toBe("Changed externally");
        await runSavedPlanMenu(project, healthy.id, flow.ui, flow.workflows);
        expect(flow.reviewed).toEqual([healthy.id, healthy.id]);
    });
});

test("the picker and completions order by status, group and H1, and the child picker honors explicit order", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const change = await plans.write({ name: "aaa", body: "# First change" });
        const epic = await plans.write({ name: "bbb", type: "epic", body: "# Zulu" });
        const sequence = await plans.write({ name: "ccc", type: "sequence", body: "# Alpha" });
        const ready = await plans.write({ name: "zzz", body: "# Ready change" });
        const writer = await plans.lock(ready.id, "test");
        await plans.approve(ready.id, approvalHash(ready.body), writer);
        await plans.advance(writer, { type: "manual_move", status: "ready_for_work" });
        await plans.unlock(writer);
        for (const [name, order] of [
            ["apple", 2],
            ["zebra", 1],
        ] as const)
            await plans.write({ name, parentId: epic.id, body: "# " + name, settings: { order } });
        const flow = scenario([epic.id, "children"]);
        const menus = new Map<string, string[]>();
        const promptSelect: UiAPI["promptSelect"] = (prompt, options) => {
            menus.set(
                prompt,
                options.map(({ label }) => label),
            );
            return flow.ui.promptSelect(prompt, options);
        };
        await runSavedPlanMenu(project, undefined, { ...flow.ui, promptSelect }, flow.workflows);
        expect(menus.get("Load Plan")).toEqual([
            "Ready change  Planned Change  Ready for work",
            "Alpha  Sequence  Draft",
            "Zulu  Epic  Draft",
            "First change  Planned Change  Draft",
        ]);
        expect(menus.get("Open child Plan")).toEqual([
            "Work on next incomplete child — zebra",
            "zebra  Planned Change  Draft",
            "apple  Planned Change  Draft",
        ]);
        const completions = await getLoadPlanCompletions("", project.root);
        expect(completions.filter((c) => !c.description).map((c) => c.value)).toEqual([
            ready.name,
            sequence.name,
            epic.name,
            change.name,
        ]);
    });
});

test("the Epic shortcut skips completed children and disappears when none remain", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "feature", type: "epic", body: "# Feature" });
        const child = (name: string, order: number) =>
            plans.write({ name, parentId: epic.id, body: "# " + name, settings: { order } });
        const next = await child("next", 4);
        const done = await child("done", 1);
        const closed = await child("closed", 2);
        const verified = await child("verified", 3);
        const verify = async (id: string) => {
            const writer = await plans.lock(id, "User");
            await plans.advance(writer, { type: "user_verify", at: new Date().toISOString(), note: "Checked" });
            await plans.unlock(writer);
        };
        await verify(done.id);
        const closing = await plans.lock(closed.id, "User");
        await plans.advance(closing, { type: "set_status", status: "closed_without_verification" });
        await plans.unlock(closing);
        await plans.approve(verified.id, approvalHash(verified.body));
        const delivery = await plans.lock(verified.id, "Engineer");
        await plans.start(delivery);
        for (const event of [
            { type: "implement" },
            { type: "validation", outcome: { status: "passed" } },
            { type: "set_status", status: "reviewed" },
            { type: "publication", outcome: { status: "in_place" } },
            { type: "verify", at: new Date().toISOString() },
        ] as const)
            await plans.advance(delivery, event);
        await plans.unlock(delivery);
        const flow = scenario(["children", "next_child", "plan"]);
        await runSavedPlanMenu(project, epic.id, flow.ui, flow.workflows);
        expect(flow.reviewed).toEqual([next.id]);
        expect(flow.menus[1][0]).toBe("Work on next incomplete child — next");
        await verify(next.id);
        const complete = scenario(["children"]);
        await runSavedPlanMenu(project, epic.id, complete.ui, complete.workflows);
        expect(complete.menus[1]).toHaveLength(4);
        await child("ambiguous", 1);
        const ambiguous = scenario(["children"]);
        await runSavedPlanMenu(project, epic.id, ambiguous.ui, ambiguous.workflows);
        expect(ambiguous.menus[1]).toHaveLength(5);
        expect(ambiguous.messages.join(" ")).toContain("duplicate order");
    });
});

test("the picker uses the available terminal cells and keeps the original name searchable", async () => {
    initRunWieldTheme();
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const title = "更新 " + "long title ".repeat(6).trim();
        const change = await plans.write({ name: "find-this", body: "# " + title });
        await plans.write({ name: "other", type: "epic", body: "# Short" });
        const flow = scenario([]);
        const promptSelect: UiAPI["promptSelect"] = (prompt, options, hooks) => {
            const picker = new PromptSelectBlock(prompt, options, "", hooks?.layout);
            const lines = picker
                .render(56)
                .map(stripAnsi)
                .filter((line) => line.includes("Draft"));
            expect(lines).toHaveLength(2);
            expect(lines[1]).toMatch(/更新 .*\.\.\. {2}Planned Change {2}Draft/);
            const wider = picker
                .render(61)
                .map(stripAnsi)
                .find((line) => line.includes("Planned Change"));
            expect(wider).toContain("...");
            expect(visibleWidth(wider!.split("...")[0]) - visibleWidth(lines[1].split("...")[0])).toBe(5);
            expect(visibleWidth(lines[0].split("Epic")[0])).toBe(visibleWidth(lines[1].split("Planned Change")[0]));
            expect(visibleWidth(lines[0].split("Draft")[0])).toBe(visibleWidth(lines[1].split("Draft")[0]));
            expect(picker.render(125).map(stripAnsi).join("\n")).toContain(title);
            picker.list.setFilter("find-this");
            expect(picker.list.getSelectedItem()?.value).toBe(change.id);
            return Promise.resolve(null);
        };
        await runSavedPlanMenu(project, undefined, { ...flow.ui, promptSelect }, flow.workflows);
    });
});

test("the picker opens a child by ID and browsing leaves its writer intact", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "feature", type: "epic", body: "Epic" });
        const child = await plans.write({ name: "part", parentId: epic.id, body: "Child text" });
        const writer = await plans.lock(child.id, "other Session");
        const flow = scenario([epic.id, "children", child.id]);
        await runSavedPlanMenu(project, undefined, flow.ui, flow.workflows);
        expect(flow.prompts.at(-1)).toBe("Work on part");
        expect(flow.prompts).toHaveLength(4);
        expect(await plans.checkWriter(writer)).toEqual(child);
        await plans.unlock(writer);
    });
});

test("an unstarted draft offers Archive Plan after the planning actions and keeps its saved text", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "change", body: "Draft" });
        const writer = await plans.lock(plan.id, "current Session");
        const flow = scenario(["stop_or_finish", "archive"]);
        await runSavedPlanMenu(project, plan.id, flow.ui, {
            ...flow.workflows,
            getDraftWriter: () => writer,
            leaveDraft: () => plans.unlock(writer),
        });
        expect(flow.menus[0]).toEqual(["Resume planning", "Review Plan", "Stop or finish this Plan"]);
        expect(flow.menus[1]).toEqual(["Put Plan on hold", "Archive Plan"]);
        expect(await plans.list()).toEqual([]);
        expect(await plans.get(plan.id)).toMatchObject({ archived: true, body: plan.body, state: { status: "draft" } });
    });
});

for (const status of ["in_progress", "implemented"]) {
    test(`resetting an ${status} Plan requires confirmation and returns it to draft`, async () => {
        await withProject(async (project) => {
            const git = (...args: string[]) =>
                execFileSync("git", ["-C", project.root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
            git("init", "-b", "main");
            git(
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "--allow-empty",
                "-m",
                "Base",
            );
            const { plans } = openPlanStore(project);
            const plan = await plans.write({ name: "change", body: "Original Plan" });
            await plans.approve(plan.id, approvalHash(plan.body));
            const { path } = await projectGit.prepareWorktree(project, plan.id, "main");
            const writer = await plans.lock(plan.id, "Engineer");
            const baseCommit = git("rev-parse", "HEAD");
            await plans.start(writer, undefined, {
                mode: "worktree",
                baseBranch: "main",
                baseCommit,
                baselineTree: git("rev-parse", "HEAD^{tree}"),
            });
            if (status === "implemented") await plans.advance(writer, { type: "implement", commit: baseCommit });
            await plans.unlock(writer);
            const before = await plans.get(plan.id);
            await writeFile(join(path, "new.txt"), "work");
            const cancel = scenario(["reset_worktree", "cancel"]);
            await runSavedPlanMenu(project, plan.id, cancel.ui, cancel.workflows);
            const implemented = status === "implemented";
            expect(cancel.menus[0]).toEqual([
                implemented ? "Continue validation and publication" : "Resume execution",
                "Review Plan",
                "Inspect execution worktree",
                ...(implemented ? ["Return to planning"] : []),
                "Reset worktree and return Plan to draft",
                "Stop or finish this Plan",
            ]);
            expect(cancel.prompts[1]).toContain(path);
            expect(cancel.prompts[1]).toContain("draft");
            expect(await plans.get(plan.id)).toEqual(before);
            expect(await readFile(join(path, "new.txt"), "utf8")).toBe("work");
            const confirm = scenario(["reset_worktree", "confirm"]);
            await runSavedPlanMenu(project, plan.id, confirm.ui, confirm.workflows);
            const draft = await plans.get(plan.id);
            expect(draft.state).toMatchObject({
                status: "draft",
                approvedHash: null,
                validation: { status: "pending" },
            });
            expect(draft.state.executionId).not.toBe(before.state.executionId);
            expect(draft.body).toBe(plan.body);
            expect(git("-C", path, "status", "--porcelain")).toBe("");
        });
    });
}

test("an in-progress Plan closes without verification and keeps unpublished work", async () => {
    await withProject(async (project) => {
        const git = (...args: string[]) =>
            execFileSync("git", ["-C", project.root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
        git("init", "-b", "main");
        git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "Base");
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "change", body: "Approved Plan" });
        await plans.approve(plan.id, approvalHash(plan.body));
        const writer = await plans.lock(plan.id, "Implementation");
        await plans.start(writer, undefined, {
            mode: "worktree",
            baseBranch: "main",
            baseCommit: git("rev-parse", "HEAD"),
            baselineTree: git("rev-parse", "HEAD^{tree}"),
        });
        await plans.unlock(writer);
        const worktree = await projectGit.prepareWorktree(project, plan.id, "main");
        const unpublished = join(worktree.path, "unpublished.txt");
        await writeFile(unpublished, "Unpublished changes");

        const flow = scenario(["stop_or_finish", "close"], "Work is no longer needed");
        await runSavedPlanMenu(project, plan.id, flow.ui, flow.workflows);
        expect(flow.menus[0]).toEqual([
            "Resume execution",
            "Review Plan",
            "Inspect execution worktree",
            "Reset worktree and return Plan to draft",
            "Stop or finish this Plan",
        ]);
        expect(flow.menus[1]).toEqual(["Put Plan on hold", "Mark as User Verified", "Close without verification"]);
        expect(flow.prompts.at(-1)).toContain("keep the execution worktree and any unpublished changes");
        expect(await plans.get(plan.id)).toMatchObject({
            archived: false,
            state: { status: "closed_without_verification" },
        });
        expect(await readFile(unpublished, "utf8")).toBe("Unpublished changes");
    });
});

test("continuing a changed Plan asks about the current text and saves its approval before execution", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "change", body: "Support both platforms." });
        await plans.approve(plan.id, approvalHash(plan.body));
        await writeFile(join(project.path, "plans", plan.name, "body.md"), "Support only Linux.");
        const changed = await plans.get(plan.id);
        const declined = scenario(["execute", "cancel"]);
        await runSavedPlanMenu(project, plan.name, declined.ui, declined.workflows);
        expect(declined.executed).toEqual([]);
        expect(declined.messages).toContain(changed.body);
        expect((await plans.get(plan.id)).state.approvedHash).toBe(approvalHash(plan.body));
        expect((await plans.get(plan.id)).state.status).toBe("on_hold");

        const accepted = scenario(["resume", "accept"]);
        await runSavedPlanMenu(project, plan.id, accepted.ui, accepted.workflows);
        const current = await plans.get(plan.id);
        expect(current.state.status).toBe("approved");
        expect(current.state.approvedHash).toBe(approvalHash(changed.body));
        expect(current.state.deviations).toHaveLength(1);
        const continuing = scenario(["execute"]);
        await runSavedPlanMenu(project, plan.id, continuing.ui, continuing.workflows);
        expect(continuing.executed[0]?.planId).toBe(plan.id);
        expect(continuing.prompts).toHaveLength(1);
    });
});

test("hold and resume use the saved lifecycle and recheck the Plan writer", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "change", body: "Draft" });
        const writer = await plans.lock(plan.id, "another client");
        const declined = scenario(["stop_or_finish", "hold", "cancel"], "Waiting on a decision");
        await runSavedPlanMenu(project, plan.id, declined.ui, declined.workflows);
        expect(await plans.checkWriter(writer)).toEqual(plan);
        const held = scenario(["stop_or_finish", "hold", "confirm"], "Waiting on a decision");
        await runSavedPlanMenu(project, plan.id, held.ui, held.workflows);
        expect(held.menus.at(-1)).toEqual(["Cancel", "Take over Plan"]);
        expect((await plans.get(plan.id)).state).toMatchObject({
            status: "on_hold",
            holdReason: "Waiting on a decision",
        });
        await expect(plans.checkWriter(writer)).rejects.toThrow("Plan lock lost");
        const resumed = scenario(["resume"]);
        await runSavedPlanMenu(project, plan.id, resumed.ui, resumed.workflows);
        expect((await plans.get(plan.id)).state.status).toBe("draft");
        // Resuming goes straight back to the menu, where Enter continues the Plan.
        expect(resumed.prompts).toEqual(["Work on change", "Work on change"]);
        expect(resumed.menus[1][0]).toBe("Resume planning");
    });
});

for (const status of ["ready_for_work", "on_hold"] as const) {
    test(`Return to planning asks first, then reopens a Plan that is ${status}`, async () => {
        await withProject(async (project) => {
            const { plans } = openPlanStore(project);
            const plan = await plans.write({ name: "change", body: "Approved Plan" });
            await plans.approve(plan.id, approvalHash(plan.body));
            const writer = await plans.lock(plan.id, "test");
            await plans.advance(writer, { type: "manual_move", status: "ready_for_work" });
            if (status === "on_hold") await plans.advance(writer, { type: "set_status", status });
            await plans.unlock(writer);

            const declined = scenario(["return_to_planning", "cancel"]);
            await runSavedPlanMenu(project, plan.id, declined.ui, declined.workflows);
            expect(declined.menus[0]).toEqual(
                status === "on_hold"
                    ? ["Resume Plan", "Review Plan", "Return to planning", "Close without verification"]
                    : ["Execute Plan", "Review Plan", "Return to planning", "Stop or finish this Plan"],
            );
            expect((await plans.get(plan.id)).state).toMatchObject({ status, approvedHash: approvalHash(plan.body) });
            expect(declined.reviewed).toEqual([]);
            expect(declined.menus[1]?.[1]).toBe("Return to planning");
            expect(declined.prompts[1]).toContain("opens it with Planner");

            const confirmed = scenario(["return_to_planning", "confirm"]);
            await runSavedPlanMenu(project, plan.id, confirmed.ui, confirmed.workflows);
            expect((await plans.get(plan.id)).state).toMatchObject({ status: "draft", approvedHash: null });
            expect(confirmed.reviewed).toEqual([plan.id]);
            expect(confirmed.intents).toEqual(["resume"]);
        });
    });
}

for (const [type, status, agent] of [
    ["epic", "ready_for_decomposition", "Architect"],
    ["epic", "ready_for_work", "Architect"],
    ["sequence", "on_hold", "Planner"],
] as const) {
    test(`Return to planning opens a ${type} that is ${status} with ${agent}`, async () => {
        await withProject(async (project) => {
            const { plans } = openPlanStore(project);
            const plan = await plans.write({ name: "parent", type, body: "Parent" });
            await plans.approve(plan.id, approvalHash(plan.body));
            const writer = await plans.lock(plan.id, "test");
            await plans.advance(
                writer,
                status === "on_hold" ? { type: "set_status", status } : { type: "manual_move", status },
            );
            await plans.unlock(writer);
            const flow = scenario(["return_to_planning", "confirm"]);
            await runSavedPlanMenu(project, plan.id, flow.ui, flow.workflows);
            expect(flow.prompts[1]).toContain(`opens it with ${agent}`);
            expect((await plans.get(plan.id)).state.status).toBe("draft");
            expect(flow.intents).toEqual(["resume"]);
        });
    });
}

test("an unfinished worktree reset comes before every other option", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "change", body: "Approved Plan" });
        await plans.approve(plan.id, approvalHash(plan.body));
        const writer = await plans.lock(plan.id, "test");
        const started = await plans.start(writer, undefined, {
            mode: "worktree",
            baseBranch: "main",
            baseCommit: "base",
            baselineTree: "tree",
        });
        await expect(
            plans.resetExecution(writer, planRevision(started), () =>
                Promise.resolve(() => Promise.reject(new Error("Interrupted"))),
            ),
        ).rejects.toThrow("The worktree reset is unfinished");
        await plans.unlock(writer);
        const flow = scenario([]);
        await runSavedPlanMenu(project, plan.id, flow.ui, flow.workflows);
        expect(flow.menus[0]).toEqual([
            "Reset worktree and return Plan to draft",
            "Review Plan",
            "Inspect execution worktree",
            "Close without verification",
        ]);
    });
});

test("an Epic opens a child first until every child is closed, then offers integration first", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "feature", type: "epic", body: "Epic" });
        const first = await plans.write({ name: "first", parentId: epic.id, body: "Child" });
        const second = await plans.write({ name: "second", parentId: epic.id, body: "Child" });
        await plans.approve(epic.id, approvalHash(epic.body));
        const writer = await plans.lock(epic.id, "test");
        await plans.start(writer);
        await plans.unlock(writer);
        const at = new Date().toISOString();
        const firstWriter = await plans.lock(first.id, "test");
        await plans.advance(firstWriter, { type: "user_verify", at, note: "Checked" });
        await plans.unlock(firstWriter);
        const working = scenario([]);
        await runSavedPlanMenu(project, epic.id, working.ui, working.workflows);
        expect(working.menus[0]?.slice(0, 2)).toEqual(["Open a child Plan", "Run Epic integration review"]);

        const secondWriter = await plans.lock(second.id, "test");
        const status = "closed_without_verification";
        await plans.advance(secondWriter, { type: "set_status", status, at, reason: "Not needed" });
        await plans.unlock(secondWriter);
        const settled = scenario([]);
        await runSavedPlanMenu(project, epic.id, settled.ui, settled.workflows);
        expect(settled.menus[0]?.slice(0, 2)).toEqual(["Run Epic integration review", "Open a child Plan"]);
    });
});

test("review and validation receive the selected Plan after a rename", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "original-name", body: "Ready" });
        await plans.rename(plan.id, "new-name");
        const review = scenario(["review"]);
        await runSavedPlanMenu(project, "new-name", review.ui, review.workflows);
        expect(review.reviewed).toEqual([plan.id]);
        expect(review.intents).toEqual(["review"]);
        const resume = scenario(["plan"]);
        await runSavedPlanMenu(project, plan.id, resume.ui, resume.workflows);
        expect(resume.reviewed).toEqual([plan.id]);
        expect(resume.intents).toEqual(["resume"]);

        await plans.approve(plan.id, approvalHash(plan.body));
        const writer = await plans.lock(plan.id, "test execution");
        await plans.start(writer);
        await plans.advance(writer, { type: "implement" });
        await plans.unlock(writer);
        const validate = scenario(["validate"]);
        await runSavedPlanMenu(project, plan.id, validate.ui, validate.workflows);
        expect(validate.validated).toEqual([plan.id]);
    });
});

test("Return to planning reopens started work that has no saved worktree without changing files", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "feature", type: "epic", body: "Feature" });
        for (const status of ["in_progress", "implemented"] as const) {
            const child = await plans.write({ name: status, parentId: epic.id, body: "Part" });
            await plans.approve(child.id, approvalHash(child.body));
            const writer = await plans.lock(child.id, "Engineer");
            await plans.start(writer);
            if (status === "implemented") await plans.advance(writer, { type: "implement" });
            await plans.unlock(writer);
            const cancel = scenario(["return_to_planning", "cancel"]);
            await runSavedPlanMenu(project, child.id, cancel.ui, cancel.workflows);
            expect(cancel.prompts[1]).toContain("No execution worktree is recorded");
            expect(cancel.reviewed).toEqual([]);
            expect((await plans.get(child.id)).state.status).toBe(status);
            const confirm = scenario(["return_to_planning", "confirm"]);
            await runSavedPlanMenu(project, child.id, confirm.ui, confirm.workflows);
            expect(confirm.intents).toEqual(["resume"]);
            expect((await plans.get(child.id)).state.status).toBe("draft");
        }
    });
});

test("a started Epic does not offer a route back to draft", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "feature", type: "epic", body: "Feature" });
        await plans.approve(epic.id, approvalHash(epic.body));
        const writer = await plans.lock(epic.id, "test");
        await plans.start(writer);
        await plans.unlock(writer);
        const flow = scenario([]);
        await runSavedPlanMenu(project, epic.id, flow.ui, flow.workflows);
        expect(flow.menus[0]).not.toContain("Return to planning");
        const started = await plans.get(epic.id);
        const result = await executePlanAction(project.root, {
            action: "reset_to_draft",
            planId: epic.id,
            expectedRevision: planRevision(started),
            expectedStatus: started.state.status,
            expectedWorktree: { kind: "none" },
        });
        expect(result.kind).toBe("invalid_action");
        expect((await plans.get(epic.id)).state.status).toBe("in_progress");
    });
});

test("resuming asks first when the worktree changed while the Plan was on hold", async () => {
    await withProject(async (project) => {
        const git = (...args: string[]) =>
            execFileSync("git", ["-C", project.root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
        git("init", "-b", "main");
        git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "Base");
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "change", body: "Approved Plan" });
        await plans.approve(plan.id, approvalHash(plan.body));
        const started = await startActiveExecutionWorkflow({ project, planId: plan.id });
        await plans.unlock(started.writer!);
        const held = scenario(["stop_or_finish", "hold"], "Waiting");
        await runSavedPlanMenu(project, plan.id, held.ui, held.workflows);
        await writeFile(join(started.executionCwd!, "edited.txt"), "Edited while on hold");

        const declined = scenario(["resume", "cancel", ""]);
        await runSavedPlanMenu(project, plan.id, declined.ui, declined.workflows);
        expect(declined.prompts[1]).toContain("may have changed while the Plan was on hold");
        expect(declined.prompts[2]).toBe("Work on change");
        expect((await plans.get(plan.id)).state.status).toBe("on_hold");
        const accepted = scenario(["resume", "resume"]);
        await runSavedPlanMenu(project, plan.id, accepted.ui, accepted.workflows);
        expect((await plans.get(plan.id)).state.status).toBe("in_progress");
    });
});

test("changed Plan text is marked on the one review option", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "change", body: "Support both platforms." });
        await plans.approve(plan.id, approvalHash(plan.body));
        await writeFile(join(project.path, "plans", plan.name, "body.md"), "Support only Linux.");
        const flow = scenario(["review"]);
        await runSavedPlanMenu(project, plan.id, flow.ui, flow.workflows);
        expect(flow.menus[0]).toEqual(["Execute Plan", "Review Plan and its changed text", "Stop or finish this Plan"]);
        expect(flow.intents).toEqual(["review"]);
    });
});

test("canceling the child picker or the stop choices returns to the Plan's menu", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "feature", type: "epic", body: "Epic" });
        await plans.write({ name: "part", parentId: epic.id, body: "Child" });
        const flow = scenario(["children", "", "stop_or_finish", "", "review"]);
        await runSavedPlanMenu(project, epic.id, flow.ui, flow.workflows);
        expect(flow.prompts).toEqual([
            "Work on feature",
            "Open child Plan",
            "Work on feature",
            "Stop or finish feature",
            "Work on feature",
        ]);
        expect(flow.reviewed).toEqual([epic.id]);
        expect(flow.messages.filter((message) => message.startsWith("feature ·"))).toHaveLength(1);
    });
});

test("canceling a question returns to the Plan's menu and changes nothing", async () => {
    await withProject(async (project) => {
        const git = (...args: string[]) =>
            execFileSync("git", ["-C", project.root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
        git("init", "-b", "main");
        git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "Base");
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "change", body: "Approved Plan" });
        await plans.approve(plan.id, approvalHash(plan.body));
        const started = await startActiveExecutionWorkflow({ project, planId: plan.id });
        await plans.advance(started.writer!, { type: "implement", commit: git("rev-parse", "HEAD") });
        await plans.unlock(started.writer!);
        const before = await plans.get(plan.id);
        for (const [choices, question] of [
            [["return_to_planning", "cancel"], "to planning?"],
            [["reset_worktree", "cancel"], "execution worktree"],
            [["stop_or_finish", "hold"], "Why are you putting"],
            [["stop_or_finish", "verify"], "What did you verify?"],
            [["stop_or_finish", "close"], "Why are you closing"],
        ] as const) {
            const flow = scenario([...choices, "review"]);
            await runSavedPlanMenu(project, plan.id, flow.ui, flow.workflows);
            expect(flow.prompts.at(-2)).toContain(question);
            expect(flow.prompts.at(-1)).toBe("Work on change");
            expect(flow.menus.at(-1)).toEqual(flow.menus[0]);
            expect(flow.reviewed).toEqual([plan.id]);
            expect(await plans.get(plan.id)).toEqual(before);
        }
    });
});

test("an external edit during confirmation requires a fresh decision before execution", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "change", body: "Use either platform." });
        await plans.approve(plan.id, approvalHash(plan.body));
        const linux = "Use Linux.";
        const mac = "Use macOS.";
        const bodyFile = join(project.path, "plans", plan.name, "body.md");
        await writeFile(bodyFile, linux);
        const flow = scenario(["execute", "accept", "accept"]);
        let moved = false;
        const ui = {
            ...flow.ui,
            promptSelect: async (prompt: string, options: { value: string }[]) => {
                const selected = await flow.ui.promptSelect(prompt, options);
                if (selected === "accept" && !moved) {
                    moved = true;
                    await writeFile(bodyFile, mac);
                }
                return selected;
            },
        };
        await runSavedPlanMenu(project, plan.id, ui, flow.workflows);
        expect(flow.messages.slice(-2)).toEqual([linux, mac]);
        expect(flow.executed).toHaveLength(1);
        expect((await plans.get(plan.id)).state.deviations).toEqual([
            expect.objectContaining({ previousHash: approvalHash(plan.body), acceptedHash: approvalHash(mac) }),
        ]);
    });
});

test("loading a named reviewed Epic is passive and a picker selection can explicitly check delivery", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "reviewed-epic", type: "epic", body: "Integrate changes" });
        const writer = await plans.lock(epic.id, "other Session");
        try {
            await plans.approve(epic.id, approvalHash(epic.body), writer);
            await plans.start(writer, undefined, {
                mode: "worktree",
                baseBranch: "main",
                baseCommit: "base",
                baselineTree: "tree",
            });
            await plans.advance(writer, { type: "implement", commit: "merge" });
            await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
            const reviewed = await plans.advance(writer, { type: "review_epic", commit: "merge" });
            const checked: string[] = [];
            const select = async (ref: string | undefined, choices: string[]) => {
                const flow = scenario(choices);
                await runSavedPlanMenu(project, ref, flow.ui, {
                    ...flow.workflows,
                    async reconcileEpicDelivery(plan) {
                        checked.push(plan.id);
                        return await plans.checkWriter(writer);
                    },
                });
            };
            await select(epic.name, []);
            await select(epic.id, []);
            expect(checked).toEqual([]);
            expect(await plans.checkWriter(writer)).toEqual(reviewed);
            await select(undefined, [epic.id, "confirm_delivery"]);
            expect(checked).toEqual([epic.id]);
        } finally {
            await plans.unlock(writer);
        }
    });
});

test("inspect excludes commits already incorporated from the refreshed target", async () => {
    await withProject(async (project) => {
        const git = (cwd: string, ...args: string[]) =>
            execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
        git(project.root, "init", "-b", "main");
        git(project.root, "config", "user.name", "Test");
        git(project.root, "config", "user.email", "test@example.invalid");
        git(project.root, "commit", "--allow-empty", "-m", "Base");
        git(project.root, "update-ref", "refs/remotes/origin/main", "HEAD");
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "change", body: "Approved Plan" });
        const { path } = await projectGit.prepareWorktree(project, plan.id, "main");
        await writeFile(join(path, "incoming.txt"), "Already on the target\n");
        git(path, "add", "incoming.txt");
        git(path, "commit", "-m", "Incorporate upstream target without advancing local target refs");
        const targetCommit = git(path, "rev-parse", "HEAD");
        await plans.approve(plan.id, approvalHash(plan.body));
        const writer = await plans.lock(plan.id, "Implementation");
        await plans.start(writer, undefined, {
            mode: "worktree",
            baseBranch: "main",
            baseCommit: targetCommit,
            baselineTree: git(path, "rev-parse", "HEAD^{tree}"),
            targetCommit,
        });
        await plans.unlock(writer);
        await writeFile(join(path, "implementation.txt"), "Only this belongs in the diff\n");
        const flow = scenario(["inspect", ""]);
        await runSavedPlanMenu(project, plan.id, flow.ui, flow.workflows);
        expect(flow.prompts).toEqual(["Work on change", "Work on change"]);
        expect(flow.messages.at(-1)).toContain("implementation.txt");
        expect(flow.messages.at(-1)).not.toContain("incoming.txt");
    });
});

test("inspect excludes local-ahead target commits from a started execution", async () => {
    await withProject(async (project) => {
        const git = (...args: string[]) =>
            execFileSync("git", ["-C", project.root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
        git("init", "-b", "main");
        git("config", "user.name", "Test");
        git("config", "user.email", "test@example.invalid");
        git("commit", "--allow-empty", "-m", "Base");
        const upstream = git("rev-parse", "HEAD");
        const remote = join(project.path, "remote.git");
        git("init", "--bare", "-b", "main", remote);
        git("remote", "add", "origin", remote);
        git("push", "-u", "origin", "main");
        await writeFile(join(project.root, "local-target.txt"), "Already on the local target\n");
        git("add", "local-target.txt");
        git("commit", "-m", "Keep local target work");
        const { plans } = openPlanStore(project);
        const plan = await plans.write({
            name: "change",
            body: "Approved Plan",
            settings: { targetBranch: "main" },
        });
        await plans.approve(plan.id, approvalHash(plan.body));
        const started = await startActiveExecutionWorkflow({ project, planId: plan.id });
        await plans.unlock(started.writer!);
        expect(git("rev-parse", "origin/main")).toBe(upstream);
        expect(started.worktreeBaseCommit).toBe(git("rev-parse", "main"));
        await writeFile(join(started.executionCwd!, "implementation.txt"), "Only this belongs in the diff\n");
        const flow = scenario(["inspect", ""]);
        await runSavedPlanMenu(project, plan.id, flow.ui, flow.workflows);
        expect(flow.prompts).toEqual(["Work on change", "Work on change"]);
        expect(flow.messages.at(-1)).toContain("implementation.txt");
        expect(flow.messages.at(-1)).not.toContain("local-target.txt");
    });
});

for (const action of ["plan", "execute", "validate", "cancel"] as const) {
    test(`load-plan ${action} updates the Session name only when continuing the Plan`, async () => {
        await withRuntimeCommandFixture("load-plan-session-name-", async ({ projectRoot, setModelResponse }) => {
            setModelResponse("What would you like to change?");
            if (action === "execute") {
                const git = (...args: string[]) => execFileSync("git", ["-C", projectRoot, ...args], { stdio: "pipe" });
                git("init", "-b", "main");
                git(
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "commit",
                    "--allow-empty",
                    "-m",
                    "Base",
                );
            }
            const { plans } = openPlanStore(await projects.open(projectRoot));
            const plan = await plans.write({ name: "sample-plan", body: "# Improve the sample flow" });
            if (action === "execute" || action === "validate") await plans.approve(plan.id, approvalHash(plan.body));
            if (action === "validate") {
                const writer = await plans.lock(plan.id, "test execution");
                await plans.start(writer);
                await plans.advance(writer, { type: "implement" });
                await plans.unlock(writer);
            }
            const runtime = createInteractiveSessionRuntime();
            const { sessionId } = await runtime.createSession({
                cwd: projectRoot,
                deferPersistenceUntilFirstMessage: true,
            });
            try {
                const uiAPI = createSilentUiApi();
                const errors: string[] = [];
                uiAPI.appendSystemMessage = (message, isError) => {
                    if (isError) errors.push(message);
                };
                uiAPI.promptSelect = (_prompt, options) =>
                    Promise.resolve(options.find(({ value }) => value === action)?.value ?? null);
                await runLoadPlanCommand([plan.id], { uiAPI, sessionId, sessionRuntime: runtime });
                expect(errors).toEqual([]);
                expect(runtime.getSessionSnapshot(sessionId)?.name).toBe(
                    action === "cancel" ? null : "Improve the sample flow",
                );
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        });
    });
}

test("CORE-VAL-4: loading exhausted validation asks before running CI", async () => {
    await withRuntimeCommandFixture("load-exhausted-child-", async (fixture) => {
        const { projectRoot, alternateRoot } = fixture;
        const project = await projects.open(projectRoot);
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "feature", type: "epic", body: "# Feature" });
        const child = await plans.write({ name: "child", parentId: epic.id, body: "# Implement feature" });
        const writer = await plans.lock(child.id, "first validation host");
        const approved = await plans.approve(child.id, approvalHash(child.body), writer);
        await plans.start(writer, planRevision(approved), { mode: "non_git_in_place" });
        await plans.advance(writer, { type: "implement" });
        const invocations = join(alternateRoot, "checks");
        await workflowValidationCommand.save(projectRoot, `echo check >> '${invocations}'; exit 1`, "exact-project");
        const args = { projectRoot, planName: child.name, writer, runtime: { kind: "host" as const } };
        let result = await runValidationAttempt(args);
        for (let i = 0; i < 3; ++i) {
            const repair = result.hostRequest;
            if (repair?.kind !== "repair") throw new Error("Expected an automatic repair.");
            result = await runValidationAttempt({
                ...args,
                hostResume: { kind: "task_completed", identity: repair.identity, report: "Tried a repair." },
            });
        }
        await plans.unlock(writer);
        const checks = await readFile(invocations, "utf8");
        expect(checks).toBe("check\n".repeat(4));
        const runtime = createInteractiveSessionRuntime();
        try {
            for (let reload = 0; reload < 2; ++reload) {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot });
                const uiAPI = createSilentUiApi();
                const errors: string[] = [];
                const interactions: string[] = [];
                uiAPI.appendSystemMessage = (message, isError) => {
                    if (isError) errors.push(message);
                };
                uiAPI.promptSelect = (_prompt, options) =>
                    Promise.resolve(options.find(({ value }) => value === "validate")?.value ?? null);
                runtime.setInteractionAdapter(sessionId, {
                    requestInteraction(request) {
                        interactions.push(request.type);
                        expect(request.options?.map(({ label }) => label)).toEqual([
                            "Continue validation",
                            "Send follow-up to Engineer",
                            "Come back later",
                        ]);
                        return { outcome: "canceled" };
                    },
                });
                runtime.subscribeSessionEvents(sessionId, (event) => {
                    if (event.type === "system_status" && event.validationProgress?.checks?.ci === "running")
                        interactions.push("running CI");
                });
                await runLoadPlanCommand([child.id], { uiAPI, sessionId, sessionRuntime: runtime });
                expect(errors).toEqual([]);
                expect(await readFile(invocations, "utf8")).toBe(checks);
                expect(interactions).toEqual(["select"]);
                await runtime.closeSession(sessionId);
            }
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

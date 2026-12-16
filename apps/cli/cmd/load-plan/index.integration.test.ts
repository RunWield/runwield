import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalHash, openPlanStore, type Plan } from "@runwield/plan-store";
import { projects, type Project } from "@runwield/projects";
import type { PlanActionEvidence } from "@runwield/workflow/plan-actions";
import { runSavedPlanMenu } from "./plan-menu.ts";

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
    const reviewed: string[] = [];
    const intents: string[] = [];
    const executed: PlanActionEvidence[] = [];
    const validated: string[] = [];
    return {
        messages,
        prompts,
        reviewed,
        intents,
        executed,
        validated,
        ui: {
            appendSystemMessage: (message: string) => {
                messages.push(message);
            },
            promptSelect: (prompt: string, options: { value: string }[]) => {
                prompts.push(prompt);
                const selected = selections.shift();
                if (selected) expect(options.map(({ value }) => value)).toContain(selected);
                return Promise.resolve(selected ?? null);
            },
            promptText: () => Promise.resolve(text ?? null),
        },
        workflows: {
            decompose: () => Promise.resolve(),
            review: (plan: Plan, intent: "resume" | "review") => {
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

test("the picker opens a child by ID and browsing leaves its writer intact", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "feature", type: "epic", body: "Epic" });
        const child = await plans.write({ name: "part", parentId: epic.id, body: "Child text" });
        const writer = await plans.lock(child.id, "other Session");
        const flow = scenario([epic.id, "children", child.id, "view"]);
        await runSavedPlanMenu(project, undefined, flow.ui, flow.workflows);
        expect(flow.messages).toContain(child.body);
        expect(flow.prompts).toHaveLength(4);
        expect(await plans.checkWriter(writer)).toEqual(child);
        await plans.unlock(writer);
    });
});

test("a canceled takeover preserves the other writer and a confirmed takeover rejects its late writes", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "change", body: "Draft" });
        const writer = await plans.lock(plan.id, "other Session");
        const declined = scenario(["edit", "cancel"], "Ignored");
        await runSavedPlanMenu(project, plan.name, declined.ui, declined.workflows);
        expect((await plans.checkWriter(writer)).body).toBe("Draft");

        const accepted = scenario(["edit", "takeover"], "Edited");
        await runSavedPlanMenu(project, plan.id, accepted.ui, accepted.workflows);
        await expect(plans.write({ id: plan.id, body: "Late write" }, writer)).rejects.toThrow("Plan lock lost");
        expect((await plans.get(plan.id)).body).toBe("Edited");
    });
});

test("continuing a changed Plan asks about the current text and saves its approval before execution", async () => {
    await withProject(async (project) => {
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "change", body: "Support both platforms." });
        await plans.approve(plan.id, approvalHash(plan.body));
        const changed = await plans.write({ id: plan.id, body: "Support only Linux." });
        const declined = scenario(["execute", "cancel"]);
        await runSavedPlanMenu(project, plan.name, declined.ui, declined.workflows);
        expect(declined.executed).toEqual([]);
        expect(declined.messages).toContain(changed.body);
        expect((await plans.get(plan.id)).state.approvedHash).toBe(approvalHash(plan.body));
        expect((await plans.get(plan.id)).state.status).toBe("on_hold");

        const accepted = scenario(["resume", "resume", "accept"]);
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
        const held = scenario(["hold", "takeover"], "Waiting on a decision");
        await runSavedPlanMenu(project, plan.id, held.ui, held.workflows);
        expect((await plans.get(plan.id)).state).toMatchObject({
            status: "on_hold",
            holdReason: "Waiting on a decision",
        });
        await expect(plans.checkWriter(writer)).rejects.toThrow("Plan lock lost");
        const resumed = scenario(["resume", "resume"]);
        await runSavedPlanMenu(project, plan.id, resumed.ui, resumed.workflows);
        expect((await plans.get(plan.id)).state.status).toBe("draft");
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

test("viewing a named reviewed Epic is passive and a picker selection can explicitly check delivery", async () => {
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
            await select(epic.name, ["view"]);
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

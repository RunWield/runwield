import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getLoadPlanCompletions } from "./getArgumentCompletions.ts";

test("completions use active Plan names and IDs and disambiguate children with the same name", async () => {
    const root = await mkdtemp(join(tmpdir(), "load-plan-completions-"));
    try {
        expect(await getLoadPlanCompletions("", root)).toEqual([]);
        const { plans } = openPlanStore(await projects.open(root));
        const epic = await plans.write({ name: "first", type: "epic", body: "Parent" });
        const sequence = await plans.write({ name: "second", type: "sequence", body: "Parent" });
        const one = await plans.write({ name: "child", parentId: epic.id, body: "One" });
        const two = await plans.write({ name: "child", parentId: sequence.id, body: "Two" });
        expect(await getLoadPlanCompletions("child", root)).toEqual(
            expect.arrayContaining([
                { label: "child", value: one.id, description: epic.name },
                { label: "child", value: two.id, description: sequence.name },
            ]),
        );
        expect(await getLoadPlanCompletions(epic.id.slice(0, 12), root)).toEqual([
            { label: "first", value: epic.id, description: undefined },
        ]);
        expect(await getLoadPlanCompletions("first", root)).toEqual([]);
        await plans.archive(epic.id);
        expect(await getLoadPlanCompletions("child", root)).toEqual([]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

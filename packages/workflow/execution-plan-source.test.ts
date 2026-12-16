import { test, expect } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { projects } from "@runwield/projects";
import { openPlanStore, approvalHash, planRevision } from "@runwield/plan-store";
import { readValidationPlan } from "./validation-attempt.ts";

test("validation reopens the exact approved Plan and attempt, including the current Markdown formatting", async () => {
    const root = await mkdtemp(join(tmpdir(), "execution-source-"));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "feature", body: "# Heading\n\nOne line.\n" });
    const writer = await plans.lock(draft.id, "test");
    const approved = await plans.approve(draft.id, approvalHash(draft.body), writer);
    const started = await plans.start(writer, planRevision(approved), { mode: "non_git_in_place" });
    const request = {
        projectRoot: root,
        planName: draft.name,
        expectedPlanId: draft.id,
        expectedExecutionId: started.state.executionId,
        writer,
    };
    const body = draft.body.replaceAll("\n", "\r\n");
    const path = join(project.path, "plans", draft.name, "body.md");
    await writeFile(path, body);
    expect((await readValidationPlan(request)).plan.body).toBe(body);
    await expect(readValidationPlan({ ...request, expectedExecutionId: "previous" })).rejects.toThrow(
        "attempt changed",
    );
    await expect(readValidationPlan({ ...request, expectedPlanId: "replacement" })).rejects.toThrow(
        "no longer matches",
    );
    await writeFile(path, "A different requirement.");
    await expect(readValidationPlan(request)).rejects.toThrow("changed after approval");
    const newWriter = await plans.lock(draft.id, "takeover", () => Promise.resolve(true));
    await expect(readValidationPlan(request)).rejects.toThrow("lock lost");
    await plans.unlock(newWriter);
});

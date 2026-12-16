import { test, expect } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { projects } from "@runwield/projects";
import { openPlanStore, approvalHash, planRevision } from "@runwield/plan-store";
import { publishValidatedPlan } from "./publication.ts";
import { runValidationAttempt } from "./validation-supervisor.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";

test("an interrupted publication can finish after explicit acceptance of an external Plan change", async () => {
    const root = await mkdtemp(join(tmpdir(), "published-deviation-"));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    const draft = await plans.write({ name: "example", body: "Implement the proposed change." });
    const writer = await plans.lock(draft.id, "session");
    const approved = await plans.approve(draft.id, approvalHash(draft.body), writer);
    const started = await plans.start(writer, planRevision(approved), { mode: "non_git_in_place" });
    const id = started.state.executionId!;
    const hash = approved.state.approvedHash!;
    await expect(publishValidatedPlan(project, writer, id, hash)).rejects.toThrow("validation");
    await plans.advance(writer, { type: "implement" });
    await plans.advance(writer, { type: "set_status", status: "reviewed" });
    await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
    const published = await publishValidatedPlan(project, writer, id, hash);
    expect(published.state.publication.status).toBe("in_place");
    await plans.unlock(writer);
    const fresh = openPlanStore(await projects.open(root));
    const next = await fresh.plans.lock(draft.id, "resumed");
    const args = {
        projectRoot: root,
        planName: draft.name,
        expectedPlanId: draft.id,
        expectedExecutionId: id,
        writer: next,
        runtime: { kind: "host" as const },
    };
    const changed = "Keep the existing interface.";
    await writeFile(join(project.path, "plans", draft.name, "body.md"), changed);
    expect((await runValidationAttempt(args)).kind).toBe("paused");
    await fresh.plans.decideDeviation(draft.id, approvalHash(changed), null, next);
    expect((await runValidationAttempt(args)).kind).toBe("paused");
    expect((await fresh.plans.get(draft.id)).state.approvedHash).toBe(hash);
    await fresh.plans.decideDeviation(draft.id, approvalHash(changed), "This matches the delivered work.", next);
    expect((await fresh.plans.get(draft.id)).state.heldFromStatus).toBe("reviewed");
    await fresh.plans.advance(next, { type: "set_status", status: "reviewed" });
    const outcome = await runValidationAttempt(args);
    expect(outcome.kind, outcome.reason).toBe("verified");
    const verified = await fresh.plans.get(draft.id);
    expect(verified.state.publication).toEqual(published.state.publication);
    expect(verified.state.deviations).toHaveLength(1);
    expect(verified.state.executionId).toBe(id);
    await fresh.plans.unlock(next);
});

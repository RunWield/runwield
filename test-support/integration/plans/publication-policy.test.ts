import { test } from "node:test";
import { equal, deepEqual } from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { projects } from "@runwield/projects";
import { openPlanStore, approvalHash } from "@runwield/plan-store";
import { workflowExecutionPreferences as preferences } from "@runwield/workflow/execution-preferences";

test("a Project can change each publication preference without rewriting Plan history or approval", async () => {
    const project = await projects.open(await mkdtemp(join(getHomeDir(), "publication-")));
    const { plans } = openPlanStore(project);
    const initialSettings = { ...preferences.read(project.root).publication };
    const plan = await plans.write({ name: "approved", body: "Ship", initialSettings });
    const hash = approvalHash(plan.body);
    await plans.approve(plan.id, hash);
    for (const plans of [true, false])
        for (const workRecords of [true, false])
            for (const autoGenerateRecords of [true, false]) {
                for (const [key, enabled] of [
                    ["planDeliveryCopies", plans],
                    ["workRecordDeliveryCopies", workRecords],
                    ["autoGenerateWorkRecords", autoGenerateRecords],
                ] as const) {
                    await preferences.update(project.root, "project", { key, enabled });
                }
                deepEqual(preferences.read(project.root).publication, { plans, workRecords, autoGenerateRecords });
                const saved = await openPlanStore(project).plans.get(plan.id);
                deepEqual(saved.initialSettings, initialSettings);
                equal(saved.state.approvedHash, hash);
            }
});

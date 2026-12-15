import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runGoldenScenarioChildProcess } from "./child-protocol.ts";

test("Golden project capture reads one saved Plan and its registered worktree", async () => {
    const directory = await mkdtemp(join(tmpdir(), "golden-registry-capture-"));
    const scenarioPath = join(directory, "scenario.ts");
    try {
        await writeFile(
            scenarioPath,
            `
export const scenario = {
    name: "capture-registered-worktree",
    composedTui: true,
    initialPlans: [{ planName: "capture", text: "---\\nstatus: approved\\n---\\n# Capture Plan\\n" }],
    actions: [
        { type: "seedActiveWorktree", planName: "capture" },
        { type: "captureProjectState", planNames: ["capture"] },
    ],
    assertions: [({ state }) => {
        const snapshot = state.projectState;
        if (snapshot.plans.length !== 1 || snapshot.registryEntries.length !== 1)
            throw new Error("Expected one saved Plan and worktree.");
        const [plan] = snapshot.plans;
        const [entry] = snapshot.registryEntries;
        if (plan.attrs.planId !== entry.planId || plan.attrs.status !== "in_progress" || entry.status !== "active")
            throw new Error(JSON.stringify({ plan, entry }));
    }],
};
`,
        );
        const result = await runGoldenScenarioChildProcess({
            scenarioModule: pathToFileURL(scenarioPath).href,
            exportName: "scenario",
            timeoutMs: 30000,
        });
        ok(result.result);
        equal(result.result.actor.remaining.length, 0);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

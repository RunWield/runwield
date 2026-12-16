import { test } from "node:test";
import { tmpdir } from "node:os";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertEquals } from "../../../test-support/assertions.ts";
import { runGoldenScenarioChildProcess } from "./child-protocol.ts";

const cases = [
    { action: "waitForPlanStatus", expected: "approved", event: "project:plan-status" },
    { action: "waitForWorktreeRegistryStatus", expected: "completed", event: "publication:registry-status" },
] as const;

for (const { action, expected, event } of cases) {
    test(`Golden ${action} tolerates a forward wall-clock adjustment`, async () => {
        const root = await mkdtemp(join(tmpdir(), "golden-wait-clock-"));
        const path = join(root, "scenario.ts");
        try {
            await writeFile(
                path,
                `import assert from "node:assert/strict";
import { projectGit, projects } from ${JSON.stringify(import.meta.resolve("@runwield/projects"))};
import { approvalHash, openPlanStore } from ${JSON.stringify(import.meta.resolve("@runwield/plan-store"))};
import { getCwd } from ${JSON.stringify(import.meta.resolve("@runwield/resources/home"))};

const now = Date.now;
const planName = "clock-test";
const action = ${JSON.stringify(action)};
const watchWorktree = action === "waitForWorktreeRegistryStatus";
let started = false;
function completeAfterClockChange() {
    if (started) return;
    started = true;
    setTimeout(() => { Date.now = () => now() + 100000; }, 20);
    setTimeout(async () => {
        assert(Date.now() - now() > 90000);
        const project = projects.inspect(getCwd());
        assert(project);
        const { plans } = openPlanStore(project);
        const plan = await plans.get(planName);
        if (watchWorktree) {
            const worktree = await projectGit.worktree(project, plan.id);
            assert(worktree);
            const commit = await projectGit.branchHead(project.root, worktree.branch);
            const writer = await plans.lock(plan.id, "clock fixture");
            try {
                await plans.advance(writer, { type: "implement", commit });
            } finally {
                await plans.unlock(writer);
            }
        } else {
            await plans.approve(plan.id, approvalHash(plan.body));
        }
    }, 100);
}
export const scenario = {
    name: action,
    composedTui: true,
    initialAgentName: "guide",
    initialPlans: [{ planName, text: "# Clock test" }],
    actions: [
        ...(watchWorktree ? [{ type: "seedActiveWorktree", planName }] : []),
        {
            type: action,
            planName,
            get statuses() {
                completeAfterClockChange();
                return [${JSON.stringify(expected)}];
            },
            timeoutMs: 5000,
        },
    ],
    assertions: [
        (result) => assert(result.events.includes(${JSON.stringify(`${event}:clock-test:${expected}`)})),
    ],
};
`,
            );
            const result = await runGoldenScenarioChildProcess({
                scenarioModule: pathToFileURL(path).href,
                exportName: "scenario",
                timeoutMs: 20000,
            });
            assertEquals(result.result?.actor.remaining, []);
        } finally {
            await rm(root, { recursive: true });
        }
    });
}

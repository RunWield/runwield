import { projects } from "@runwield/projects";
import { approvalHash, openPlanStore } from "@runwield/plan-store";

interface RunningPlanFixtureOptions {
    name: string;
    status?: "in_progress" | "implemented" | "verified";
}

export async function createRunningPlanFixture(
    projectRoot: string,
    { name, status = "in_progress" }: RunningPlanFixtureOptions,
) {
    const project = await projects.open(projectRoot);
    const store = openPlanStore(project);
    const { plans } = store;
    const draft = await plans.write({ name, body: `# ${name}\n` });
    await plans.approve(draft.id, approvalHash(draft.body));
    const writer = await plans.lock(draft.id, "test execution");
    try {
        await plans.start(writer, undefined, { mode: "non_git_in_place" });
        if (status !== "in_progress") await plans.advance(writer, { type: "implement" });
        if (status === "verified") {
            await plans.advance(writer, { type: "set_status", status: "reviewed" });
            await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
            await plans.advance(writer, { type: "publication", outcome: { status: "in_place" } });
            await plans.advance(writer, { type: "verify", at: new Date().toISOString() });
        }
        return { project, store, plan: await plans.get(draft.id) };
    } finally {
        await plans.unlock(writer);
    }
}

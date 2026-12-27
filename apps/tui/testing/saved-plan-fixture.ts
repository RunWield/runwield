import { approvalHash, openPlanStore, planRevision, type PlanStatus } from "@runwield/plan-store";
import { projects } from "@runwield/projects";

type FixtureStatus = Extract<
    PlanStatus,
    "draft" | "implemented" | "reviewed" | "user_verified" | "closed_without_verification" | "verified"
>;

export async function writeSavedTuiPlan(cwd: string, name: string, body: string, status: FixtureStatus = "draft") {
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name, body });
    if (status === "draft") return draft;

    const writer = await plans.lock(draft.id, "TUI test");
    try {
        const at = new Date().toISOString();
        if (status === "user_verified") {
            return await plans.advance(writer, { type: "user_verify", at, note: "Checked by the user." });
        }
        if (status === "closed_without_verification") {
            return await plans.advance(writer, { type: "set_status", status, at, reason: "Stopped by the user." });
        }
        const approved = await plans.approve(draft.id, approvalHash(draft.body), writer);
        const started = await plans.start(writer, planRevision(approved), { mode: "non_git_in_place" });
        const implemented = await plans.advance(writer, { type: "implement" }, planRevision(started));
        if (status === "implemented") return implemented;

        await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
        const reviewed = await plans.advance(writer, { type: "set_status", status: "reviewed" });
        if (status === "reviewed") return reviewed;
        const published = await plans.advance(writer, { type: "publication", outcome: { status: "in_place" } });
        return await plans.advance(writer, { type: "verify", at }, planRevision(published));
    } finally {
        await plans.unlock(writer);
    }
}

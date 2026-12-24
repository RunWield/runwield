import { defineTool } from "@earendil-works/pi-coding-agent";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { toolRegistry } from "@runwield/tools";

const { definition } = toolRegistry.get("read_plan");

export function createReadPlanTool(cwd: string) {
    return defineTool({
        ...definition,
        async execute(_callId, { id }) {
            const project = projects.inspect(cwd);
            if (!project) throw new Error("No saved Project for this folder.");
            const { plans } = openPlanStore(project);
            const plan = await plans.readSavedById(id);
            const details = { ...(await plans.readContext(plan)), body: plan.body };
            const dependencies = details.dependencies.map(
                ({ id, name, status }) => `${name ? `${name} ` : ""}${id} (${status ?? "missing"})`,
            );
            const text = [
                "Current Plan Store metadata:",
                `Saved ID: ${details.id}`,
                `Name: ${details.name}`,
                `Status: ${details.status}`,
                `Placement: ${plan.archived ? "archived" : "active"}`,
                `Hash: ${details.hash}`,
                `Parent: ${details.parentId ?? "none"}`,
                `Dependencies: ${dependencies.join(", ") || "none"}`,
                "",
                "Saved Markdown body (verbatim):",
                plan.body,
            ].join("\n");
            return { content: [{ type: "text", text }], details };
        },
    });
}

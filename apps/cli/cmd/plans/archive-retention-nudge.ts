import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { configuredRetention } from "./prune.ts";

export async function formatArchiveRetentionNudge(cwd: string): Promise<string | null> {
    try {
        const project = projects.inspect(cwd);
        if (!project) return null;
        const due = await openPlanStore(project).plans.previewPrune(await configuredRetention(project.root));
        if (!due.length) return null;
        const noun = due.length === 1 ? "Plan is" : "Plans are";
        return `${due.length} archived ${noun} past retention · run \`wld plans prune\``;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return `Archive retention policy warning: ${message}`;
    }
}

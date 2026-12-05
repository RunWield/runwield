import { projectRetention } from "@runwield/plans/retention";

export async function formatArchiveRetentionNudge(cwd: string): Promise<string | null> {
    try {
        const selection = await projectRetention.previewPlans(cwd);
        if (selection.due.length === 0) return null;
        const noun = selection.due.length === 1 ? "Plan is" : "Plans are";
        return `${selection.due.length} archived ${noun} past retention · run \`wld plans prune\``;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return `Archive retention policy warning: ${message}`;
    }
}

import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getCwd } from "@runwield/resources/home";
import type { CommandCompletionItem } from "../registry.ts";

export async function getLoadPlanCompletions(argumentPrefix: string, cwd = getCwd()): Promise<CommandCompletionItem[]> {
    try {
        const project = projects.inspect(cwd);
        if (!project) return [];
        const entries = await openPlanStore(project).plans.list();
        const counts = new Map<string, number>();
        for (const { name } of entries) counts.set(name, (counts.get(name) ?? 0) + 1);
        if (counts.get(argumentPrefix) === 1 || entries.some(({ id }) => id === argumentPrefix)) return [];
        return entries
            .toSorted((a, b) => a.name.localeCompare(b.name))
            .filter(({ name, id }) => name.startsWith(argumentPrefix) || id.startsWith(argumentPrefix))
            .map(({ id, name, parentId }) => ({
                value: counts.get(name) === 1 && name.startsWith(argumentPrefix) ? name : id,
                label: name,
                description: parentId ? entries.find((entry) => entry.id === parentId)?.name : undefined,
            }));
    } catch {
        return [];
    }
}

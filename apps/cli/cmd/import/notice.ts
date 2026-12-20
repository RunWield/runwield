import { writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Project } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";

function noticePath(project: Project) {
    return join(project.path, "import-0.16-notice");
}

export async function markImportNotice(project: Project) {
    try {
        await writeFile(noticePath(project), "", { flag: "wx", mode: 0o600 });
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
        throw error;
    }
}

export async function importNotice(project: Project) {
    try {
        if (await stat(noticePath(project)).catch(() => undefined)) return;
        const { plans } = openPlanStore(project);
        if ((await plans.list()).length || (await plans.list(true)).length) return;
        if (await markImportNotice(project))
            return "Upgrading from 0.15? Run wld import in your terminal once to copy Plans, Work Records and memories into this Project. New projects can skip this step.";
    } catch {
        // A failed lookup must never prevent startup or report a populated Project as empty.
    }
}

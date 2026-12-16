import { stat } from "node:fs/promises";
import { join } from "node:path";
import { stdin } from "node:process";
import { openPlanStore } from "@runwield/plan-store";
import { openRegistry, projects } from "@runwield/projects";
import { getCwd } from "@runwield/resources/home";
import { doctorCheckMessage } from "./doctor-messages.ts";
import { openLocalPlanStore, openLocalProject, parseStoreArgs, readAnswer } from "./local-store.ts";

export async function runPlansUnlockCommand(argv: string[]) {
    const parsed = parseStoreArgs(argv);
    if (parsed._.length !== 1) throw new Error("Usage: wld plans unlock <name-or-id>");
    const { plans } = await openLocalPlanStore();
    const plan = await plans.get(String(parsed._[0]));
    const released = await plans.clearLock(plan.id, async (owner) => {
        if (!stdin.isTTY) throw new Error("Confirm unlocking the Plan in an interactive terminal.");
        const answer = await readAnswer(`Unlock ${plan.name}? ${owner} will lose write access. [y/N]`);
        return answer === "yes" || answer === "y";
    });
    console.log(released ? "[RunWield] Plan unlocked." : "[RunWield] No lock changed.");
}

export async function runPlansDoctorCommand(argv: string[]) {
    const parsed = parseStoreArgs(argv, { boolean: ["check", "repair"] });
    if (parsed._.length || (parsed.check && parsed.repair))
        throw new Error("Usage: wld plans doctor [--check | --repair]");
    if (parsed.help) {
        console.log("Check saved Plans, dependencies and worktrees. Use --repair to restore a missing Project marker.");
        return;
    }
    const project = parsed.repair ? await openLocalProject() : projects.inspect(getCwd());
    if (!project) {
        console.log("[RunWield] No saved Project found.");
        return;
    }
    const { plans } = openPlanStore(project);
    const registry = openRegistry(project);
    const entries = [...(await plans.list()), ...(await plans.list(true))];
    const ids = new Set(entries.map((e) => e.id));
    const seen = new Set<string>();
    const issues: string[] = [];
    for (const entry of entries) {
        const label = `${entry.name} (${entry.id})`;
        if (seen.has(entry.id)) {
            issues.push(`${label} has a duplicate Plan ID.`);
            continue;
        }
        seen.add(entry.id);
        try {
            const { plan, changed } = await plans.review(entry.id);
            if (changed) issues.push(`${label} changed after approval. Review the new body before continuing.`);
            for (const dependency of plan.dependencies)
                if (!ids.has(dependency)) issues.push(`${label} needs missing Plan ${dependency}.`);
            const worktree = (await registry.get(entry.id))?.worktree;
            if (worktree) {
                const folder = await stat(join(project.path, worktree)).catch((error: NodeJS.ErrnoException) => {
                    if (error.code === "ENOENT") return undefined;
                    throw error;
                });
                if (!folder?.isDirectory()) issues.push(`${label} needs worktree ${worktree}.`);
            }
        } catch (error) {
            issues.push(`${label} needs attention. ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    for (const issue of issues) console.log(issue);
    console.log(
        parsed.repair
            ? `[RunWield] Opened Project ${project.id}. Found ${issues.length} Plan issues.`
            : doctorCheckMessage(issues.length),
    );
}

import { stdin } from "node:process";
import { getCwd } from "@runwield/resources/home";
import { printCommandHelp } from "../help/index.ts";
import { openLocalPlanStore, parseStoreArgs } from "./local-store.ts";

interface PlanRetentionSettings {
    archiveRetentionDays?: number;
}

async function configuredRetention(): Promise<number> {
    const { getCustomSetting } = await import("@runwield/pi-ai/settings");
    const cwd = getCwd();
    const project = getCustomSetting("plans", "project", cwd) as PlanRetentionSettings | undefined;
    const global = getCustomSetting("plans", "global", cwd) as PlanRetentionSettings | undefined;
    return project?.archiveRetentionDays ?? global?.archiveRetentionDays ?? 30;
}

export async function runPlansPruneCommand(argv: string[]): Promise<void> {
    const parsed = parseStoreArgs(argv, { boolean: ["dry-run", "yes"], string: ["retention-days"] });
    if (parsed.help) {
        printCommandHelp("plans");
        return;
    }
    if (parsed._.length || parsed["retention-days"] === "") {
        throw new Error("Usage: wld plans prune [--retention-days <days>] [--dry-run] [--yes]");
    }
    const days =
        parsed["retention-days"] === undefined ? await configuredRetention() : Number(parsed["retention-days"]);
    const { plans } = await openLocalPlanStore();
    const expected = await plans.previewPrune(days);
    console.log(`[RunWield] Archived Plan retention: ${days} day(s). Due: ${expected.length}.`);
    for (const { id, name } of expected) console.log(`  ${name} (${id})`);
    if (parsed["dry-run"] || !expected.length) return;
    if (!parsed.yes) {
        if (!stdin.isTTY) throw new Error("Confirm pruning archived Plans with --yes.");
        if (!/^(y|yes)$/i.test(prompt("Permanently delete these archived Plan families? [y/N]")?.trim() ?? "")) {
            console.log("[RunWield] Archive prune canceled.");
            return;
        }
    }
    const removed = await plans.prune(days, { expected });
    console.log(`[RunWield] Pruned ${removed.length} archived Plan(s).`);
}

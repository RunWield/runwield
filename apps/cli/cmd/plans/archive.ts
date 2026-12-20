import type { Entry } from "@runwield/plan-store";
import { printCommandHelp } from "../help/index.ts";
import { inspectLocalPlanStore, openLocalPlanStore, parseStoreArgs } from "./local-store.ts";

export async function printPlans(archived: boolean): Promise<void> {
    const store = await inspectLocalPlanStore();
    const entries = store ? await store.plans.list(archived) : [];
    if (!entries.length) {
        console.log(
            archived
                ? "[RunWield] No archived plans found."
                : "[RunWield] No saved plans found. Use wld plans import <file-or-folder> to import existing Plans.",
        );
        return;
    }

    console.log(archived ? "[RunWield] Archived plans:" : "[RunWield] Active plans:");
    const names = new Map(entries.map(({ id, name }) => [id, name]));
    for (const entry of entries.toSorted((left, right) => left.name.localeCompare(right.name))) {
        const name = entry.parentId ? `${names.get(entry.parentId) ?? entry.parentId}/${entry.name}` : entry.name;
        console.log(`  ${name} (${entry.id})`);
    }
}

export function archivedEntry(entries: Entry[], target: string): Entry {
    const ref = target.replace(/^archived\//, "");
    const byId = entries.find(({ id }) => id === ref);
    if (byId) return byId;
    const matches = entries.filter(({ name }) => name === ref);
    if (!matches.length) throw new Error(`Archived Plan not found: ${target}`);
    if (matches.length > 1) throw new Error(`Ambiguous archived Plan name "${ref}". Use the ID.`);
    return matches[0];
}

export async function runPlansArchiveCommand(argv: string[]): Promise<void> {
    if (argv[0] === "restore") return runPlansRestoreCommand(argv.slice(1));
    const parsed = parseStoreArgs(argv, { boolean: ["all"], string: ["status"] });
    if (parsed.help) {
        printCommandHelp("plans");
        return;
    }
    const target = parsed._[0];
    if (parsed.all) {
        if (target !== undefined || !parsed.status) throw new Error("Usage: wld plans archive --all --status <status>");
        const store = await inspectLocalPlanStore();
        if (!store) {
            console.log("[RunWield] No saved plans found.");
            return;
        }
        const { plans } = store;
        const entries = (await plans.list()).filter(({ parentId }) => !parentId);
        let archived = 0;
        let failed = 0;
        for (const entry of entries) {
            try {
                const observed = await plans.get(entry.id);
                if (observed.state.status !== parsed.status) continue;
                const plan = await plans.archive(entry.id, observed);
                console.log(`[RunWield] Archived ${plan.name} (${plan.id}).`);
                archived++;
            } catch (error) {
                console.error(
                    `[RunWield] Could not archive ${entry.name}. ${error instanceof Error ? error.message : String(error)}`,
                );
                failed++;
            }
        }
        console.log(`[RunWield] Archived ${archived} Plan(s) with status ${parsed.status}.`);
        if (failed) throw new Error(`Bulk archive failed for ${failed} Plan(s).`);
        return;
    }
    if (parsed.status !== undefined || parsed._.length > 1) throw new Error("Usage: wld plans archive [<name-or-id>]");
    if (target === undefined) return printPlans(true);
    const { plans } = await openLocalPlanStore();
    const plan = await plans.archive(String(target));
    console.log(`[RunWield] Archived ${plan.name} (${plan.id}).`);
}

export async function runPlansRestoreCommand(argv: string[]): Promise<void> {
    const parsed = parseStoreArgs(argv);
    if (parsed.help) {
        printCommandHelp("plans");
        return;
    }
    if (parsed._.length !== 1) throw new Error("Usage: wld plans restore <name-or-id>");
    const { plans } = await openLocalPlanStore();
    const entry = archivedEntry(await plans.list(true), String(parsed._[0]));
    const plan = await plans.restore(entry.id);
    console.log(`[RunWield] Restored ${plan.name} (${plan.id}).`);
}

import process from "node:process";
import { formatDeliveryReportText, parseDeliveryReport } from "@runwield/workflow/delivery-report";
import { printCommandHelp } from "../help/index.ts";
import { archivedEntry } from "./archive.ts";
import { inspectLocalPlanStore, parseStoreArgs } from "./local-store.ts";

export async function runPlansReportCommand(argv: string[]): Promise<void> {
    const parsed = parseStoreArgs(argv, { boolean: ["json"] });
    if (parsed.help) {
        printCommandHelp("plans");
        return;
    }
    if (parsed._.length !== 1) throw new Error("Usage: wld plans report <plan-name-or-id> [--json]");
    const target = String(parsed._[0]);
    const store = await inspectLocalPlanStore();
    if (!store) throw new Error(`Plan not found: ${target}. No saved Project for this folder.`);
    const { plans } = store;
    const ref = target.startsWith("archived/") ? archivedEntry(await plans.list(true), target).id : target;
    const json = await plans.deliveryReport(ref);
    if (json === undefined) {
        console.error(`No delivery report recorded for ${target}.`);
        process.exitCode = 1;
        return;
    }
    if (parsed.json) process.stdout.write(json);
    else console.log(formatDeliveryReportText(parseDeliveryReport(json)));
}

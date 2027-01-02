import { resolve } from "node:path";
import { readWorkRecordSources, workRecordSummary, type WorkRecord } from "@runwield/plan-store";
import { getCwd } from "@runwield/resources/home";
import { printCommandHelp } from "../help/index.ts";
import { inspectLocalPlanStore, openLocalPlanStore, parseStoreArgs } from "../plans/local-store.ts";
import { readSavedMarkdown } from "../plans/read.ts";
import type { WorkRecordCommandOptions } from "./maintenance.ts";

export type { WorkRecordCommandOptions } from "./maintenance.ts";

function recordLabel({ archived, supersededBy, id, name }: WorkRecord): string {
    return `  ${name} (${id})${archived ? " [archived]" : ""}${supersededBy ? ` [superseded by ${supersededBy}]` : ""}`;
}

function searchMatch(record: WorkRecord): string {
    return [
        recordLabel(record),
        ...(record.completionMode ? [`    completionMode: ${record.completionMode}`] : []),
        `    sourcePlans: ${record.planIds.join(", ") || "none"}`,
        `    Summary:\n${workRecordSummary(record.body).replace(/^/gm, "      ")}`,
    ].join("\n");
}

function printRecords(records: WorkRecord[], format = recordLabel): void {
    if (!records.length) {
        console.log("[RunWield] No Work Records found.");
        return;
    }
    console.log("[RunWield] Work Records:");
    for (const record of records) console.log(format(record));
}

export async function runWorkRecordsCommand(argv: string[], options: WorkRecordCommandOptions = {}): Promise<void> {
    const subcommand = argv[0] && !argv[0].startsWith("-") ? argv[0] : "list";
    const rest = argv[0] === subcommand ? argv.slice(1) : argv;
    const separator = rest.indexOf("--");
    const helpArgs =
        subcommand === "retry" && rest[0] === "--"
            ? []
            : subcommand === "search" && separator !== -1
              ? rest.slice(0, separator)
              : rest;
    if (helpArgs.includes("--help") || helpArgs.includes("-h") || subcommand === "help") {
        printCommandHelp("wr");
        return;
    }

    switch (subcommand) {
        case "read": {
            const parsed = parseStoreArgs(rest, { boolean: ["stdout", "no-open"], string: ["project"] });
            if (parsed._.length !== 1 || parsed.project === "" || (parsed.stdout && parsed["no-open"])) {
                throw new Error(
                    "Usage: wld wr read <record-id-or-name> [--project <project-id>] [--stdout | --no-open]",
                );
            }
            const store = await inspectLocalPlanStore(parsed.project);
            if (!store) throw new Error("No Work Records found.");
            const { workRecords } = store;
            const record = await workRecords.get(String(parsed._[0]));
            return readSavedMarkdown(record, Boolean(parsed.stdout), Boolean(parsed["no-open"]));
        }
        case "import": {
            const parsed = parseStoreArgs(rest);
            if (parsed._.length !== 1) throw new Error("Usage: wld wr import <file-or-folder>");
            const path = resolve(getCwd(), String(parsed._[0]));
            const sources = await readWorkRecordSources(path);
            const { workRecords } = await openLocalPlanStore();
            for (const source of sources) {
                const record = await workRecords.import(source);
                console.log(`[RunWield] Imported Work Record ${record.name} (${record.id}).`);
            }
            return;
        }
        case "list":
        case "search": {
            const parsed = parseStoreArgs(rest, { boolean: ["all"] });
            const query = parsed._.map(String).join(" ").trim();
            if (subcommand === "list" && parsed._.length) throw new Error("Usage: wld wr list [--all]");
            if (subcommand === "search" && !query) throw new Error("Usage: wld wr search <query> [--all]");
            const store = await inspectLocalPlanStore();
            if (!store) return printRecords([]);
            const { workRecords } = store;
            const all = Boolean(parsed.all);
            if (subcommand === "search") return printRecords(await workRecords.search(query, all), searchMatch);
            printRecords((await workRecords.list(all)).sort((left, right) => left.name.localeCompare(right.name)));
            return;
        }
        case "archive":
        case "restore": {
            const parsed = parseStoreArgs(rest);
            if (parsed._.length !== 1) throw new Error(`Usage: wld wr ${subcommand} <record-id-or-name>`);
            const store = await inspectLocalPlanStore();
            if (!store) throw new Error("No Work Records found.");
            const record = await store.workRecords[subcommand](String(parsed._[0]));
            console.log(
                `[RunWield] ${subcommand === "archive" ? "Archived" : "Restored"} ${record.name} (${record.id}).`,
            );
            return;
        }
        case "prune":
        case "retry":
        case "backfill":
        case "supersede": {
            const { runWorkRecordMaintenanceCommand } = await import("./maintenance.ts");
            return runWorkRecordMaintenanceCommand(argv, options);
        }
        default:
            throw new Error(`Unknown Work Records command: ${subcommand}. Try wld wr --help.`);
    }
}

import { createHash } from "node:crypto";
import {
    closeSync,
    constants,
    copyFileSync,
    createReadStream,
    fsyncSync,
    lstatSync,
    mkdtempSync,
    openSync,
    readSync,
    realpathSync,
    renameSync,
    rmdirSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import type { JsonRecord, JsonValue } from "@runwield/parsing/jsonc";
import { getCustomSetting } from "@runwield/pi-ai/settings";
import { isProjectId, projects } from "@runwield/projects";
import { syncParentDirectory } from "@runwield/resources/fs";
import { personalGlobalRoot } from "@runwield/resources/personal";
import { workflowMetrics } from "@runwield/workflow/metrics";

const usage = `bun scripts/import-workflow-metrics.ts --project ID --source BUCKET [--source BUCKET ...]
  [--legacy-root /old/checkout ...] [--apply]
BUCKET is a directory name under ~/.wld/workflow-metrics. Use --source only after verifying ownership.
UUID buckets are dedicated journals. For folder-based buckets, repeat --legacy-root for each exact checkout spelling.
Without --apply the command only previews the import. It never deletes source journals.`;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function record(value: JsonValue | undefined): JsonRecord | undefined {
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function journalStamp(path: string): string {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile() || realpathSync(path) !== path) throw new Error(`Expected a regular journal file: ${path}`);
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

async function* readRows(path: string) {
    const file = openSync(path, "r");
    try {
        const lastByte = Buffer.alloc(1);
        const size = lstatSync(path).size;
        if (size && (readSync(file, lastByte, 0, 1, size - 1) !== 1 || lastByte[0] !== 10)) {
            throw new Error(`Incomplete last row in ${path}`);
        }
    } finally {
        closeSync(file);
    }
    const input = createReadStream(path, { encoding: "utf8" });
    const rows = createInterface({ input, crlfDelay: Infinity });
    let lineNumber = 0;
    try {
        for await (const line of rows) {
            lineNumber++;
            const value: JsonValue = JSON.parse(line);
            const row = record(value);
            if (
                !row ||
                (row.v !== 1 && row.v !== 2) ||
                typeof row.event !== "string" ||
                typeof row.ts !== "string" ||
                !Number.isFinite(Date.parse(row.ts)) ||
                (row.v === 2 && (typeof row.eventId !== "string" || !row.eventId))
            )
                throw new Error("Invalid metric record");
            yield row;
        }
    } catch (error) {
        throw new Error(`${path}:${lineNumber}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
        rows.close();
        input.destroy();
    }
}

function rowDigest(row: JsonRecord): string {
    // Adoption can change the history identity and the spelling of the checkout root.
    const {
        historyEpoch: _history,
        initialHistoryEpoch: _initial,
        recordingGeneration: _generation,
        cwdHash: _cwd,
        ...observation
    } = row;
    const text = JSON.stringify(observation, (_key, value: JsonValue) => {
        const obj = record(value);
        return obj
            ? Object.fromEntries(
                  Object.keys(obj)
                      .sort()
                      .map((key) => [key, obj[key]]),
              )
            : value;
    });
    return createHash("sha256").update(text).digest("base64");
}

function assertNoExportGrant(projectId: string, root: string) {
    const settings = getCustomSetting("metricsExport", "global", root, { strict: true });
    if (settings === undefined) return;
    const destinations = record(settings)?.destinations;
    if (!Array.isArray(destinations)) throw new Error("Cannot verify metrics export approvals");
    for (const destination of destinations) {
        const starts = record(destination)?.projects;
        if (!Array.isArray(starts)) throw new Error("Cannot verify metrics export approvals");
        if (
            starts.some((start) => {
                const saved = record(start);
                return typeof saved?.projectId !== "string" || saved.projectId === projectId;
            })
        ) {
            throw new Error(
                "Remove the destination Project from metrics export approvals (including path-only approvals) before applying. Reapprove it after the import to exclude imported rows from export.",
            );
        }
    }
}

function isCoverageControl(row: JsonRecord): boolean {
    return row.event === "history_epoch" || row.event === "collection_epoch" || row.event === "measurement_gap";
}

async function main() {
    const { values: args } = parseArgs({
        options: {
            project: { type: "string" },
            source: { type: "string", multiple: true },
            "legacy-root": { type: "string", multiple: true },
            apply: { type: "boolean" },
            help: { type: "boolean", short: "h" },
        },
    });
    if (args.help) return console.log(usage);
    const sourceNames = [...new Set(args.source)];
    if (!isProjectId(args.project) || !sourceNames.length) throw new Error(usage);
    const project = projects.byIdSync(args.project);
    if (!project) throw new Error(`Unknown destination Project: ${args.project}`);
    for (const name of sourceNames) {
        if (!/^[\w.-]+$/.test(name) || name === "." || name === ".." || name === project.id) {
            throw new Error(`Invalid source bucket: ${name}`);
        }
    }
    const roots = args["legacy-root"] ?? [];
    if (roots.some((root) => !isAbsolute(root)) || (sourceNames.some((name) => !uuid.test(name)) && !roots.length)) {
        throw new Error("Folder-based journals require an absolute --legacy-root for each checkout spelling");
    }
    const hashes = new Set(await Promise.all(roots.map(workflowMetrics.projects.hashRoot)));
    const journals = join(realpathSync(personalGlobalRoot()), "workflow-metrics");
    const directory = join(journals, project.id);
    const target = join(directory, "metrics.jsonl");
    const sources = sourceNames.map((name) => ({ name, path: join(journals, name, "metrics.jsonl") }));
    const stamps = new Map([target, ...sources.map(({ path }) => path)].map((path) => [path, journalStamp(path)]));
    const epoch = workflowMetrics.journal.readReportEpoch(target);
    if (epoch === "initial") throw new Error("The destination must have an initialized journal");
    const assertUnchanged = () => {
        for (const [path, stamp] of stamps) {
            if (journalStamp(path) !== stamp) throw new Error(`Journal changed during the scan. Retry: ${path}`);
        }
        if (workflowMetrics.journal.readReportEpoch(target) !== epoch)
            throw new Error("Destination history changed. Retry.");
    };

    if (args.apply) assertNoExportGrant(project.id, project.root);
    const ids = new Map<string, string>();
    const legacyCopies = new Map<string, number>();
    let clearedAt = -Infinity;
    for await (const row of readRows(target)) {
        if (row.event === "history_epoch" && typeof row.ts === "string")
            clearedAt = Math.max(clearedAt, Date.parse(row.ts));
        if (isCoverageControl(row) || (row.historyEpoch && row.historyEpoch !== epoch)) continue;
        const digest = rowDigest(row);
        if (row.v === 2 && typeof row.eventId === "string") {
            const previous = ids.get(row.eventId);
            if (previous !== undefined && previous !== digest)
                throw new Error(`Conflicting destination event ID: ${row.eventId}`);
            ids.set(row.eventId, digest);
        } else legacyCopies.set(digest, (legacyCopies.get(digest) ?? 0) + 1);
    }

    const scratch = args.apply ? mkdtempSync(join(directory, ".metrics-import-")) : undefined;
    const staged = scratch ? join(scratch, "metrics.jsonl") : undefined;
    try {
        if (staged) copyFileSync(target, staged, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        const fd = staged ? openSync(staged, "a") : undefined;
        const reports = [];
        let conflicts = 0;
        let added = 0;
        try {
            for (const { name, path } of sources) {
                const report = {
                    source: name,
                    added: 0,
                    duplicates: 0,
                    otherRoots: 0,
                    controls: 0,
                    beforeClear: 0,
                    conflicts: 0,
                };
                reports.push(report);
                const occurrences = new Map<string, number>();
                const dedicated = uuid.test(name);
                let pending = "";
                for await (const row of readRows(path)) {
                    if (isCoverageControl(row)) {
                        report.controls++;
                        continue;
                    }
                    if (!dedicated && (typeof row.cwdHash !== "string" || !hashes.has(row.cwdHash))) {
                        report.otherRoots++;
                        continue;
                    }
                    if (typeof row.ts === "string" && Date.parse(row.ts) < clearedAt) {
                        report.beforeClear++;
                        continue;
                    }
                    const digest = rowDigest(row);
                    if (row.v === 2 && typeof row.eventId === "string") {
                        const previous = ids.get(row.eventId);
                        if (previous !== undefined) {
                            if (previous === digest) report.duplicates++;
                            else report.conflicts++;
                            continue;
                        }
                        ids.set(row.eventId, digest);
                    } else {
                        const occurrence = (occurrences.get(digest) ?? 0) + 1;
                        occurrences.set(digest, occurrence);
                        if (occurrence <= (legacyCopies.get(digest) ?? 0)) {
                            report.duplicates++;
                            continue;
                        }
                        legacyCopies.set(digest, occurrence);
                    }
                    report.added++;
                    if (fd !== undefined) {
                        const { initialHistoryEpoch: _initial, recordingGeneration: _generation, ...metric } = row;
                        pending += JSON.stringify({ ...metric, historyEpoch: epoch }) + "\n";
                        if (pending.length >= 64 * 1024) {
                            writeFileSync(fd, pending);
                            pending = "";
                        }
                    }
                }
                if (fd !== undefined && pending) writeFileSync(fd, pending);
                conflicts += report.conflicts;
                added += report.added;
            }
            if (fd !== undefined) fsyncSync(fd);
        } finally {
            if (fd !== undefined) closeSync(fd);
        }
        assertUnchanged();
        if (conflicts && args.apply) {
            console.table(reports);
            throw new Error("Conflicting event IDs. No rows were imported.");
        }
        if (staged && added) {
            await workflowMetrics.export.withConfigurationLock(async () => {
                assertNoExportGrant(project.id, project.root);
                await workflowMetrics.journal.withLock(target, () => {
                    assertUnchanged();
                    // Keep all existing byte positions and publish only a complete append.
                    renameSync(staged, target);
                    syncParentDirectory(target);
                });
            });
        }
        console.table(reports);
        console.log(
            `${args.apply ? "Imported" : "Would import"} ${added} metric rows into ${project.id}. Sources left in place.`,
        );
        if (conflicts) console.log("Resolve conflicting event IDs before applying.");
    } finally {
        if (scratch && staged) {
            rmSync(staged, { force: true });
            rmdirSync(scratch);
        }
    }
}

await main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
});

/** Crash instrumentation wraps real filesystem writes; no Core machinery is replaced. */
import fs from "node:fs";
import promises from "node:fs/promises";
import process from "node:process";
import { readAttachedRecord } from "@runwield/workflow/attached-record-encoding";
import type { AttachedJsonObject, AttachedOperationName } from "@runwield/workflow/attached-operations";

type DriverConfig = {
    projectRoot: string;
    operation: AttachedOperationName;
    input: AttachedJsonObject;
    crashPoint?: string;
    timing?: "before" | "after";
    cleanupGate?: { registryPath: string; attemptId: string; entered: string; release: string };
};
interface SavedWrite {
    schemaVersion?: number;
    kind?: string;
    state?: { status?: string; publication?: { status: string } };
    validationCheckpoint?: string;
}
const config: DriverConfig = JSON.parse(await promises.readFile(process.argv[2], "utf8"));

function crashPoint(from: fs.PathLike, to: fs.PathLike): string {
    try {
        const target = String(to);
        if (target.includes("/work-records/") && fs.statSync(from).isDirectory()) return "record_saved";
        const saved: SavedWrite = JSON.parse(fs.readFileSync(from, "utf8"));
        if (target.includes("/attached/workflows/") && saved.schemaVersion) {
            const record = readAttachedRecord(String(from));
            if (record.closure?.reason === "delivered") return "delivered_record";
            if (record.validation?.resume?.kind === "decision") return "code_review_decision";
            const request = record.validation?.request;
            if (request?.kind === "decision" && request.interaction.type === "code_review") return "code_review_wait";
            if (request?.kind === "recorder") return "recorder_wait";
        }
        if (saved.kind === "plan") {
            if (saved.state?.status === "verified" && saved.state.publication?.status === "in_place")
                return "in_place_verified";
            const checkpoint: { recordSections?: string } = JSON.parse(saved.validationCheckpoint ?? "{}");
            if (checkpoint.recordSections) return "recorder_sections";
        }
    } catch {
        // Files that are not workflow evidence do not define a crash boundary.
    }
    return "";
}
function crashIf(point: string, timing: "before" | "after") {
    if (point === config.crashPoint && (config.timing ?? "after") === timing) process.exit(86);
}
const rename = promises.rename;
promises.rename = async (from, to) => {
    const point = crashPoint(from, to);
    crashIf(point, "before");
    await rename(from, to);
    const gate = config.cleanupGate;
    if (gate && String(to) === gate.registryPath) {
        const registry: { entries: Array<{ id: string }> } = JSON.parse(await promises.readFile(to, "utf8"));
        if (!registry.entries.some((entry) => entry.id === gate.attemptId)) {
            await promises.writeFile(gate.entered, "cleanup persisted\n");
            while (
                !(await promises.stat(gate.release).then(
                    () => true,
                    () => false,
                ))
            )
                await new Promise((resolve) => setTimeout(resolve, 10));
        }
    }
    crashIf(point, "after");
};
const renameSync = fs.renameSync;
fs.renameSync = (from, to) => {
    const point = crashPoint(from, to);
    crashIf(point, "before");
    renameSync(from, to);
    crashIf(point, "after");
};
// Bun's named builtin exports need an explicit module refresh after instrumentation.
const { mock } = await import("bun:test");
mock.module("node:fs", () => ({ ...fs, default: fs }));
mock.module("node:fs/promises", () => ({ ...promises, default: promises }));
const { runAttachedOperation } = await import("@runwield/connect");
const result = await runAttachedOperation(config.operation, config.projectRoot, JSON.stringify(config.input));
console.log("ATTACHED_RESULT=" + JSON.stringify(result));

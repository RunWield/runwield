import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { isExportableMetric, type MetricsJournalRow } from "./metrics-export-record.ts";
import { exportDestinationDirectory, replaceExportFile } from "./metrics-export-storage.ts";

export interface MetricsExportCursorStart {
    grantId: string;
    historyEpoch: string;
    offset: number;
}

export interface MetricsExportPosition {
    offset: number;
    eventId: string;
}
export interface MetricsExportProjectCursor {
    grantId: string;
    startEpoch: string;
    startOffset: number;
    historyEpoch: string;
    offset: number;
    startedExecutions?: string[];
    pending: MetricsExportPosition[];
}
export interface MetricsExportCursors {
    [projectRef: string]: MetricsExportProjectCursor;
}
interface PositionedRow {
    offset: number;
    end: number;
    row: MetricsJournalRow;
}

export function writeMetricsExportCursors(destinationId: string, cursors: MetricsExportCursors): void {
    replaceExportFile(join(exportDestinationDirectory(destinationId), "cursor.json"), JSON.stringify(cursors));
}

export function readMetricsExportCursors(destinationId: string): MetricsExportCursors {
    try {
        return JSON.parse(readFileSync(join(exportDestinationDirectory(destinationId), "cursor.json"), "utf8"));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
        throw error;
    }
}
function readRows(path: string, offset: number, firstOnly = false): PositionedRow[] {
    let file;
    try {
        file = openSync(path, "r");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    }
    let bytes;
    try {
        const size = fstatSync(file).size;
        bytes = new Uint8Array(Math.max(0, firstOnly ? Math.min(16_384, size - offset) : size - offset));
        let read = 0;
        while (read < bytes.length) {
            const n = readSync(file, bytes, read, bytes.length - read, offset + read);
            if (n === 0) break;
            read += n;
        }
        bytes = bytes.subarray(0, read);
    } finally {
        closeSync(file);
    }
    const rows: PositionedRow[] = [];
    let start = 0;
    for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] !== 10) continue;
        try {
            rows.push({
                offset: offset + start,
                end: offset + i + 1,
                row: JSON.parse(new TextDecoder().decode(bytes.subarray(start, i))),
            });
        } catch {
            /* Invalid journal rows are never candidates. */
        }
        start = i + 1;
        if (firstOnly) break;
    }
    return rows;
}
export function scanMetricsExportProject(
    path: string,
    start: MetricsExportCursorStart,
    previous: MetricsExportProjectCursor | undefined,
    epoch: string,
): MetricsExportProjectCursor {
    const cursor: MetricsExportProjectCursor =
        previous &&
        previous.grantId === start.grantId &&
        previous.startEpoch === start.historyEpoch &&
        previous.startOffset === start.offset &&
        previous.historyEpoch === epoch &&
        previous.startedExecutions
            ? structuredClone(previous)
            : {
                  grantId: start.grantId,
                  startEpoch: start.historyEpoch,
                  startOffset: start.offset,
                  historyEpoch: epoch,
                  offset: epoch === start.historyEpoch ? start.offset : 0,
                  pending: [],
              };
    cursor.startedExecutions ??= [];
    const startedExecutions = new Set(cursor.startedExecutions);
    for (const positioned of readRows(path, cursor.offset)) {
        cursor.offset = positioned.end;
        const row = positioned.row;
        if (row.v !== 2 || row.historyEpoch !== epoch) continue;
        if (row.event === "execution_started" && row.executionId) startedExecutions.add(row.executionId);
        if (isExportableMetric(row) && (!row.executionId || startedExecutions.has(row.executionId))) {
            cursor.pending.push({ offset: positioned.offset, eventId: row.eventId });
        }
    }
    cursor.startedExecutions = [...startedExecutions];
    return cursor;
}
export function readMetricsExportRow(
    path: string,
    position: MetricsExportPosition,
    epoch: string,
): MetricsJournalRow | null {
    const positioned = readRows(path, position.offset, true)[0];
    return positioned?.offset === position.offset &&
        positioned.row.eventId === position.eventId &&
        positioned.row.historyEpoch === epoch
        ? positioned.row
        : null;
}

/**
 * @module shared/work-records/list
 * Filtering and CLI formatting for canonical Work Records.
 */

import { workRecords } from "@runwield/plans/work-records";
import { formatPlannedWorkLabel } from "../../constants.ts";
import type { ProjectWorkRecord } from "@runwield/plans/store";

interface WorkRecordListOptions {
    includeAll?: boolean;
    displayPath?: (record: ProjectWorkRecord) => string;
}

export function formatWorkRecordScopeLabel(scope: string, workKind?: string): string {
    if (scope === "planned_change" || scope === "feature") return formatPlannedWorkLabel(workKind);
    if (scope === "quick_fix") return "Quick fix";
    if (scope === "epic") return "Epic";
    return String(scope || "unknown");
}

export function filterWorkRecordsForList(
    records: ProjectWorkRecord[],
    options: WorkRecordListOptions = {},
): ProjectWorkRecord[] {
    const filtered = options.includeAll ? records : records.filter(workRecords.views.isCurrent);
    return filtered.sort(
        (a, b) => b.attrs.createdAt.localeCompare(a.attrs.createdAt) || a.title.localeCompare(b.title),
    );
}

export function formatWorkRecordListEntry(record: ProjectWorkRecord, displayPath = record.relativePath): string {
    const sourcePlans = record.attrs.provenance?.sourcePlans || [];
    const evidence = record.attrs.provenance?.evidence || [];
    const lines = [
        `- ${record.title}`,
        `  recordId: ${record.attrs.recordId}`,
        `  status: ${record.attrs.status}`,
        `  work: ${formatWorkRecordScopeLabel(record.attrs.scope, record.attrs.workKind)}`,
        `  scope: ${record.attrs.scope}`,
        ...(record.attrs.workKind ? [`  workKind: ${record.attrs.workKind}`] : []),
        `  origin: ${record.attrs.origin}`,
        `  completionMode: ${record.attrs.completionMode}`,
    ];
    if (sourcePlans.length) lines.push(`  sourcePlans: ${sourcePlans.join(", ")}`);
    if (evidence.length) lines.push(`  evidence: ${evidence.map((entry) => entry.path).join(", ")}`);
    lines.push(`  path: ${displayPath}`);
    for (const notice of workRecords.views.notices(record)) lines.push(`  ${notice}`);
    return lines.join("\n");
}

export function formatWorkRecordList(records: ProjectWorkRecord[], options: WorkRecordListOptions = {}): string {
    const listed = filterWorkRecordsForList(records, options);
    if (!listed.length) {
        return options.includeAll ? "[RunWield] No Work Records found." : "[RunWield] No current Work Records found.";
    }
    const heading = options.includeAll ? "[RunWield] Work Records:" : "[RunWield] Current Work Records:";
    return [
        heading,
        "",
        ...listed.map((record) => formatWorkRecordListEntry(record, options.displayPath?.(record))),
    ].join("\n");
}

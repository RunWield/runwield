import type {
    WorkRecordHydratedResult,
    WorkRecordReadResult,
    WorkRecordSearchResult,
} from "@runwield/plans/work-records";
import { toolRegistry } from "@runwield/tools";

export function formatPlannedWorkLabel(workKind: string | null | undefined) {
    switch (toolRegistry.get("triage_report").normalizeWorkKind(workKind)) {
        case "BUG_FIX":
            return "Planned bug fix";
        case "FEATURE":
            return "Planned feature";
        case "REFACTOR":
            return "Planned refactor";
        case "MAINTENANCE":
            return "Planned maintenance";
        case "DOCUMENTATION":
            return "Planned documentation";
        default:
            return "Planned change";
    }
}

export function formatWorkRecordScopeLabel(scope: string, workKind?: string): string {
    if (scope === "planned_change" || scope === "feature") return formatPlannedWorkLabel(workKind);
    if (scope === "quick_fix") return "Quick fix";
    if (scope === "epic") return "Epic";
    return String(scope || "unknown");
}

function formatWorkRecordSearchResult(result: WorkRecordHydratedResult) {
    const lines = [
        `- ${result.title}`,
        `  recordId: ${result.recordId}`,
        `  status: ${result.status}`,
        `  work: ${formatWorkRecordScopeLabel(result.scope, result.workKind)}`,
        `  scope: ${result.scope}`,
        ...(result.workKind ? [`  workKind: ${result.workKind}`] : []),
        `  origin: ${result.origin}`,
        `  completionMode: ${result.completionMode}`,
    ];
    if (result.sourcePlans.length) lines.push(`  sourcePlans: ${result.sourcePlans.join(", ")}`);
    const tickets = result.tickets || [];
    if (tickets.length) lines.push(`  tickets: ${tickets.map((ticket) => ticket.url).join(", ")}`);
    lines.push(`  path: ${result.path}`, "  Summary:", ...result.summary.split("\n").map((line) => `    ${line}`));
    for (const notice of result.notices) lines.push(`  ${notice}`);
    return lines.join("\n");
}

export function formatWorkRecordSearchResults(result: WorkRecordSearchResult) {
    const lines = [`[RunWield] Work Record search results for: ${result.query}`];
    if (result.bootstrapped) {
        lines.push(
            `[RunWield] Work Record index was empty; rebuilt ${result.rebuild?.added || 0}/${
                result.rebuild?.total || 0
            } record(s).`,
        );
    }
    if (!result.records.length) {
        lines.push(
            result.accessMode === "all" ? "No matching Work Records found." : "No matching current Work Records found.",
        );
    } else lines.push("", ...result.records.map(formatWorkRecordSearchResult));
    if (result.staleRecordIds.length) {
        lines.push(
            "",
            `WARNING: discarded stale index candidate(s): ${result.staleRecordIds.join(
                ", ",
            )}. Run wld wr index rebuild.`,
        );
    }
    return lines.join("\n");
}

export function formatWorkRecordReadResult(result: WorkRecordReadResult) {
    const lines = [
        `[RunWield] Work Record: ${result.title}`,
        `recordId: ${result.recordId}`,
        `status: ${result.status}`,
        `work: ${formatWorkRecordScopeLabel(result.scope, result.workKind)}`,
        `scope: ${result.scope}`,
        ...(result.workKind ? [`workKind: ${result.workKind}`] : []),
        `origin: ${result.origin}`,
        `completionMode: ${result.completionMode}`,
    ];
    if (result.sourcePlans.length) lines.push(`sourcePlans: ${result.sourcePlans.join(", ")}`);
    const tickets = result.tickets || [];
    if (tickets.length) lines.push(`tickets: ${tickets.map((ticket) => ticket.url).join(", ")}`);
    lines.push(`path: ${result.path}`);
    for (const notice of result.notices) lines.push(notice);
    lines.push("", result.body.trim());
    return lines.join("\n");
}

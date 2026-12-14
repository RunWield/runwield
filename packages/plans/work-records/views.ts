import type { ProjectWorkRecord } from "./documents.ts";
import type { WorkRecordHydratedResult } from "../work-records.ts";

function isCurrentWorkRecord(record: ProjectWorkRecord): boolean {
    return record.attrs.status === "approved" && !record.attrs.archivedAt && !record.attrs.supersededBy;
}

function workRecordNotices(record: ProjectWorkRecord): string[] {
    const notices: string[] = [];
    if (record.attrs.completionMode === "closed_without_verification") {
        notices.push("WARNING: RunWield verification was skipped.");
    }
    if (record.attrs.completionMode === "user_verified") {
        notices.push("NOTICE: verification was attested by the user, not RunWield Workflow Validation.");
    }
    if (record.attrs.completionMode === "done_enough") {
        notices.push("NOTICE: PROJECT Epic was closed as done enough; deferred scope may remain.");
    }
    if (record.attrs.status !== "approved") notices.push(`WARNING: status is ${record.attrs.status}.`);
    if (record.attrs.archivedAt) notices.push(`WARNING: archived at ${record.attrs.archivedAt}.`);
    if (record.attrs.status === "superseded" || record.attrs.supersededBy) {
        notices.push(`WARNING: superseded${record.attrs.supersededBy ? ` by ${record.attrs.supersededBy}` : ""}.`);
    }
    if (record.attrs.supersessionProposal?.candidates.length) {
        notices.push(
            `NOTICE: supersession proposal pending for ${record.attrs.supersessionProposal.candidates
                .map((candidate) => candidate.recordId)
                .join(", ")}.`,
        );
    }
    return notices;
}

function formatHydratedWorkRecord(
    record: ProjectWorkRecord,
    displayPath = record.relativePath,
): WorkRecordHydratedResult {
    return {
        recordId: record.attrs.recordId,
        title: record.title,
        summary: record.summary,
        status: record.attrs.status,
        scope: record.attrs.scope,
        workKind: record.attrs.workKind,
        origin: record.attrs.origin,
        completionMode: record.attrs.completionMode,
        sourcePlans: record.attrs.provenance?.sourcePlans || [],
        tickets: record.attrs.tickets || [],
        path: displayPath,
        notices: workRecordNotices(record),
    };
}

/** Canonical fields and visibility shared by Work Record surfaces. */
export const workRecordViews = {
    /** A current record is approved and neither archived nor superseded. */
    isCurrent: isCurrentWorkRecord,
    /** Describe verification, archive, and supersession state from the document. */
    notices: workRecordNotices,
    /** Project canonical fields into a public result without body Markdown. */
    hydrate: formatHydratedWorkRecord,
} as const;

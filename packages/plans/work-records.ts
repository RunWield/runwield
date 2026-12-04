import type { ValidationCheckpoint } from "./controller-state.ts";
import type { PlanDeviation, PlanFrontMatter, TicketReference } from "./format.ts";
import type {
    WorkRecordCompletionMode,
    WorkRecordFrontMatter,
    WorkRecordResource,
    WorkRecordScope,
} from "./work-records/documents.ts";

import type { PackagePublicationReference } from "./publication-copies.ts";
import type { RecordingPreparation } from "./work-records/retained-files.ts";
import { documents } from "./work-records/documents.ts";
import { workRecordViews } from "./work-records/views.ts";

export { approveWorkRecord, supersedeWorkRecord } from "./work-records/lifecycle.ts";
export { normalizeRecorderOutput } from "./work-records/recorder-output.ts";
export {
    attachEpicChildren,
    buildActiveWorkRecordSource,
    isTerminalWorkRecordParent,
    recordingAttemptKey,
    recordingCheckpoint,
} from "./work-records/sources.ts";

export type {
    GeneratedWorkRecordSections,
    ProjectWorkRecord,
    WorkRecordCompletionMode,
    WorkRecordFrontMatter,
    WorkRecordResource,
    WorkRecordScope,
    WorkRecordSupersessionCandidate,
} from "./work-records/documents.ts";

/** Read and format Work Record documents without opening project storage. */
export const workRecords = { documents, views: workRecordViews } as const;

type GeneratedWorkRecordScope = Extract<WorkRecordScope, "planned_change" | "epic">;

export interface PlanRecordingContext {
    preparation?: PackagePublicationReference;
    autoGenerateRecords?: boolean;
    publishedReference?: PackagePublicationReference;
    preparedRecord?: RecordingPreparation;
}

export interface PublishedDeliverySources {
    delivered: WorkRecordSource;
    workRecordOwner?: WorkRecordSource;
}

export interface WorkRecordSource {
    recordingAttemptId?: string;
    /** A Record identity retained by the verified checkout delivery. */
    reservedRecordId?: string;
    preparation?: Pick<RecordingPreparation, "attemptId" | "recordId">;
    deliveryCheckpoint?: ValidationCheckpoint | null;
    /** Explicit artifact preparation, never ordinary backfill eligibility. */
    pendingPublication?: boolean;
    sourceKind: "active" | "archived";
    name: string;
    relativePath: string;
    path: string;
    planId: string;

    /** Expected local document revision when recording a published source. */
    documentRevision?: string;
    attrs: PlanFrontMatter;
    planDeviations?: PlanDeviation[];
    body: string;
    markdown: string;
    scope?: GeneratedWorkRecordScope;
    completionMode?: WorkRecordCompletionMode;
    closureReason?: string;
    executionReport?: string;
    children?: WorkRecordSource[];
    skipReason?: string;
    existingRecord?: WorkRecordResource;
}

/** Current results require approval and exclude archived and superseded records. */
export type WorkRecordAccessMode = "current" | "all";

/** Visibility and result count requested by the caller. */
export interface WorkRecordQueryOptions {
    accessMode?: WorkRecordAccessMode;
    includeAll?: boolean;
    limit?: number;
}

/** Public metadata and summary hydrated from the owner’s current Markdown. */
export interface WorkRecordHydratedResult {
    recordId: string;
    title: string;
    summary: string;
    status: WorkRecordFrontMatter["status"];
    scope: WorkRecordFrontMatter["scope"];
    workKind?: WorkRecordFrontMatter["workKind"];
    origin: WorkRecordFrontMatter["origin"];
    completionMode: WorkRecordFrontMatter["completionMode"];
    sourcePlans: string[];
    tickets: TicketReference[];
    path: string;
    notices: string[];
}

/** A canonical Work Record read with the full evidence. */
export interface WorkRecordReadResult extends WorkRecordHydratedResult {
    accessMode: WorkRecordAccessMode;
    body: string;
    markdown: string;
}

/** Ranked canonical results and any derived index recovery evidence. */
export interface WorkRecordSearchResult {
    query: string;
    accessMode: WorkRecordAccessMode;
    records: WorkRecordHydratedResult[];
    staleRecordIds: string[];
    bootstrapped: boolean;
    rebuild: WorkRecordIndexRebuildResult | null;
}

/** A canonical record whose derived index entry could not be written. */
export interface WorkRecordIndexFailure {
    recordId: string;
    path: string;
    error: string;
}

/** Counts and failures from rebuilding one derived collection. */
export interface WorkRecordIndexRebuildResult {
    collection: string;
    total: number;
    added: number;
    failed: number;
    failures: WorkRecordIndexFailure[];
}

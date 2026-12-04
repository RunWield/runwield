import type { ValidationCheckpoint } from "./controller-state.ts";
import type { PlanDeviation, PlanFrontMatter, TicketReference } from "./format.ts";
import type { WorkRecordCompletionMode, WorkRecordResource, WorkRecordScope } from "./work-records/documents.ts";

import type { PackagePublicationReference } from "./publication-copies.ts";
import type { RecordingPreparation } from "./work-records/retained-files.ts";
import { documents } from "./work-records/documents.ts";

export { attachEpicChildren, buildActiveWorkRecordSource, isTerminalWorkRecordParent } from "./work-records/sources.ts";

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
export const workRecords = { documents } as const;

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

export type WorkRecordAccessMode = "current" | "all";

export interface WorkRecordQueryOptions {
    accessMode?: WorkRecordAccessMode;
    includeAll?: boolean;
    limit?: number;
}

export interface WorkRecordHydratedResult {
    recordId: string;
    title: string;
    summary: string;
    status: string;
    scope: string;
    workKind?: string;
    origin: string;
    completionMode: string;
    sourcePlans: string[];
    tickets: TicketReference[];
    path: string;
    notices: string[];
}

export interface WorkRecordSearchResult {
    query: string;
    accessMode: WorkRecordAccessMode;
    records: WorkRecordHydratedResult[];
    staleRecordIds: string[];
    bootstrapped: boolean;
    rebuild: WorkRecordIndexRebuildResult | null;
}

export interface WorkRecordIndexFailure {
    recordId: string;
    path: string;
    error: string;
}

export interface WorkRecordIndexRebuildResult {
    collection: string;
    total: number;
    added: number;
    failed: number;
    failures: WorkRecordIndexFailure[];
}

import { createHash } from "node:crypto";
import { canonicalJson } from "@runwield/resources/canonical-json";
import type { PlanState } from "@runwield/plan-lifecycle";

export type DocumentKind = "plan" | "work-record";
export type PlanType = "change" | "epic" | "sequence";

export interface Entry {
    id: string;
    name: string;
    kind: DocumentKind;
    parentId?: string;
    archived: boolean;
}

export interface PlanTicket {
    url: string;
}

export type PlanSettings = Record<string, string | number | boolean | string[] | PlanTicket[]> & {
    affectedPaths?: string | string[];
    tickets?: string | PlanTicket[];
};

export interface ReviewIssueCounts {
    newIssues: number;
    stillFailing: number;
    reopened: number;
    findings: number;
    recurring: number;
}

export interface ReviewRoundCounts extends ReviewIssueCounts {
    id: string;
    round: number;
    scope: "full" | "repair";
}

export interface ValidationCounts extends ReviewIssueCounts {
    ciRuns: number;
    ciRepairs: number;
    fullReviews: number;
    shortReviews: number;
    aiRepairs: number;
    reviewRounds: ReviewRoundCounts[];
}

export type ValidationMeasurement = "ciRuns" | "ciRepairs" | "aiRepairs" | ReviewRoundCounts;

export function addValidationMeasurements(
    previous: ValidationCounts | undefined,
    measurements: readonly ValidationMeasurement[],
): ValidationCounts {
    const counts = previous
        ? { ...previous, reviewRounds: [...previous.reviewRounds] }
        : {
              ciRuns: 0,
              ciRepairs: 0,
              fullReviews: 0,
              shortReviews: 0,
              aiRepairs: 0,
              newIssues: 0,
              stillFailing: 0,
              reopened: 0,
              findings: 0,
              recurring: 0,
              reviewRounds: [],
          };
    for (const measurement of measurements) {
        if (typeof measurement === "string") {
            counts[measurement]++;
        } else {
            counts[measurement.scope === "full" ? "fullReviews" : "shortReviews"]++;
            counts.reviewRounds.push(measurement);
            for (const key of ["newIssues", "stillFailing", "reopened", "findings", "recurring"] as const)
                counts[key] += measurement[key];
        }
    }
    return counts;
}

export interface Plan extends Entry {
    kind: "plan";
    body: string;
    type: PlanType;
    dependencies: string[];
    settings: PlanSettings;
    state: PlanState;
    validationCheckpoint?: string;
    validationCounts?: ValidationCounts;
    manualQaAttachment?: string;
    deliveryReportAttachment?: string;
    archivedAt?: string;
    sourceKey?: string;
}

export interface PlanSummary extends Entry {
    kind: "plan";
    title: string;
    /** Unreadable Plans retain their names and IDs for lookup and disambiguation. */
    type: PlanType | null;
    status: PlanState["status"] | null;
    order?: number;
}

export function planTitle(body: string, name: string) {
    let title = "";
    Bun.markdown.render(body, {
        heading(text, { level }) {
            if (level === 1 && !title) title = text.replace(/\s+/g, " ").trim();
            return "";
        },
    });
    return title || name;
}

export function planSummary(entry: Entry, metadata: Omit<Plan, "body">, title: string): PlanSummary {
    const order = metadata.settings?.order;
    return {
        ...entry,
        kind: "plan",
        title,
        type: metadata.type,
        status: metadata.state.status,
        ...(typeof order === "number" && { order }),
    };
}

export function planBodyHash(body: string): string {
    return createHash("sha256").update(body).digest("hex");
}

export function planRevision({ settings, ...plan }: Plan): string {
    // Preserve the revision recorded by existing reviews and execution handoffs.
    return planBodyHash(canonicalJson(JSON.stringify({ ...plan, initialSettings: settings })));
}

export interface WorkRecordProposal {
    recordId: string;
    reason: string;
    decision?: "confirm" | "reject";
}
export interface WorkRecord extends Entry {
    createdAt: string;
    archivedAt?: string;
    completionMode?: "verified" | "user_verified";
    proposals?: WorkRecordProposal[];
    supersededBy?: string;
    sourceKey?: string;
    kind: "work-record";
    body: string;
    planIds: string[];
}

export type StoredDocument = Plan | WorkRecord;

export interface PlanWriter {
    id: string;
    token: string;
    owner: string;
}

/** One adapter instance serves a single Project. Write operations inside runExclusive must be short. */
export interface StorageAdapter {
    list(kind: DocumentKind, archived: boolean): Promise<Entry[]>;
    listPlanSummaries(archived: boolean): Promise<PlanSummary[]>;
    read(entry: Entry, refreshTitle?: boolean): Promise<StoredDocument>;
    save(document: StoredDocument, previous?: Entry): Promise<void>;
    remove(entry: Entry): Promise<void>;
    putAttachment(entry: Entry, digest: string, bytes: Uint8Array): Promise<void>;
    readAttachment(entry: Entry, digest: string): Promise<Uint8Array>;
    previousBody(id: string): Promise<string | undefined>;
    setPreviousBody(id: string, body?: string): Promise<void>;
    writer(id: string): Promise<PlanWriter | undefined>;
    setWriter(id: string, writer?: PlanWriter): Promise<void>;
    runExclusive<T>(key: string, operation: () => Promise<T>): Promise<T>;
}

export function withPlanLocks<T>(storage: StorageAdapter, ids: string[], operation: () => Promise<T>) {
    const keys = [...new Set(ids)].sort();
    function next(index: number): Promise<T> {
        if (index === keys.length) return operation();
        return storage.runExclusive(keys[index], () => next(index + 1));
    }
    return next(0);
}

export function availableName(name: string | undefined, siblings: Entry[]) {
    const base = name?.trim();
    if (
        !base ||
        base === "." ||
        base === ".." ||
        /[\/\\]/.test(base) ||
        Array.from(base).some((char) => char.charCodeAt(0) < 32)
    ) {
        throw new Error("A document needs a valid name.");
    }
    const taken = new Set(siblings.map((e) => e.name.toLowerCase()));
    let candidate = base;
    for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${base}-${n}`;
    return candidate;
}

export function resolve(entries: Entry[], ref: string, exact = false) {
    const byId = entries.find((e) => e.id === ref);
    if (byId) return byId;
    const matches = exact ? [] : entries.filter((e) => e.name === ref);
    if (matches.length > 1) throw new Error(`Ambiguous name "${ref}". Use the ID.`);
    if (!matches.length) throw new Error(`Document not found: ${ref}`);
    return matches[0];
}

export function checkBody(input: { expectedBody?: string }, body?: string) {
    if (input.expectedBody !== undefined && input.expectedBody !== body) {
        throw new Error("This document changed since you opened it. Reload before saving.");
    }
}

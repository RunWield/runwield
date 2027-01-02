import { createHash } from "node:crypto";
import { canonicalJson } from "@runwield/resources/canonical-json";
import type { PlanProductHistory, PlanState, ProductPlanningPhase } from "@runwield/plan-lifecycle";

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

export interface PrototypeScreen {
    id: string;
    label: string;
}

export interface PrototypeState {
    id: string;
    label: string;
}

export interface PrototypeRevisionRef {
    planId: string;
    prototypeId: string;
    revisionId: string;
}

export type PrototypeScope = "product" | "technical";

export interface PrototypeRevision {
    revisionId: string;
    title: string;
    screens: PrototypeScreen[];
    states: PrototypeState[];
    initHook?: string;
    digest: string;
    submittedAt: string;
}

export interface PrototypeEntry {
    prototypeId: string;
    title: string;
    scope?: PrototypeScope;
    retiredAt?: string;
    revisions: PrototypeRevision[];
}

export interface PlanPrototypesMetadata {
    version: 1;
    items: PrototypeEntry[];
}

export interface SubmitPrototypeInput {
    prototypeId: string;
    title: string;
    html: string;
    scope?: PrototypeScope;
    screens?: PrototypeScreen[];
    states?: PrototypeState[];
    initHook?: string;
}

export interface SubmitPrototypeResult {
    ref: PrototypeRevisionRef;
    revision: PrototypeRevision;
    deduplicated: boolean;
}

export interface PrototypeListItem {
    prototypeId: string;
    title: string;
    scope?: PrototypeScope;
    retiredAt?: string;
    latestRevision: PrototypeRevision;
    revisions: PrototypeRevision[];
}

export interface ReadPrototypeResult {
    ref: PrototypeRevisionRef;
    title: string;
    scope?: PrototypeScope;
    revision: PrototypeRevision;
    html: string;
    retiredAt?: string;
}

export interface Plan extends Entry {
    kind: "plan";
    body: string;
    type: PlanType;
    dependencies: string[];
    settings: PlanSettings;
    state: PlanState;
    epicReplacementLocations?: { bodyHash: string; offsets: Record<number, number> };
    validationCheckpoint?: string;
    validationCounts?: ValidationCounts;
    manualQaAttachment?: string;
    deliveryReportAttachment?: string;
    prototypes?: PlanPrototypesMetadata;
    productOrigin?: true;
    product?: PlanProductHistory;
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
    productOrigin?: true;
    productPhase?: ProductPlanningPhase;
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
    const productOrigin = metadata.productOrigin || metadata.product?.origin === "product" ? true : undefined;
    const productPhase =
        metadata.product &&
        (metadata.product.phase === "product" ||
            metadata.product.phase === "technical" ||
            metadata.product.phase === "submitted")
            ? metadata.product.phase
            : undefined;
    return {
        ...entry,
        kind: "plan",
        title,
        type: metadata.type,
        status: metadata.state.status,
        ...(typeof order === "number" && { order }),
        ...(productOrigin && { productOrigin }),
        ...(productPhase && { productPhase }),
    };
}

export function activePrototypeRefs(plan: Pick<Plan, "id" | "prototypes">): PrototypeRevisionRef[] {
    const meta = plan.prototypes;
    if (!meta?.items?.length) return [];
    const refs: PrototypeRevisionRef[] = [];
    for (const item of meta.items) {
        if (item.retiredAt || item.scope === "technical") continue;
        const latest = item.revisions[item.revisions.length - 1];
        if (!latest) continue;
        refs.push({ planId: plan.id, prototypeId: item.prototypeId, revisionId: latest.revisionId });
    }
    return refs.sort(
        (a, b) =>
            a.planId.localeCompare(b.planId) ||
            a.prototypeId.localeCompare(b.prototypeId) ||
            a.revisionId.localeCompare(b.revisionId),
    );
}

export function planBodyHash(body: string): string {
    return createHash("sha256").update(body).digest("hex");
}

export function planRevision({ settings, state: { findingDecisions, ...state }, ...plan }: Plan): string {
    // Preserve the revision recorded by existing reviews and execution handoffs.
    return planBodyHash(
        canonicalJson(
            JSON.stringify({
                ...plan,
                state: findingDecisions?.length ? { ...state, findingDecisions } : state,
                initialSettings: settings,
            }),
        ),
    );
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
    putPrototype(entry: Entry, prototypeId: string, revisionId: string, html: string): Promise<void>;
    readPrototype(entry: Entry, prototypeId: string, revisionId: string): Promise<string>;
    previousBody(id: string): Promise<string | undefined>;
    setPreviousBody(id: string, body?: string): Promise<void>;
    writer(id: string): Promise<PlanWriter | undefined>;
    setWriter(id: string, writer?: PlanWriter): Promise<void>;
    runExclusive<T>(key: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T>;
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

export function reservedDeviceName(name: string): boolean {
    return /^(con|nul|prn|aux|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);
}

export function validDocumentId(id: string): boolean {
    return /^[a-z\d][a-z\d_-]{0,127}$/i.test(id) && !reservedDeviceName(id);
}

function isNonEmptyString(value: string | undefined): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function isValidScreenOrStateList(list: PrototypeScreen[] | undefined, label: string): list is PrototypeScreen[] {
    if (!Array.isArray(list)) throw new Error(`Malformed prototypes metadata: ${label} must be an array.`);
    const seen = new Set<string>();
    for (const item of list) {
        if (!item || !validDocumentId(item.id) || !isNonEmptyString(item.label)) {
            throw new Error(`Malformed prototypes metadata: invalid ${label} entry.`);
        }
        if (seen.has(item.id)) {
            throw new Error(`Malformed prototypes metadata: duplicate ${label} ID "${item.id}".`);
        }
        seen.add(item.id);
    }
    return true;
}

export function validatePrototypesMetadata(
    prototypes: PlanPrototypesMetadata | undefined,
): PlanPrototypesMetadata | undefined {
    if (prototypes === undefined) return undefined;
    if (typeof prototypes !== "object" || prototypes === null || Array.isArray(prototypes)) {
        throw new Error("Malformed prototypes metadata.");
    }
    if (prototypes.version !== 1) {
        throw new Error(`Unsupported prototypes metadata version: ${String(prototypes.version)}`);
    }
    if (!Array.isArray(prototypes.items)) {
        throw new Error("Malformed prototypes metadata: items must be an array.");
    }
    const seenProtoIds = new Set<string>();
    for (const entry of prototypes.items) {
        if (!entry || !validDocumentId(entry.prototypeId) || !isNonEmptyString(entry.title)) {
            throw new Error("Malformed prototypes metadata: invalid prototype entry.");
        }
        if (seenProtoIds.has(entry.prototypeId)) {
            throw new Error(`Malformed prototypes metadata: duplicate prototypeId "${entry.prototypeId}".`);
        }
        seenProtoIds.add(entry.prototypeId);
        if (entry.scope !== undefined && entry.scope !== "product" && entry.scope !== "technical") {
            throw new Error(`Malformed prototypes metadata: invalid scope "${String(entry.scope)}".`);
        }
        if (entry.retiredAt !== undefined && !isNonEmptyString(entry.retiredAt)) {
            throw new Error("Malformed prototypes metadata: invalid retiredAt.");
        }
        if (!Array.isArray(entry.revisions) || entry.revisions.length === 0) {
            throw new Error(`Malformed prototypes metadata: prototype "${entry.prototypeId}" must have revisions.`);
        }
        const seenRevIds = new Set<string>();
        for (const rev of entry.revisions) {
            if (
                !rev ||
                !validDocumentId(rev.revisionId) ||
                !isNonEmptyString(rev.title) ||
                !/^[a-f0-9]{64}$/.test(rev.digest) ||
                !isNonEmptyString(rev.submittedAt)
            ) {
                throw new Error(`Malformed prototypes metadata: invalid revision in "${entry.prototypeId}".`);
            }
            if (seenRevIds.has(rev.revisionId)) {
                throw new Error(
                    `Malformed prototypes metadata: duplicate revisionId "${rev.revisionId}" in "${entry.prototypeId}".`,
                );
            }
            seenRevIds.add(rev.revisionId);
            isValidScreenOrStateList(rev.screens, "screens");
            isValidScreenOrStateList(rev.states, "states");
            if (rev.initHook !== undefined && !isNonEmptyString(rev.initHook)) {
                throw new Error(`Malformed prototypes metadata: invalid initHook in "${entry.prototypeId}".`);
            }
        }
    }
    return prototypes;
}

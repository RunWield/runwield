/**
 * @module session-runtime/plan-association
 * Durable Plan association evidence recorded in Session transcripts.
 */

import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@runwield/parsing/jsonc";

interface PersistedPlanAssociation {
    planId?: JsonValue;
    planName?: JsonValue;
    purpose?: JsonValue;
    segmentId?: JsonValue;
    segmentKind?: JsonValue;
    recordedAt?: JsonValue;
    reviewOperationId?: JsonValue;
    reviewAttemptId?: JsonValue;
    committedGeneration?: JsonValue;
}

type PlanAssociationData = PersistedPlanAssociation | JsonValue | undefined;

interface PlanAssociationTranscriptEntry {
    type?: string;
    customType?: JsonValue;
    data?: PlanAssociationData;
}

type PlanAssociationTranscriptRecord = SessionEntry | SessionHeader | PlanAssociationTranscriptEntry | JsonValue;

export const PLAN_ASSOCIATION_CUSTOM_TYPE = "runwield.plan_association";

export type AssociationPurpose = "planning" | "review" | "execution" | "recovery";

export interface PlanAssociation {
    planId: string;
    planName: string;
    purpose: AssociationPurpose;
    segmentId: string;
    segmentKind: string;
    recordedAt: string;
    reviewOperationId?: string;
    reviewAttemptId?: string;
}

/** Keep committed associations while overlaying live evidence, without growing on every update. */
export function mergePlanAssociations(
    committed: PlanAssociation[] = [],
    live: PlanAssociation[] = [],
): PlanAssociation[] {
    return [...new Map([...committed, ...live].map((entry) => [JSON.stringify(entry), entry])).values()];
}

export interface ManifestPlanAssociation extends PlanAssociation {
    committedGeneration: number | null;
}

const PURPOSES = new Set<AssociationPurpose>(["planning", "review", "execution", "recovery"]);

function normalizeString(value: JsonValue | undefined): string {
    return typeof value === "string" ? value.trim() : "";
}

function normalizePurpose(value: JsonValue | undefined): AssociationPurpose | null {
    const purpose = normalizeString(value);
    return PURPOSES.has(purpose as AssociationPurpose) ? (purpose as AssociationPurpose) : null;
}

function normalizeSegmentKind(value: JsonValue | undefined): string {
    const kind = normalizeString(value);
    if (kind === "planning" || kind === "execution" || kind === "semantic_repair") return kind;
    return "session";
}

export function normalizePlanAssociation(value: PlanAssociationData): PlanAssociation | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const data = value;
    const planId = normalizeString(data.planId);
    const planName = normalizeString(data.planName);
    const purpose = normalizePurpose(data.purpose);
    const segmentId = normalizeString(data.segmentId);
    const recordedAt = normalizeString(data.recordedAt);
    const reviewOperationId = normalizeString(data.reviewOperationId);
    const reviewAttemptId = normalizeString(data.reviewAttemptId);
    if (!planId || !purpose || !segmentId) return null;
    return {
        planId,
        planName,
        purpose,
        segmentId,
        segmentKind: normalizeSegmentKind(data.segmentKind),
        recordedAt: recordedAt || new Date(0).toISOString(),
        ...(purpose === "execution" &&
            /^[a-f0-9-]{36}$/.test(reviewOperationId) && {
                reviewOperationId,
                ...(reviewAttemptId && { reviewAttemptId }),
            }),
    };
}

export function readPlanAssociations(entries: readonly PlanAssociationTranscriptRecord[]): PlanAssociation[] {
    const associations: PlanAssociation[] = [];
    for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as PlanAssociationTranscriptEntry;
        if (record.type !== "custom" || record.customType !== PLAN_ASSOCIATION_CUSTOM_TYPE) continue;
        const association = normalizePlanAssociation(record.data);
        if (association) associations.push(association);
    }
    return associations;
}

interface PlanAssociationMarker {
    type: string;
    customType?: string;
    data?: { planId?: string; purpose?: string };
}

/** Locate the last matching execution marker, including older markers without segment evidence. */
export function findExecutionPlanAssociationIndex(
    entries: readonly Pick<PlanAssociationMarker, "type">[],
    planId: string,
): number {
    return entries.findLastIndex((entry) => {
        const marker = entry as PlanAssociationMarker;
        return (
            marker.type === "custom" &&
            marker.customType === PLAN_ASSOCIATION_CUSTOM_TYPE &&
            marker.data?.planId === planId &&
            marker.data.purpose === "execution"
        );
    });
}

interface AssociationSegment {
    segmentId: string;
    sealedAt: string | null;
}

export interface AssociationTimeScope {
    segmentId: string;
    ts: string;
    planName?: string;
}

/** An association lasts until the next association in its segment, or segment seal.
 * Unassigned discussion never inherits every Plan previously touched by a Session.
 */
export function planAssociationAtTime(
    associations: ManifestPlanAssociation[],
    segments: AssociationSegment[],
    scope: AssociationTimeScope,
): ManifestPlanAssociation | undefined {
    if (!scope.planName) return undefined;
    const time = Date.parse(scope.ts);
    const segment = segments.find((item) => item.segmentId === scope.segmentId);
    if (!segment || !Number.isFinite(time)) return undefined;
    if (segment.sealedAt && time >= Date.parse(segment.sealedAt)) return undefined;
    const eligible = associations
        .filter(
            (item) =>
                item.committedGeneration !== null &&
                item.segmentId === scope.segmentId &&
                Date.parse(item.recordedAt) <= time,
        )
        .sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt));
    const latest = eligible[0];
    // Simultaneous ambiguous associations do not authorize spreading one observation.
    if (!latest || latest.planName !== scope.planName) return undefined;
    if (eligible.some((item) => item.recordedAt === latest.recordedAt && item.planId !== latest.planId)) {
        return undefined;
    }
    return latest;
}

export function normalizeManifestPlanAssociation(value: PlanAssociationData): ManifestPlanAssociation | null {
    const association = normalizePlanAssociation(value);
    if (!association || !value || typeof value !== "object" || Array.isArray(value)) return null;
    const committedGeneration = value.committedGeneration;
    return {
        ...association,
        committedGeneration:
            typeof committedGeneration === "number" && Number.isInteger(committedGeneration)
                ? committedGeneration
                : null,
    };
}

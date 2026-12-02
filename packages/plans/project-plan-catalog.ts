import type { PendingControllerRepair } from "./checkout-controller.ts";
import type { PlanFrontMatter } from "./document.ts";
import type { PlanTextLoaded as ParsedPlanText } from "./format.ts";
import type { ProjectPlanReadAvailability } from "./store.ts";

/** Checkout catalog entries carry absolute document paths for local commands and host adapters. */
export interface PlanListEntry {
    /** Canonical plan name relative to docs/plans/ without .md. */
    name: string;
    /** Absolute markdown path. */
    path: string;
    attrs: PlanFrontMatter;
    readAvailability?: ProjectPlanReadAvailability;
}

export interface ArchivedPlanEntry {
    name: string;
    planName: string;
    relativePath: string;
    path: string;
    attrs: PlanFrontMatter;
    status: string;
    summary: string;
    planId?: string;
    readAvailability?: ProjectPlanReadAvailability;
}

export interface ArchivedPlanDocument {
    name: string;
    path: string;
    markdown: string;
    attrs: PlanFrontMatter;
    body: string;
    revision: string;
    readAvailability?: ProjectPlanReadAvailability;
}

export interface PlanDocumentDiagnostic {
    name: string;
    path: string;
    kind: "malformed" | "not_file" | "unreadable";
    message: string;
    /** Trusted registry identity only. */
    planId?: string;
}

export type PlanResource = {
    planName: string;
    name: string;
    relativePath: string;
    path: string;
    planId: string;
    attrs: PlanFrontMatter;
    body: string;
    markdown: string;
    revision: string;
    readAvailability?: ProjectPlanReadAvailability;
};

export interface PlanTextLoaded extends ParsedPlanText {
    readAvailability?: ProjectPlanReadAvailability;
    pendingControllerRepairs?: PendingControllerRepair[];
}

export type LoadedPlan = Omit<
    PlanTextLoaded,
    "kind" | "pendingControllerRepairs" | "frontMatterRevision" | "hasFrontMatter"
> &
    Partial<Pick<PlanTextLoaded, "frontMatterRevision" | "hasFrontMatter">>;

export type ReadPlanResourceCatalogResult = { resources: PlanResource[]; diagnostics: PlanDocumentDiagnostic[] };

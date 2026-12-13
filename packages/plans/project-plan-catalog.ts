import { readFile as fsReadFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { ProjectRuntimeEntryRefusedError, ProjectRuntimeReadPendingError } from "@runwield/project-runtime/layout";
import {
    collectPlans,
    getPlanDocumentRoot,
    withControllerMetadata,
    type PlanParseIssue,
} from "./checkout-plan-read.ts";
import {
    canonicalizeStoredPlanName,
    getPlanRevisionForText,
    normalizePlanId,
    parsePlanFrontMatter,
    planArtifactReference,
    PLANS_DIR_NAME,
    type PlanId,
    type PlanTextLoaded as ParsedPlanText,
} from "./format.ts";
import { readLocalHomeStore } from "./local-plan-owner.ts";
import { projectPlanDocumentFields, projectPlanFiles } from "./project-plan-files.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";
import { PlanNotFoundError } from "./store-errors.ts";
import {
    assertControllerDocumentAvailable,
    listControllerDocumentWorktrees,
    type ControllerDocumentWorktree,
} from "./workflow-controller.ts";

import type { PendingControllerRepair } from "./checkout-controller.ts";
import type { PlanFrontMatter } from "./document.ts";
import type { ProjectPlanDocument, ProjectPlanReadAvailability } from "./store.ts";

/** Checkout catalog entries carry absolute document paths for local commands and host adapters. */
export interface PlanListEntry {
    /** Canonical plan name relative to docs/plans/ without .md. */
    name: string;
    /** Absolute markdown path. */
    path: string;
    /** Active checkout name when a verified Epic branch has published a rename. */
    documentName?: string;
    /** Distinct publication commits named in the selected retained Epic child's document and controller. */
    publicationCommits?: string[];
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
    controllerRevision?: number;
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

export const ARCHIVED_DIR_NAME = "archived";

/**
 * @param {string} cwd
 * @returns {string}
 */
export function getArchivedPlansDir(cwd: string): string {
    return join(cwd, PLANS_DIR_NAME, ARCHIVED_DIR_NAME);
}

/**
 * @param {string} cwd
 * @param {string} absolutePath
 * @returns {string}
 */
export function projectRelativePath(cwd: string, absolutePath: string): string {
    return relative(cwd, absolutePath).replaceAll("\\", "/");
}

/**
 * @param {string} cwd
 * @param {string} planName
 * @returns {{ name: string, segments: string[], filePath: string }}
 */
export function getArchivedPlanLocation(cwd: string, planName: string) {
    const { segments } = canonicalizeStoredPlanName(planName);
    const archiveSegments = segments[0] === ARCHIVED_DIR_NAME ? segments.slice(1) : segments;
    if (archiveSegments.length === 0) throw new Error("Archived plan name cannot be empty");
    return {
        name: archiveSegments.join("/"),
        segments: archiveSegments,
        filePath: join(getArchivedPlansDir(cwd), ...archiveSegments) + ".md",
    };
}

/** List canonical archives or the explicit retained checkout's archived Plans. An empty Project returns no entries. */
export async function listLocalArchivedPlans(cwd: string): Promise<ArchivedPlanEntry[]> {
    return await readLocalHomeStore(
        cwd,
        () => listArchivedPlansInProject(cwd),
        () => [],
    );
}

/** @param {string} cwd @returns {Promise<ArchivedPlanEntry[]>} */
async function listArchivedPlansInProject(cwd: string): Promise<ArchivedPlanEntry[]> {
    const owner = currentPackageProject();
    if (owner) {
        const plans = await projectPlanFiles.forOwner(owner).listArchived();
        return plans.map((plan) => ({ ...plan, relativePath: projectRelativePath(cwd, plan.path) }));
    }
    const dir = getArchivedPlansDir(cwd);
    const results: Array<PlanListEntry> = [];
    const parseIssues: PlanParseIssue[] = [];
    try {
        await collectPlans(dir, [], results, parseIssues);
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    let attempts: ControllerDocumentWorktree[];
    try {
        attempts = await listControllerDocumentWorktrees(cwd);
    } catch (error) {
        if (!(error instanceof ProjectRuntimeReadPendingError)) throw error;
        // Local documents already carry a pending notice; unknown workflow authority cannot replace them.
        attempts = [];
    }
    for (const attempt of attempts) {
        if (attempts.filter((entry) => entry.planName === attempt.planName).length !== 1) continue;
        if (attempt.documentUnavailable) {
            const index = results.findIndex((plan) => plan.name === attempt.planName);
            if (index >= 0) results.splice(index, 1);
            continue;
        }
        const archived = await loadArchivedPlanByName(attempt.path, attempt.planName);
        if (!archived || (attempt.planId && archived.attrs.planId !== attempt.planId)) continue;
        const index = results.findIndex((plan) => plan.name === attempt.planName);
        const item = {
            name: attempt.planName,
            path: archived.path,
            attrs: archived.attrs,
            readAvailability: archived.readAvailability,
        };
        if (index < 0) results.push(item);
        else results[index] = item;
    }
    for (const issue of parseIssues) {
        console.warn(`Skipping malformed archived Plan ${projectRelativePath(cwd, issue.path)}: ${issue.message}`);
    }
    return results
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((plan) => ({
            name: plan.name,
            planName: plan.name,
            relativePath: projectRelativePath(cwd, plan.path),
            path: plan.path,
            attrs: plan.attrs,
            readAvailability: plan.readAvailability,
            status: plan.attrs.status,
            summary: plan.attrs.summary || "",
            planId: plan.attrs.planId,
        }));
}

/**
 * @param {string} cwd
 * @param {string} archivedPlanName
 * @returns {Promise<ArchivedPlanDocument | null>}
 */
async function loadArchivedPlanByName(cwd: string, archivedPlanName: string): Promise<ArchivedPlanDocument | null> {
    const { name, filePath } = getArchivedPlanLocation(cwd, archivedPlanName);
    let markdown;
    try {
        markdown = await fsReadFile(filePath, "utf8");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }

    try {
        const { attrs, body } = parsePlanFrontMatter(markdown);
        const current = await withControllerMetadata(filePath, attrs);
        return {
            name,
            path: filePath,
            markdown,
            attrs: current.attrs,
            readAvailability: current.readAvailability,
            body,
            revision: await getPlanRevisionForText(markdown),
        };
    } catch (error) {
        if (error instanceof ProjectRuntimeEntryRefusedError) throw error;
        throw new Error(
            `Malformed archived Plan ${projectRelativePath(cwd, filePath)}: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

/**
 * Read an archive from the local owner or explicit retained checkout. An empty Project returns null.
 * With byId, match the exact durable Plan ID. Otherwise accept archive names and paths as well as IDs.
 */
export async function readLocalArchivedPlan(
    cwd: string,
    archivedPlanNameOrId: string,
    byId = false,
): Promise<ArchivedPlanDocument | null> {
    return await readLocalHomeStore(
        cwd,
        () => loadArchivedPlanInProject(cwd, archivedPlanNameOrId, byId),
        () => null,
    );
}

/** @param {string} cwd @param {string} archivedPlanNameOrId @returns {Promise<ArchivedPlanDocument | null>} */
async function loadArchivedPlanInProject(
    cwd: string,
    archivedPlanNameOrId: string,
    byId: boolean,
): Promise<ArchivedPlanDocument | null> {
    const owner = currentPackageProject();
    if (owner)
        return await projectPlanFiles
            .forOwner(owner)
            .readArchivedResource(byId ? { planId: archivedPlanNameOrId } : archivedPlanNameOrId);
    if (byId) {
        const matches = (await listLocalArchivedPlans(cwd)).filter((plan) => plan.planId === archivedPlanNameOrId);
        if (matches.length > 1) throw new Error(`Duplicate archived Plan ID: ${archivedPlanNameOrId}`);
        const result = matches[0]
            ? await loadArchivedPlanByName(getPlanDocumentRoot(matches[0].path), matches[0].name)
            : null;
        return result?.attrs.planId === archivedPlanNameOrId ? result : null;
    }
    const name = getArchivedPlanLocation(cwd, archivedPlanNameOrId).name;
    let attempts;
    try {
        attempts = (await listControllerDocumentWorktrees(cwd)).filter((entry) => entry.planName === name);
    } catch (error) {
        if (!(error instanceof ProjectRuntimeReadPendingError)) throw error;
        return await loadArchivedPlanByName(cwd, archivedPlanNameOrId);
    }
    if (attempts.length === 1) {
        assertControllerDocumentAvailable(attempts[0]);
        const archived = await loadArchivedPlanByName(attempts[0].path, name);
        if (archived && (!attempts[0].planId || archived.attrs.planId === attempts[0].planId)) return archived;
    }
    const byName = await loadArchivedPlanByName(cwd, archivedPlanNameOrId);
    if (byName) return byName;

    const planId = normalizePlanId(archivedPlanNameOrId);
    if (!planId) return null;

    const matches = (await listLocalArchivedPlans(cwd)).filter((plan) => plan.planId === planId);
    if (matches.length > 1) {
        throw new Error(`Duplicate archived planId values found for ${planId}; use an archived Plan name instead.`);
    }
    if (matches.length === 0) return null;
    return await loadArchivedPlanByName(getPlanDocumentRoot(matches[0].path), matches[0].name);
}

/** Read by durable identity from the bound Plan owner or its explicitly retained checkout. */
export async function readProjectArchivedPlan(cwd: string, planId: PlanId): Promise<ProjectPlanDocument> {
    const identity = currentPackageProject();
    if (identity) return await projectPlanFiles.forOwner(identity).readArchived(planId);
    const resource = await readLocalArchivedPlan(cwd, planId, true);
    if (!resource || resource.attrs.planId !== planId) throw new PlanNotFoundError(planId);
    return { ...projectPlanDocumentFields({ ...resource, relativePath: planArtifactReference(planId) }), planId };
}

export {
    assertNoDuplicatePlanIds,
    findPlanById,
    groupExistingPlanIds,
    listLocalPlanDocuments,
    listPlanResources,
    listPlans,
    listPlansWithTargetChildren,
    readActiveProjectPlan,
    readPlanResourceCatalog,
    readProjectPlanDisplayCatalog,
} from "./active-plan-catalog.ts";
export {
    findTargetBranchPlan,
    findTargetBranchPlansByParent,
    inspectTargetBranchPlansByParent,
    isPrimaryTargetCheckout,
    loadTargetPlan,
    readTargetBranchPlanCatalogByParent,
    readTargetBranchPlansByParent,
    readTargetPlanMarkdown,
    resolveExistingTargetSnapshot,
} from "./target-plan-read.ts";

import { readdir as fsReaddir, readFile as fsReadFile, realpath as fsRealpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { projects } from "@runwield/projects";
import { readCheckoutMarkdown, type CheckoutReadIssue } from "./checkout-markdown.ts";
import {
    ProjectRuntimeEntryRefusedError,
    ProjectRuntimeReadPendingError,
    WORKFLOW_DETAILS_PENDING,
} from "@runwield/project-runtime/layout";
import { effectivePlanLifecycleAttrs } from "./controller-state.ts";
import type { PendingControllerRepair } from "./checkout-controller.ts";
import type { PlanFrontMatter } from "./document.ts";
import {
    canonicalizeStoredPlanName,
    isEpicArtifactPlanName,
    isHiddenPlanName,
    parsePlanFrontMatter,
    PlanFrontMatterParseError,
    parsePlanTextStrict,
    PLANS_DIR_NAME,
    type PlanTextMalformed,
    splitPlanMarkdownBody,
} from "./format.ts";
import { isRetainedOriginalDocument } from "./retained-checkout.ts";
import type { ProjectPlanReadAvailability as PlanReadAvailability } from "./store.ts";
import { inspectControllerView } from "./workflow-controller.ts";
import type { LoadedPlan, PlanDocumentDiagnostic, PlanListEntry, PlanTextLoaded } from "./project-plan-catalog.ts";
import { loadPackageWorkflowPlan } from "./lifecycle-metadata.ts";
import { readLocalHomeStore } from "./local-plan-owner.ts";
import { listPlanPackages } from "./package-storage.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";

/** @param {string} filePath */
export function planControllerLocation(filePath: string) {
    const path = resolve(filePath).replaceAll("\\", "/");
    const marker = `/${PLANS_DIR_NAME}/`;
    const split = path.lastIndexOf(marker);
    if (split < 0) return null;
    return { cwd: path.slice(0, split), planName: path.slice(split + marker.length).replace(/\.md$/, "") };
}

/** @returns {PlanReadAvailability} */
function pendingPlanReadAvailability(): PlanReadAvailability {
    return { kind: "pending", message: WORKFLOW_DETAILS_PENDING };
}

/** @param {PlanFrontMatter} attrs @param {PendingControllerRepair[]} [pendingControllerRepairs] */
function pendingControllerMetadata(attrs: PlanFrontMatter, pendingControllerRepairs: PendingControllerRepair[] = []) {
    return {
        attrs: effectivePlanLifecycleAttrs(attrs, {}),
        controllerRevision: 0,
        readAvailability: pendingPlanReadAvailability(),
        pendingControllerRepairs,
    };
}

/** @param {string} filePath @param {PlanFrontMatter} attrs */
export async function withControllerMetadata(filePath: string, attrs: PlanFrontMatter) {
    const location = planControllerLocation(filePath);
    if (!location) return pendingControllerMetadata(attrs);
    try {
        const view = await inspectControllerView(
            location.cwd,
            { planId: attrs.planId, planName: location.planName },
            attrs,
        );
        const readAvailability: PlanReadAvailability =
            attrs.planId && !view.pendingRepairs.length ? { kind: "ready" } : pendingPlanReadAvailability();
        return {
            attrs: effectivePlanLifecycleAttrs(attrs, view.state, view.publicationConfirmed),
            controllerRevision: view.revision,
            readAvailability,
            pendingControllerRepairs: view.pendingRepairs,
        };
    } catch (error) {
        if (error instanceof ProjectRuntimeReadPendingError) return pendingControllerMetadata(attrs);
        throw error;
    }
}

/**
 * Join strict document bytes with checked local controller evidence, without writes.
 * @param {string} markdown
 * @param {string} filePath
 * @param {string} [controllerPath] - Local document location for a Git snapshot.
 * @returns {Promise<PlanTextLoaded | PlanTextMalformed>}
 */
export async function inspectPlanTextStrict(markdown: string, filePath: string, controllerPath: string = filePath) {
    const parsed = await parsePlanTextStrict(markdown, filePath);
    if (parsed.kind !== "loaded") return parsed;
    const body =
        parsed.hasFrontMatter && isRetainedOriginalDocument(filePath, parsed.attrs.planId)
            ? splitPlanMarkdownBody(markdown).body
            : parsed.body;
    return { ...parsed, body, ...(await withControllerMetadata(controllerPath, parsed.attrs)) };
}

export function storedCheckoutPlanLocation(cwd: string, reference: string) {
    const { name, segments } = canonicalizeStoredPlanName(reference);
    return { name, segments, path: join(cwd, PLANS_DIR_NAME, ...segments) + ".md" };
}

export function storedCheckoutPlanPath(cwd: string, planName: string): string {
    return storedCheckoutPlanLocation(cwd, planName).path;
}

export async function readCheckoutPlanFile(path: string) {
    const source = await readCheckoutMarkdown(path);
    return source.kind === "read" ? await inspectPlanTextStrict(source.markdown, path) : source;
}

export async function readCheckoutPlan(cwd: string, reference: string) {
    const { name, path } = storedCheckoutPlanLocation(cwd, reference);
    if (isEpicArtifactPlanName(name)) return { kind: "not_found" as const, path };
    return await readCheckoutPlanFile(path);
}

export interface PlanParseIssue {
    name: string;
    path: string;
    message: string;
    error?: Error;
}

export type PlanFileIssueKind = PlanDocumentDiagnostic["kind"] | "not_found";

export class PlanFileIssueError extends Error {
    declare path: string;
    declare kind: PlanFileIssueKind;

    constructor(path: string, kind: PlanFileIssueKind, message: string) {
        super(message);
        this.name = "PlanFileIssueError";
        this.path = path;
        this.kind = kind;
    }
}

/** Directory that owns the selected document and its lock. @param {string} filePath */
export function getPlanDocumentRoot(filePath: string) {
    const owner = currentPackageProject();
    if (owner) {
        const root = join(owner.executionAccountHome, ".wld", "projects", owner.projectId, "plans");
        const child = relative(root, resolve(filePath));
        if (child && !child.startsWith("../") && child !== ".." && !isAbsolute(child))
            return projects.home.storeLocation(owner);
    }
    if (/^[^:]+:docs\/plans\//.test(filePath)) {
        throw new Error(`Published Plan snapshot is not a writable document path: ${filePath}`);
    }
    const location = planControllerLocation(filePath);
    if (!location) throw new Error(`Not a stored Plan path: ${filePath}`);
    return location.cwd;
}

/**
 * @param {PlanParseIssue} issue
 * @returns {PlanDocumentDiagnostic}
 */
export function documentDiagnostic(issue: PlanParseIssue): PlanDocumentDiagnostic {
    return {
        name: issue.name,
        path: issue.path,
        kind:
            issue.error instanceof PlanFrontMatterParseError
                ? "malformed"
                : issue.error instanceof PlanFileIssueError && issue.error.kind === "not_file"
                  ? "not_file"
                  : "unreadable",
        message: issue.message,
    };
}

/**
 * @param {string} dir
 * @param {string[]} prefix
 * @param {Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>} results
 * @param {PlanParseIssue[]} [parseIssues]
 * @param {boolean} [documentOnly] Read file metadata without entering runtime storage.
 * @returns {Promise<void>}
 */
export async function collectPlans(
    dir: string,
    prefix: string[],
    results: Array<PlanListEntry>,
    parseIssues?: PlanParseIssue[],
    documentOnly: boolean = false,
): Promise<void> {
    await walkPlanDirectory(dir, prefix, results, parseIssues, documentOnly);
}

/** Record directories that cannot be searched when confirming an action's Plan ID. */
export async function collectPlansForAction(
    dir: string,
    prefix: string[],
    results: PlanListEntry[],
    parseIssues: PlanParseIssue[],
    unavailableDirectories: PlanFileIssueError[],
): Promise<void> {
    await walkPlanDirectory(dir, prefix, results, parseIssues, false, unavailableDirectories);
}

async function walkPlanDirectory(
    dir: string,
    prefix: string[],
    results: PlanListEntry[],
    parseIssues: PlanParseIssue[] | undefined,
    documentOnly: boolean,
    unavailableDirectories?: PlanFileIssueError[],
): Promise<void> {
    for await (const entry of await fsReaddir(dir, { withFileTypes: true })) {
        const entryPath = join(dir, entry.name);
        const name = [...prefix, entry.name.replace(/\.md$/, "")].join("/");
        if (entry.isDirectory()) {
            if (entry.name.endsWith(".md")) {
                parseIssues?.push({
                    name,
                    path: entryPath,
                    message: `Plan path is a directory, not a markdown file: ${entryPath}`,
                    error: new PlanFileIssueError(
                        entryPath,
                        "not_file",
                        `Plan path is a directory, not a markdown file: ${entryPath}`,
                    ),
                });
                continue;
            }
            if (prefix.length === 0 && isHiddenPlanName(entry.name)) continue;
            await walkPlanDirectory(
                entryPath,
                [...prefix, entry.name],
                results,
                parseIssues,
                documentOnly,
                unavailableDirectories,
            );
            continue;
        }
        if (!entry.name.endsWith(".md")) {
            if (entry.isSymbolicLink() && !isHiddenPlanName(name)) {
                unavailableDirectories?.push(
                    new PlanFileIssueError(entryPath, "unreadable", "A saved Plan directory uses a symbolic link."),
                );
            }
            continue;
        }
        if (isEpicArtifactPlanName(name)) continue;
        if (!entry.isFile()) {
            parseIssues?.push({
                name,
                path: entryPath,
                message: `Plan path is not a regular markdown file: ${entryPath}`,
                error: new PlanFileIssueError(
                    entryPath,
                    "not_file",
                    `Plan path is not a regular markdown file: ${entryPath}`,
                ),
            });
            continue;
        }
        try {
            const markdown = await fsReadFile(entryPath, "utf8");
            try {
                const { attrs } = parsePlanFrontMatter(markdown);
                const current = documentOnly ? { attrs } : await withControllerMetadata(entryPath, attrs);
                results.push({ name, path: entryPath, ...current });
            } catch (error) {
                if (error instanceof ProjectRuntimeEntryRefusedError) throw error;
                const wrapped = new PlanFrontMatterParseError(entryPath, { cause: error });
                parseIssues?.push({
                    name,
                    path: entryPath,
                    message: error instanceof Error ? error.message : String(error),
                    error: wrapped,
                });
            }
        } catch (error) {
            if (error instanceof ProjectRuntimeEntryRefusedError) throw error;
            parseIssues?.push({
                name,
                path: entryPath,
                message: error instanceof Error ? error.message : String(error),
                error: error instanceof Error ? error : undefined,
            });
        }
    }
}

export async function assertContainedProjectPath(root: string, path: string) {
    const canonicalRoot = await fsRealpath(root);
    const canonicalPath = await fsRealpath(path);
    const contained = relative(canonicalRoot, canonicalPath).replaceAll("\\", "/");
    if (isAbsolute(contained) || contained === ".." || contained.startsWith("../"))
        throw new Error("Artifact identity leaves the Project.");
    return canonicalPath;
}
type CheckoutPlanRead = PlanTextLoaded | PlanTextMalformed | CheckoutReadIssue;

/** Read a stored Plan without controller imports or writes. */
export async function loadPlanFileStrict(filePath: string, documentOnly = false): Promise<CheckoutPlanRead> {
    const owner = currentPackageProject();
    if (owner) {
        const catalog = await listPlanPackages(owner, true);
        const selected = catalog.packages.find((plan) => resolve(join(plan.path, "context.md")) === resolve(filePath));
        if (selected) return await loadPackageWorkflowPlan({ planId: selected.metadata.planId });
    }
    try {
        if (!documentOnly) return await readCheckoutPlanFile(filePath);
        const read = await readCheckoutMarkdown(filePath);
        return read.kind === "read" ? await parsePlanTextStrict(read.markdown, filePath) : read;
    } catch (error) {
        if (error instanceof ProjectRuntimeEntryRefusedError) throw error;
        return { kind: "unreadable", path: filePath, error: error instanceof Error ? error : new Error(String(error)) };
    }
}

/**
 * Load a plan with typed fail-closed outcomes.
 * @param {string} cwd
 * @param {string} planName
 * @returns {Promise<Awaited<ReturnType<typeof loadPlanFileStrict>>>}
 */
export async function loadPlanStrict(
    cwd: string,
    planName: string,
): Promise<Awaited<ReturnType<typeof loadPlanFileStrict>>> {
    return await readLocalHomeStore(
        cwd,
        () => loadPlanStrictInProject(cwd, planName),
        () => ({ kind: "not_found", path: storedCheckoutPlanPath(cwd, planName) }),
    );
}

/**
 * @param {string} cwd
 * @param {string} planName
 * @returns {ReturnType<typeof loadPlanStrict>}
 */
async function loadPlanStrictInProject(
    cwd: string,
    planName: string,
): Promise<Awaited<ReturnType<typeof loadPlanFileStrict>>> {
    const project = currentPackageProject();
    if (project) return await projectPlanFiles.forOwner(project).readActiveWorkflowByName(planName);
    const { name, path: filePath } = storedCheckoutPlanLocation(cwd, planName);
    if (isEpicArtifactPlanName(name)) return { kind: "not_found", path: filePath };
    return await loadPlanFileStrict(filePath);
}

/**
 * Load a plan by name from the plans directory.
 *
 * @param {string} cwd
 * @param {string} planName - Filename without .md
 * @returns {Promise<{ path: string, markdown: string, attrs: PlanFrontMatter, controllerRevision: number, readAvailability?: PlanReadAvailability, body: string, revision: string, frontMatterRevision?: string, hasFrontMatter?: boolean } | null>}
 */
export async function loadPlan(cwd: string, planName: string): Promise<LoadedPlan | null> {
    if (isEpicArtifactPlanName(planName)) return null;
    const result = await loadPlanStrict(cwd, planName);
    if (result.kind === "not_found") return null;
    if (result.kind === "loaded") {
        return {
            path: result.path,
            markdown: result.markdown,
            attrs: result.attrs,
            controllerRevision: result.controllerRevision,
            readAvailability: result.readAvailability,
            body: result.body,
            revision: result.revision,
            frontMatterRevision: result.frontMatterRevision,
            hasFrontMatter: result.hasFrontMatter,
        };
    }
    if (result.kind === "malformed") throw result.error;
    throw new PlanFileIssueError(
        result.path,
        result.kind,
        result.kind === "unreadable" ? result.error.message || result.path : result.message,
    );
}

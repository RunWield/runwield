import { readdir as fsReaddir, readFile as fsReadFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { projects } from "@runwield/projects";
import { readCheckoutMarkdown } from "./checkout-markdown.ts";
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
    splitPlanMarkdownBody,
} from "./format.ts";
import { isRetainedOriginalDocument } from "./retained-checkout.ts";
import type { ProjectPlanReadAvailability as PlanReadAvailability } from "./store.ts";
import { inspectControllerView } from "./workflow-controller.ts";
import type { PlanDocumentDiagnostic, PlanListEntry } from "./project-plan-catalog.ts";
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

export function storedCheckoutPlanPath(cwd: string, planName: string): string {
    return join(cwd, PLANS_DIR_NAME, ...canonicalizeStoredPlanName(planName).segments) + ".md";
}

export async function readCheckoutPlanFile(path: string) {
    const source = await readCheckoutMarkdown(path);
    return source.kind === "read" ? await inspectPlanTextStrict(source.markdown, path) : source;
}

export async function readCheckoutPlan(cwd: string, name: string) {
    const path = storedCheckoutPlanPath(cwd, name);
    if (isEpicArtifactPlanName(canonicalizeStoredPlanName(name).name)) return { kind: "not_found" as const, path };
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
            await collectPlans(entryPath, [...prefix, entry.name], results, parseIssues, documentOnly);
            continue;
        }
        if (!entry.name.endsWith(".md")) continue;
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

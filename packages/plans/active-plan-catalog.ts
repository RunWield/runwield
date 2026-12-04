import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { probeGitRepository } from "@runwield/project-runtime/git-probe";
import {
    inspectProjectRuntimeReadAccess,
    ProjectRuntimeEntryRefusedError,
    ProjectRuntimeReadPendingError,
    withProjectRuntimeReadScope,
    WORKFLOW_DETAILS_PENDING,
} from "@runwield/project-runtime/layout";
import { inspectCheckoutWorktreeRegistry } from "@runwield/project-runtime/retained-worktrees";
import { projects } from "@runwield/projects";
import {
    assertContainedProjectPath,
    collectPlans,
    collectPlansForAction,
    documentDiagnostic,
    loadPlan,
    loadPlanFileStrict,
    PlanFileIssueError,
    storedCheckoutPlanPath,
    withControllerMetadata,
    type PlanParseIssue,
} from "./checkout-plan-read.ts";
import {
    canonicalizeStoredPlanName,
    comparePlansForList,
    isProjectPlan,
    isSequencePlan,
    normalizePlanId,
    PlanFrontMatterParseError,
    PLANS_DIR_NAME,
    type PlanId,
} from "./format.ts";
import type { PlanFrontMatter } from "./document.ts";
import { readLegacyEpicBranch } from "./epic-branch.ts";
import { readLocalHomeStore } from "./local-plan-owner.ts";
import { readManagedResourceCatalog } from "./managed-plan-catalog.ts";
import { readManagedActivePlanDocument } from "./managed-plan-client.ts";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import type {
    PlanDocumentDiagnostic,
    PlanListEntry,
    PlanResource,
    ReadPlanResourceCatalogResult,
} from "./project-plan-catalog.ts";
import { listPlanPackageHeaders } from "./package-storage.ts";
import { projectPlanCatalogFields, projectPlanDocumentFields, projectPlanFiles } from "./project-plan-files.ts";
import { currentPackageProject, currentPackageSelection } from "./project-workflow-scope.ts";
import {
    PlanAccessMismatchError,
    PlanNotFoundError,
    RegisteredPlanDocumentUnavailableError,
    RetainedPlanSearchUnavailableError,
    TargetBranchSnapshotUnavailableError,
} from "./store-errors.ts";
import { stripSequencePrefix } from "./store-format.ts";
import type { ProjectPlanCatalog, ProjectPlanDocument } from "./store.ts";
import {
    findTargetBranchPlansByParent,
    findTargetBranchPlansForAction,
    readTargetBranchPlanCatalogByParent,
    loadTargetPlan,
} from "./target-plan-read.ts";
import { listControllerDocumentWorktrees, type ControllerDocumentWorktree } from "./workflow-controller.ts";

/** Browse the admitted source. A display result can include per-document diagnostics. */
export async function readProjectPlanDisplayCatalog(cwd: string): Promise<ProjectPlanCatalog> {
    const identity = currentPackageProject();
    if (identity && !managedPlanStoreActive()) return await projectPlanFiles.forOwner(identity).list();
    const catalog = managedPlanStoreActive()
        ? await readManagedResourceCatalog(cwd)
        : await readPlanResourceCatalog(cwd);
    return projectPlanCatalogFields(catalog, cwd);
}

/** Select an active Plan by its exact durable ID within the admitted source. */
export async function readActiveProjectPlan(cwd: string, planId: PlanId): Promise<ProjectPlanDocument> {
    if (managedPlanStoreActive()) return await readManagedActivePlanDocument(cwd, planId);
    const identity = currentPackageProject();
    if (identity) return await projectPlanFiles.forOwner(identity).read(planId);
    const resource = await findExactPlanResourceById(cwd, planId);
    return { ...projectPlanDocumentFields(resource), planId };
}

/**
 * List all saved plans in the project's plans directory in canonical UI order.
 *
 * @param {string} cwd
 * @returns {Promise<Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>>}
 */
export async function listPlans(cwd: string): Promise<Array<PlanListEntry>> {
    return await readLocalHomeStore(
        cwd,
        () => listPlansInProject(cwd),
        () => [],
    );
}

/**
 * @param {string} cwd
 * @returns {ReturnType<typeof listPlans>}
 */
async function listPlansInProject(cwd: string): Promise<Array<PlanListEntry>> {
    const owner = currentPackageProject();
    if (owner) return await projectPlanFiles.forOwner(owner).listWorkflowPlans(currentPackageSelection());
    return await listPlansWithTargetChildren(cwd, null);
}

/** List saved documents for selection without loading execution worktrees or target refs. */
export async function listLocalPlanDocuments(cwd: string): Promise<PlanListEntry[]> {
    return await readLocalHomeStore(
        cwd,
        () => listPlanDocumentsInProject(cwd),
        () => [],
    );
}

async function listPlanDocumentsInProject(cwd: string): Promise<PlanListEntry[]> {
    const owner = currentPackageProject();
    if (owner) {
        const catalog = await listPlanPackageHeaders(owner);
        if (catalog.issues.length) throw new Error(catalog.issues[0].message);
        const names = new Map(catalog.packages.map(({ metadata }) => [metadata.planId, metadata.name]));
        return catalog.packages
            .filter(({ metadata }) => !metadata.archive || metadata.archive.restoredAt)
            .map(({ path, metadata }) => ({
                name: metadata.name,
                path: join(path, "context.md"),
                attrs: {
                    ...metadata.definition,
                    ...metadata.controller,
                    planId: metadata.planId,
                    createdAt: metadata.createdAt,
                    parentPlan: metadata.parentPlanId
                        ? names.get(metadata.parentPlanId) || metadata.parentPlanId
                        : undefined,
                    dependencies: metadata.dependencyPlanIds.map((id) => names.get(id) || id),
                    worktreeId: metadata.workflow?.attempt?.attemptId,
                } as PlanFrontMatter,
            }))
            .sort(comparePlansForList);
    }
    const plans: PlanListEntry[] = [];
    const issues: PlanParseIssue[] = [];
    try {
        await collectPlans(join(cwd, PLANS_DIR_NAME), [], plans, issues, true);
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    for (const issue of issues) {
        if (issue.error instanceof Error) throw issue.error;
        throw new PlanFileIssueError(issue.path, "malformed", issue.message);
    }
    return plans.sort(comparePlansForList);
}

/**
 * Replace the same-name projection first, leaving conflicting IDs visible to identity checks.
 * An ID-only match remains a fallback for a renamed Plan's stale projection.
 * @param {Pick<PlanListEntry, "name" | "attrs">[]} plans
 * @param {string} name
 * @param {string | undefined} planId
 * @returns {number}
 */
function findCatalogPlanIndex(
    plans: Pick<PlanListEntry, "name" | "attrs">[],
    name: string,
    planId: string | undefined,
): number {
    const named = plans.findIndex((plan) => plan.name === name);
    return named >= 0 ? named : planId ? plans.findIndex((plan) => plan.attrs.planId === planId) : -1;
}

/**
 * List saved plans, reading target-branch children only for `onlyEpic` when it
 * is given. Catalog evidence uses existing Git snapshots; remote refresh belongs
 * to the selected Epic's workflow. A scoped lookup also avoids reading every
 * Plan on unrelated Epic branches.
 *
 * @param {string} cwd
 * @param {string | null} onlyEpic
 * @returns {Promise<Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>>}
 */
export async function listPlansWithTargetChildren(cwd: string, onlyEpic: string | null): Promise<Array<PlanListEntry>> {
    return (await readPlansWithTargetChildren(cwd, onlyEpic, false)).plans;
}

/** Resolve retained ID matches only when the available target snapshots can establish absence. */
export async function listRetainedWorkflowPlansById(cwd: string, planId: string): Promise<PlanListEntry[]> {
    const {
        plans,
        unavailableTarget,
        hasUnavailableDocuments,
        unavailableDirectories = [],
    } = await readPlansWithTargetChildren(cwd, null, false, planId);
    const matches = plans.filter(({ attrs }) => matchesRetainedPlanId(attrs.planId, planId));
    if (!matches.length) {
        if (unavailableTarget) throw unavailableTarget;
        if (hasUnavailableDocuments) throw new RetainedPlanSearchUnavailableError();
        if (unavailableDirectories.length) throw unavailableDirectories[0];
        const registry = await inspectCheckoutWorktreeRegistry(projects.checkout.primaryRoot(cwd));
        if (registry.readError) throw registry.readError;
        if (registry.integrityIssues.length) throw new Error(registry.integrityIssues[0].message);
    }
    return matches;
}

function matchesRetainedPlanId(stored: string | undefined, requested: string): boolean {
    return stored === requested || stripSequencePrefix(stored || "") === requested;
}

/** Check path components from the root before walking the directory. */
async function actionPlanDirectory(cwd: string, segments: string[] = []): Promise<string | undefined> {
    let path = await realpath(cwd);
    for (const segment of [...PLANS_DIR_NAME.split("/"), ...segments]) {
        path = join(path, segment);
        try {
            if (!(await lstat(path)).isDirectory()) throw new Error("The saved Plan directory is unavailable.");
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
            throw error;
        }
    }
    return path;
}

async function readPlansWithTargetChildren(
    cwd: string,
    onlyEpic: string | null,
    display: boolean,
    actionPlanId?: string,
) {
    return await withProjectRuntimeReadScope(async () => {
        const dir = join(cwd, PLANS_DIR_NAME);
        const results: Array<PlanListEntry> = [];
        const parseIssues: PlanParseIssue[] = [];
        const diagnostics: Map<string, PlanDocumentDiagnostic> = new Map();
        let hasUnavailableDocuments = false;
        const unavailableDirectories: PlanFileIssueError[] = [];
        let unavailableTarget: TargetBranchSnapshotUnavailableError | undefined;
        if (actionPlanId) {
            const directory = await actionPlanDirectory(cwd);
            if (directory) await collectPlansForAction(directory, [], results, parseIssues, unavailableDirectories);
        } else {
            let hasPlansDirectory = false;
            try {
                await assertContainedProjectPath(cwd, dir);
                hasPlansDirectory = true;
            } catch (error) {
                if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            }
            if (hasPlansDirectory) await collectPlans(dir, [], results, parseIssues);
        }
        const access = await inspectProjectRuntimeReadAccess(cwd);
        if (access.kind === "blocked") throw new ProjectRuntimeEntryRefusedError(access);
        if (access.kind === "pending") {
            if (!display && parseIssues.length) throw parseIssues[0].error;
            if (actionPlanId && !results.some(({ attrs }) => matchesRetainedPlanId(attrs.planId, actionPlanId)))
                throw new ProjectRuntimeReadPendingError();
            return { plans: results.sort(comparePlansForList), diagnostics: parseIssues.map(documentDiagnostic) };
        }
        const unavailableTargets = new Map<string | undefined, string>();
        const boundNames = new Set<string>();
        async function addTargetChildren(projectPlan: PlanListEntry) {
            if (!isProjectPlan(projectPlan.attrs) || (onlyEpic !== null && projectPlan.name !== onlyEpic)) return;
            const directTarget =
                typeof projectPlan.attrs.targetBranch === "string" ? projectPlan.attrs.targetBranch.trim() : "";
            const targetBranch = actionPlanId
                ? await readLegacyEpicBranch(projects.checkout.primaryRoot(cwd), projectPlan.name, projectPlan.attrs)
                : directTarget;
            if (!targetBranch) return;
            const repository = await probeGitRepository(cwd);
            if (repository.state === "not_git") return;
            if (!repository.ok) throw new Error(repository.message);
            const parentDocument = `${PLANS_DIR_NAME}/${projectPlan.name}.md`;
            let targetChildren;
            try {
                if (display) {
                    const catalog = await readTargetBranchPlanCatalogByParent(cwd, targetBranch, parentDocument);
                    targetChildren = catalog.plans;
                    for (const diagnostic of catalog.diagnostics) {
                        diagnostics.set(diagnostic.name, diagnostic);
                        const index = findCatalogPlanIndex(results, diagnostic.name, diagnostic.planId);
                        if (index >= 0) results.splice(index, 1);
                    }
                } else {
                    const findTargetChildren = actionPlanId
                        ? findTargetBranchPlansForAction
                        : findTargetBranchPlansByParent;
                    targetChildren = await findTargetChildren(cwd, targetBranch, parentDocument);
                }
            } catch (error) {
                if (error instanceof TargetBranchSnapshotUnavailableError) {
                    unavailableTarget ??= error;
                    unavailableTargets.set(projectPlan.name, `${WORKFLOW_DETAILS_PENDING} ${error.message}`);
                    return;
                }
                throw error;
            }
            for (const child of targetChildren) {
                const index = findCatalogPlanIndex(results, child.name, child.attrs.planId);
                if (
                    index >= 0 &&
                    results[index].name === child.name &&
                    results[index].attrs.planId &&
                    child.attrs.planId &&
                    results[index].attrs.planId !== child.attrs.planId
                ) {
                    throw new PlanAccessMismatchError(
                        `Target Plan ${child.name} has a different Plan ID. Your files have not been changed.`,
                    );
                }
                if (boundNames.has(child.name)) continue;
                if (display) {
                    diagnostics.delete(child.name);
                    for (let i = parseIssues.length - 1; i >= 0; i--) {
                        if (parseIssues[i].name === child.name) parseIssues.splice(i, 1);
                    }
                }
                const metadata = await withControllerMetadata(
                    storedCheckoutPlanPath(cwd, `${PLANS_DIR_NAME}/${child.name}.md`),
                    child.attrs,
                );
                const item = { name: child.name, path: child.path, ...metadata };
                if (index < 0) results.push(item);
                else results[index] = item;
            }
        }
        if (!actionPlanId) for (const plan of [...results]) await addTargetChildren(plan);
        const attempts = await listControllerDocumentWorktrees(cwd);
        for (const attempt of attempts) {
            boundNames.add(attempt.planName);
            if (attempts.filter((entry) => entry.planName === attempt.planName).length !== 1) {
                if (actionPlanId) {
                    const error = new RegisteredPlanDocumentUnavailableError({
                        ...attempt,
                        documentUnavailable: "more than one attempt names the saved document",
                    });
                    if (matchesRetainedPlanId(attempt.planId, actionPlanId)) throw error;
                    hasUnavailableDocuments = true;
                }
                continue;
            }
            let execution;
            try {
                if (actionPlanId) {
                    const checked = await readRegisteredActionDocument(attempt);
                    if (checked instanceof RegisteredPlanDocumentUnavailableError) {
                        if (matchesRetainedPlanId(attempt.planId, actionPlanId)) throw checked;
                        hasUnavailableDocuments = true;
                        execution = null;
                    } else execution = checked;
                } else {
                    execution = attempt.documentUnavailable ? null : await loadPlan(attempt.path, attempt.planName);
                }
            } catch (error) {
                if (!display || !(error instanceof PlanFrontMatterParseError)) throw error;
                const index = findCatalogPlanIndex(results, attempt.planName, attempt.planId);
                if (index >= 0) results.splice(index, 1);
                for (let i = parseIssues.length - 1; i >= 0; i--) {
                    if (parseIssues[i].name === attempt.planName) parseIssues.splice(i, 1);
                }
                diagnostics.set(attempt.planName, {
                    name: attempt.planName,
                    path: error.path,
                    kind: "malformed",
                    message: error.cause instanceof Error ? error.cause.message : error.message,
                    ...(attempt.planId ? { planId: attempt.planId } : {}),
                });
                continue;
            }
            if (display) diagnostics.delete(attempt.planName);
            if (!execution) {
                // A missing or archived authority cannot expose a stale primary copy.
                // Direct Plan loading owns the recovery error, not the project catalog.
                const index = findCatalogPlanIndex(results, attempt.planName, attempt.planId);
                if (index >= 0) results.splice(index, 1);
                const issueIndex = parseIssues.findIndex((issue) => issue.name === attempt.planName);
                if (issueIndex >= 0) parseIssues.splice(issueIndex, 1);
                continue;
            }
            if (attempt.planId && execution.attrs.planId && execution.attrs.planId !== attempt.planId) {
                throw new PlanAccessMismatchError(
                    `The execution directory contains a different Plan at ${execution.path}. Your files have not been changed.`,
                );
            }
            const index = findCatalogPlanIndex(results, attempt.planName, attempt.planId);
            const item = {
                name: attempt.planName,
                path: execution.path,
                attrs: execution.attrs,
                readAvailability: execution.readAvailability,
            };
            if (index < 0) results.push(item);
            else results[index] = item;
            const issueIndex = parseIssues.findIndex((issue) => issue.name === attempt.planName);
            if (issueIndex >= 0) parseIssues.splice(issueIndex, 1);
            if (actionPlanId && isSequencePlan(execution.attrs)) {
                const { segments } = canonicalizeStoredPlanName(attempt.planName);
                const directory = await actionPlanDirectory(attempt.path, segments);
                const children: PlanListEntry[] = [];
                if (directory)
                    await collectPlansForAction(directory, segments, children, parseIssues, unavailableDirectories);
                for (const child of children) {
                    if (
                        child.attrs.parentPlan !== attempt.planName ||
                        !matchesRetainedPlanId(child.attrs.planId, actionPlanId)
                    )
                        continue;
                    const index = results.findIndex(
                        (plan) => plan.name === child.name && plan.attrs.planId === child.attrs.planId,
                    );
                    if (index >= 0) results[index] = child;
                    else results.push(child);
                }
            }
        }
        if (actionPlanId) for (const plan of [...results]) await addTargetChildren(plan);
        if (!display && parseIssues.length > 0) {
            const issue = parseIssues[0];
            if (issue.error instanceof Error) throw issue.error;
            throw new PlanFileIssueError(issue.path, "malformed", issue.message);
        }
        for (const plan of results) {
            const message = unavailableTargets.get(plan.name) || unavailableTargets.get(plan.attrs.parentPlan);
            if (message) plan.readAvailability = { kind: "pending", message };
        }
        for (const issue of parseIssues) {
            if (!diagnostics.has(issue.name)) diagnostics.set(issue.name, documentDiagnostic(issue));
        }
        return {
            plans: results.sort(comparePlansForList),
            diagnostics: [...diagnostics.values()],
            unavailableTarget,
            hasUnavailableDocuments,
            unavailableDirectories,
        };
    });
}

async function readRegisteredActionDocument(attempt: ControllerDocumentWorktree) {
    if (attempt.documentUnavailable) return new RegisteredPlanDocumentUnavailableError(attempt);
    try {
        const active = await loadPlan(attempt.path, attempt.planName);
        if (active && (!attempt.planId || active.attrs.planId === attempt.planId)) return active;
        if (!active) {
            const archived = await loadPlan(attempt.path, `archived/${attempt.planName}`);
            if (archived && (!attempt.planId || archived.attrs.planId === attempt.planId)) return null;
        }
        return new RegisteredPlanDocumentUnavailableError({
            ...attempt,
            documentUnavailable: "the saved document is missing or has a different Plan ID",
        });
    } catch (cause) {
        return new RegisteredPlanDocumentUnavailableError(
            { ...attempt, documentUnavailable: "the document could not be read" },
            { cause },
        );
    }
}

/**
 * @param {Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>} plans
 * @returns {Map<string, Array<{ name: string, path: string, attrs: PlanFrontMatter, readAvailability?: PlanReadAvailability }>>}
 */
export function groupExistingPlanIds(plans: Array<PlanListEntry>): Map<string, Array<PlanListEntry>> {
    const byId: Map<string, Array<PlanListEntry>> = new Map();
    for (const plan of plans) {
        if (!plan.attrs.planId) continue;
        const entries = byId.get(plan.attrs.planId) || [];
        entries.push(plan);
        byId.set(plan.attrs.planId, entries);
    }
    return byId;
}

/**
 * @param {Map<string, Array<{ name: string }>>} byId
 */
export function assertNoDuplicatePlanIds(byId: Map<string, Array<{ name: string }>>) {
    const duplicates = [...byId.entries()].filter(([, plans]) => plans.length > 1);
    if (duplicates.length === 0) return;
    const details = duplicates
        .map(([planId, plans]) => `${planId}: ${plans.map((plan) => plan.name).join(", ")}`)
        .join("; ");
    throw new Error(`Duplicate planId values found; repair plan front matter before continuing: ${details}`);
}

/**
 * List non-archived resources without assigning identities or preparing runtime.
 * @param {string} cwd
 * @returns {Promise<PlanResource[]>}
 */
export async function listPlanResources(cwd: string): Promise<PlanResource[]> {
    return await readLocalHomeStore(
        cwd,
        () => listPlanResourcesInProject(cwd),
        () => [],
    );
}

/**
 * @param {string} cwd
 * @returns {ReturnType<typeof listPlanResources>}
 */
async function listPlanResourcesInProject(cwd: string): Promise<PlanResource[]> {
    if (currentPackageProject()) return (await readPlanResourceCatalog(cwd)).resources;
    return (await readPlanResources(cwd, false)).resources;
}

/**
 * Read a partial display catalog. This result never authorizes actions or identity writes.
 * @param {string} cwd
 * @returns {Promise<{ resources: PlanResource[], diagnostics: PlanDocumentDiagnostic[] }>}
 */
export async function readPlanResourceCatalog(cwd: string): Promise<ReadPlanResourceCatalogResult> {
    return await readLocalHomeStore(
        cwd,
        () => readPlanResourceCatalogInProject(cwd),
        () => ({ resources: [], diagnostics: [] }),
    );
}

/**
 * @param {string} cwd
 * @returns {ReturnType<typeof readPlanResourceCatalog>}
 */
async function readPlanResourceCatalogInProject(cwd: string): Promise<ReadPlanResourceCatalogResult> {
    const owner = currentPackageProject();
    if (owner) return await projectPlanFiles.forOwner(owner).readResourceCatalog();
    return await readPlanResources(cwd, true);
}

/**
 * @param {string} cwd
 * @param {boolean} display
 */
async function readPlanResources(cwd: string, display: boolean) {
    return await withProjectRuntimeReadScope(async () => {
        const { plans, diagnostics } = await readPlansWithTargetChildren(cwd, null, display);
        assertNoDuplicatePlanIds(groupExistingPlanIds(plans));
        const resources: PlanResource[] = [];
        for (const plan of plans) {
            const snapshot = /^([a-f0-9]{40,64}):docs\/plans\//.exec(plan.path);
            let loaded;
            try {
                loaded = snapshot
                    ? await loadTargetPlan(cwd, plan.name, snapshot[1])
                    : await loadPlanFileStrict(plan.path);
            } catch (error) {
                if (!display || !(error instanceof PlanFrontMatterParseError)) throw error;
                diagnostics.push({
                    name: plan.name,
                    path: plan.path,
                    kind: "malformed",
                    message: error.cause instanceof Error ? error.cause.message : error.message,
                });
                continue;
            }
            if (!loaded || loaded.kind !== "loaded") {
                if (display && loaded && loaded.kind !== "not_found") {
                    diagnostics.push({
                        name: plan.name,
                        path: plan.path,
                        kind: loaded.kind,
                        message:
                            loaded.kind === "malformed"
                                ? loaded.error.cause instanceof Error
                                    ? loaded.error.cause.message
                                    : loaded.error.message
                                : loaded.kind === "unreadable"
                                  ? loaded.error.message
                                  : loaded.message,
                    });
                }
                continue;
            }
            resources.push({
                planName: plan.name,
                name: plan.name,
                relativePath: `${PLANS_DIR_NAME}/${plan.name}.md`,
                path: plan.path,
                planId: plan.attrs.planId || "",
                attrs: plan.attrs,
                body: loaded.body,
                markdown: loaded.markdown,
                revision: loaded.revision,
                readAvailability: plan.readAvailability,
            });
        }
        return { resources, diagnostics };
    });
}

/**
 * @param {Array<PlanResource>} resources
 * @param {string} normalized
 * @returns {Array<PlanResource>}
 */
function findPlanResourceMatchesById(resources: Array<PlanResource>, normalized: string): Array<PlanResource> {
    const directMatches = resources.filter((resource) => resource.planId === normalized);
    if (directMatches.length > 0) return directMatches;
    return resources.filter((resource) => stripSequencePrefix(resource.planId) === normalized);
}

function requireUniquePlanResource(matches: PlanResource[], planId: PlanId): PlanResource {
    if (matches.length > 1) {
        throw new Error(`Duplicate planId values found for ${planId}; repair plan front matter before continuing.`);
    }
    if (matches.length === 0) throw new PlanNotFoundError(planId);
    return matches[0];
}

/** Find the saved resource for an exact durable ID. */
export async function findExactPlanResourceById(cwd: string, planId: PlanId): Promise<PlanResource> {
    const resources = await listPlanResources(cwd);
    return requireUniquePlanResource(
        resources.filter((entry) => entry.planId === planId),
        planId,
    );
}

/** Find an active Plan with legacy support for an unprefixed Sequence ID. */
export async function findPlanById(cwd: string, planId: string): Promise<PlanResource> {
    const normalized = normalizePlanId(planId);
    if (!normalized) throw new Error("Plan ID cannot be empty");
    const resources = await listPlanResources(cwd);
    return requireUniquePlanResource(findPlanResourceMatchesById(resources, normalized), normalized);
}

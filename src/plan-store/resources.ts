import { currentManagedPlanSelection } from "@runwield/plans/managed-plan-scope";
import { currentPackageProject, currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { managedExecutionRoot } from "@runwield/plans/managed-project-connection";
import {
    managedPlanStoreActive,
    readManagedPlan,
    readManagedReviewPresentation,
    readManagedDocument,
} from "./managed.ts";
import { hashPlanBody, normalizePlanId, planDocumentMarkdown, injectFrontMatter } from "@runwield/plans/format";
import { isSharedPlanLocked } from "@runwield/plans/collaboration-lock";
import { projectPlanFiles } from "@runwield/plans/project-plan-files";
import type { readPlanDocuments } from "./documents.ts";
import type { PlanId } from "@runwield/plans";
/** Authorization of Plan resources belongs to the owner that selected their source. */
import { selectedPackage, loadPackageWorkflowPlan } from "./workflows.ts";
import { realpath as fsRealpath } from "node:fs/promises";
import { isAbsolute, relative, join, dirname } from "node:path";
import { loadTargetPlan } from "../shared/workflow/planning-worktree.ts";
import { inspectProjectRuntimeReadAccess, ProjectRuntimeEntryRefusedError } from "@runwield/project-runtime/layout";
import { assertControllerDocumentAvailable, listControllerDocumentWorktrees } from "./controllers.ts";
interface PlanResourceReference {
    path: string;
    planName: string;
    planId?: string;
}
export async function assertContainedProjectPath(root: string, path: string) {
    const canonicalRoot = await fsRealpath(root);
    const canonicalPath = await fsRealpath(path);
    const contained = relative(canonicalRoot, canonicalPath).replaceAll("\\", "/");
    if (isAbsolute(contained) || contained === ".." || contained.startsWith("../"))
        throw new Error("Artifact identity leaves the Project.");
    return canonicalPath;
}
/** @param {string} root @param {string} path @param {string} planName */
export async function assertAuthorizedPlanPath(root: string, path: string, planName: string) {
    if (managedPlanStoreActive()) {
        const plan = await readManagedPlan(root, planName);
        if (!plan?.attrs.planId) throw new Error("Managed Plan identity is unavailable.");
        const documents = await readManagedDocument(plan.attrs.planId, "context.md", root);
        if (!documents.documents.some((document) => join(dirname(plan.path), document.name) === path))
            throw new Error("Plan path is not an admitted managed document.");
        return path;
    }
    if (currentPackageProject()) {
        const selected = await selectedPackage(planName);
        if (!selected.documents.some((document) => join(selected.path, document.name) === path))
            throw new Error("Plan path is not an admitted package document.");
        return path;
    }
    const access = await inspectProjectRuntimeReadAccess(root);
    if (access.kind === "blocked") throw new ProjectRuntimeEntryRefusedError(access);
    const attempts =
        access.kind === "pending"
            ? []
            : (await listControllerDocumentWorktrees(root)).filter((entry) => entry.planName === planName);
    if (!attempts.length) return await assertContainedProjectPath(root, path);
    if (attempts.length !== 1) throw new Error("Plan document authority is ambiguous.");
    const attempt = attempts[0];
    assertControllerDocumentAvailable(attempt);
    const canonicalPath = await fsRealpath(path);
    for (const prefix of ["", "archived/"]) {
        const expectedPath = join(attempt.path, "docs", "plans", `${prefix}${planName}.md`);
        try {
            const containedPath = await assertContainedProjectPath(attempt.path, expectedPath);
            if (containedPath === canonicalPath) return canonicalPath;
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        }
    }
    throw new Error("Plan path is not the registered document authority.");
}

/** Authorize local Git bytes for browsing only. This does not authorize a filesystem write.
 * @param {string} root
 * @param {{ path: string, planName: string }} resource
 */
export async function assertReadablePlanResource(root: string, resource: PlanResourceReference) {
    if (managedPlanStoreActive()) {
        const plan = await readManagedPlan(root, resource.planId || resource.planName);
        if (!plan || plan.attrs.planId !== resource.planId) throw new Error("Managed resource identity changed.");
        return await assertAuthorizedPlanPath(root, resource.path, resource.planName);
    }
    const selection = currentPackageProject();
    if (selection) {
        if ((await fsRealpath(root)) !== (await fsRealpath(projects.home.storeLocation(selection))))
            throw new Error("Plan resource belongs to another Project.");
        if (!resource.planId) throw new Error("Plan resource identity is missing.");
        const plan = await selectedPackage({ planId: resource.planId });
        if (!plan.documents.some((document) => join(plan.path, document.name) === resource.path))
            throw new Error("Plan resource is not an admitted document.");
        return resource.path;
    }

    const snapshot = resource.path.match(/^([a-f0-9]{40,64}):(.+)$/);
    if (!snapshot) return await assertAuthorizedPlanPath(root, resource.path, resource.planName);
    const access = await inspectProjectRuntimeReadAccess(root);
    if (access.kind === "blocked") throw new ProjectRuntimeEntryRefusedError(access);
    if (snapshot[2] !== `docs/plans/${resource.planName}.md`) throw new Error("Plan snapshot identity is invalid.");
    const plan = await loadTargetPlan(root, resource.planName, snapshot[1]);
    if (!plan || plan.path !== resource.path) throw new Error("Plan snapshot is unavailable.");
    return resource.path;
}

/** Present a coherent selected review document without exposing package metadata or bytes. */
export interface PlanReviewPresentation {
    planId: string;
    plan: string;
    planName: string;
    frontmatter: import("@runwield/plans").PlanFrontMatter;
    classification: import("@runwield/plans").PlanFrontMatter["classification"];
    documentRevision: string;
    linkedFiles: Record<string, string>;
}
export async function readPlanReviewPresentation(planId?: string): Promise<PlanReviewPresentation | undefined> {
    planId ||= currentPackageSelection()?.planId || currentManagedPlanSelection()?.planId;
    if (managedPlanStoreActive() && planId) return await readManagedReviewPresentation(planId);
    if (!currentPackageProject() || !planId) return undefined;
    const plan = await loadPackageWorkflowPlan({ planId });
    const selected = await selectedPackage({ planId });
    return {
        planId,
        plan: plan.body,
        planName: selected.metadata.name,
        frontmatter: plan.attrs,
        classification: plan.attrs.classification,
        documentRevision: plan.revision,
        linkedFiles: Object.fromEntries(
            selected.documents.map((entry) => [entry.name, new TextDecoder().decode(entry.bytes)]),
        ),
    };
}

/** Resolve the review document from admitted authority, including legacy file-backed review. */
export async function loadReviewPlanDocument(path: string) {
    if (managedPlanStoreActive())
        return await readManagedPlan(managedExecutionRoot(), currentManagedPlanSelection()?.planId || path);
    const selection = currentPackageSelection();
    if (selection) return await loadPackageWorkflowPlan({ planId: selection.planId });
    const { loadPlanFileStrict } = await import("../plan-store.ts");
    return await loadPlanFileStrict(path);
}

/** Identity comparison does not disclose the admitted storage record. */
export function isCurrentPlan(planId: string | undefined): boolean {
    return Boolean(planId && (currentPackageSelection()?.planId || currentManagedPlanSelection()?.planId) === planId);
}

/** Resolve where a controller write survives execution checkout cleanup. */
export function planControllerRoot(fallback: string): string {
    const owner = currentPackageProject();
    return owner ? projects.home.storeLocation(owner) : fallback;
}

/** Render metadata only for retained legacy review documents; canonical prose stays metadata-free. */
export function renderPlanReviewMarkdown(
    body: string,
    attrs: Partial<import("@runwield/plans").PlanFrontMatter>,
): string {
    return currentPackageSelection() || currentManagedPlanSelection()
        ? body
        : planDocumentMarkdown(injectFrontMatter(body, attrs));
}

interface PlanEditorDocument extends Awaited<ReturnType<typeof readPlanDocuments>> {
    bodyHash: string;
}

interface PlanEditorOptions {
    reviewOnly?: boolean;
    activeOnly?: boolean;
}

/** Present the body and observed revision from the same verified Plan source. */
export async function readLocalPlanEditor(
    owner: ProjectStoreIdentity,
    planId: PlanId,
    options: PlanEditorOptions = {},
) {
    const activeOnly = options.activeOnly ?? !options.reviewOnly;
    const files = projectPlanFiles.forOwner(owner);
    const { resource, retained, selected } = await files.readEditorResource(planId, activeOnly);
    const { body } = resource;
    const revision = retained?.projectRevision ?? resource.revision;
    const bodyHash = await hashPlanBody(body);
    const bodyEditing =
        (!retained || (Boolean(retained.checkout) && !options.reviewOnly)) &&
        (!selected.metadata.archive || Boolean(selected.metadata.archive.restoredAt)) &&
        resource.readAvailability?.kind !== "pending" &&
        !isSharedPlanLocked(resource.attrs) &&
        (!retained || !isSharedPlanLocked(await files.readController(selected)));
    const document: PlanEditorDocument = {
        planId,
        planName: resource.planName,
        resource: "context.md",
        body,
        revision,
        bodyHash,
        writable: bodyEditing,
        metadataRevision: selected.metadata.revision,
        documents: selected.documents.map(({ name, role }) => ({ name, role })),
    };
    return {
        resource: {
            planId,
            name: resource.name,
            planName: resource.planName,
            relativePath: resource.relativePath,
            path: retained ? resource.relativePath : resource.path,
            attrs: resource.attrs,
            body,
            markdown: body,
            revision,
            bodyHash,
            readAvailability: resource.readAvailability,
        },
        document,
        bodyEditing,
    };
}

/** Read document and edit capability together, without requiring a surface to select a storage kind. */
export async function loadPlanDetail(cwd: string, planId: string, reviewOnly = false) {
    const { readLocalHomeStore } = await import("./access.ts");
    const { findPlanEvidenceById, findPlanById, loadPlanBodyById } = await import("./queries.ts");
    const { readPlanDocuments } = await import("./documents.ts");
    const { isProjectPlan } = await import("@runwield/plans/format");
    if (managedPlanStoreActive()) {
        const resource = reviewOnly ? await findPlanEvidenceById(cwd, planId) : await loadPlanBodyById(cwd, planId);
        const document = await readPlanDocuments(planId);
        return { resource, document, bodyEditing: document.writable };
    }
    return await readLocalHomeStore(
        cwd,
        async () => {
            const owner = currentPackageProject();
            if (owner) {
                const id = normalizePlanId(planId);
                if (!id) throw new Error("Plan not found.");
                return await readLocalPlanEditor(owner, id, { reviewOnly });
            }
            const base = reviewOnly ? await findPlanEvidenceById(cwd, planId) : await findPlanById(cwd, planId);
            if (!base) throw new Error("Plan not found.");
            await assertReadablePlanResource(cwd, { ...base, planName: base.planName || base.name });
            const resource = reviewOnly || isProjectPlan(base.attrs) ? base : await loadPlanBodyById(cwd, planId);
            return {
                resource,
                document: undefined,
                bodyEditing:
                    resource.readAvailability?.kind !== "pending" &&
                    !/^[a-f0-9]{40,64}:/.test(resource.path) &&
                    !isProjectPlan(resource.attrs),
            };
        },
        () => {
            throw new Error("Plan not found.");
        },
    );
}

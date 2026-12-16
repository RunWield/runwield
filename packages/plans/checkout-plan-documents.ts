import { realpath } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import type { FrontMatterValue } from "@runwield/parsing/front-matter";
import { CLI_BIN } from "@runwield/resources/cli-name";
import {
    inspectProjectRuntimeReadAccess,
    ProjectRuntimeEntryRefusedError,
    withProjectRuntimeReadScope,
} from "@runwield/project-runtime/layout";
import {
    findPlanById as findLocalPlanById,
    loadTargetPlan,
    listLocalArchivedPlans,
    listLocalPlanDocuments,
    listPlans as listLocalPlans,
    listPlansWithTargetChildren,
    listPlanResources as listLocalPlanResources,
    readLocalArchivedPlan,
    readPlanResourceCatalog as readLocalResourceCatalog,
} from "./project-plan-catalog.ts";
import { listRetainedWorkflowPlansById } from "./active-plan-catalog.ts";
import { checkoutEpicBranches } from "./checkout-epic-branches.ts";
import type {
    ArchivedPlanDocument,
    ArchivedPlanEntry,
    LoadedPlan,
    PlanListEntry,
    PlanResource,
    ReadPlanResourceCatalogResult,
} from "./project-plan-catalog.ts";
import { assertContainedProjectPath, loadPlan as loadLocalPlan, storedCheckoutPlanPath } from "./checkout-plan-read.ts";
import {
    canonicalizeStoredPlanName,
    compareChildPlansByOrder,
    hashPlanBody,
    isPlanId,
    isProjectPlan,
    mergeFrontMatterText,
    normalizePlanId,
    parsePlanFrontMatter,
    PLANS_DIR_NAME,
    resolveSiblingChildPlanDependencyStates,
    splitPlanMarkdownBody,
} from "./format.ts";
import { loadPackageWorkflowPlan, selectedPackage } from "./lifecycle-metadata.ts";
import { inspectLocalHomeStore, readLocalHomeStore } from "./local-plan-owner.ts";
import { listPlanPackages, packageDocumentContent, readPlanPackage } from "./package-storage.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import { checkoutPlanDocumentFiles } from "./checkout-plan-document-files.ts";
import { bindCheckoutPlanRead, readWorkflowPlanStrict } from "./project-plan-read-access.ts";
import { checkoutPlanIdentity, planStorePreconditions } from "./project-store-binding.ts";
import { currentPackageProject, currentPackageSelection } from "./project-workflow-scope.ts";
import {
    hasRetainedCheckoutSource,
    isRetainedOriginalDocument,
    withoutRetainedCheckoutSource,
} from "./retained-checkout.ts";
import { resolveRetainedPlanLocation } from "./retained-plan-location.ts";
import { PlanAccessMismatchError, PlanNotFoundError, ProjectStorePreconditionError } from "./store-errors.ts";
import { stripSequencePrefix } from "./store-format.ts";
import { isSharedPlanLocked } from "./collaboration-lock.ts";
import type { PlanReviewPresentation } from "./lifecycle.ts";
import { projectPlanDocuments, type PlanDocumentView, type PlanEditorDocument } from "./project-plan-documents.ts";
import { assertControllerDocumentAvailable, listControllerDocumentWorktrees } from "./workflow-controller.ts";
import type { PlanFrontMatter } from "./document.ts";
import { projects, type ProjectId, type ProjectIdentity } from "@runwield/projects";
import type { ProjectPlanReadAvailability as PlanReadAvailability } from "./store.ts";

export type { PlanDocumentView, PlanEditorDocument };

export type ResolvedCheckoutPlan = {
    path: string;
    markdown: string;
    attrs: PlanFrontMatter;
    body: string;
    revision: string;
    planName: string;
    hasFrontMatter?: boolean;
    readAvailability?: PlanReadAvailability;
};

/** A Plan selected by its durable ID and, for a retained document, its saved name. */
export interface PlanDocumentIdentity {
    planId: string;
    planName: string;
}

interface PlanResourceReference {
    path: string;
    planName: string;
    planId?: string;
}

interface RetainedPlanDocumentView extends Omit<PlanDocumentView, "metadataRevision"> {
    metadataRevision?: never;
}

/** A named document from the admitted Plan package or retained checkout. */
export type CheckoutPlanDocumentView = PlanDocumentView | RetainedPlanDocumentView;

/** The browser resource and the edit capability resolved from the same source. */
export interface CheckoutPlanDetail {
    resource: PlanResource | PlanBodyResource;
    document: PlanEditorDocument | undefined;
    bodyEditing: boolean;
}

export type PlanBodyResource = PlanResource & { bodyHash: string };

export type PlanDependencyInput = readonly FrontMatterValue[] | null | undefined;

export type PlanDependencyState = ReturnType<typeof resolveSiblingChildPlanDependencyStates>[number];

export interface SelectableCheckoutPlan extends Pick<PlanListEntry, "name" | "path" | "attrs"> {
    planId: string | undefined;
    projectId: ProjectId | undefined;
}

export interface CheckoutPlanActionReservation {
    checkout: ProjectIdentity;
    attemptId: string;
}

export interface CheckoutPlanActionSource {
    plan: PlanResource;
    reservation?: CheckoutPlanActionReservation;
}

export type CheckoutPlanActionLookup =
    CheckoutPlanActionSource | { reservation: CheckoutPlanActionReservation; error: Error };

type PlanMenuEntry = Pick<PlanListEntry, "name" | "attrs">;

export interface CheckoutPlanDocuments {
    /** Read one active document by name. */
    load(reference: string): Promise<LoadedPlan | null>;
    /** Read the checked document for workflow guards. Local results distinguish missing, malformed, unreadable and non-file paths. */
    strict(name: string): ReturnType<typeof readWorkflowPlanStrict>;
    /** List active Plans for workflow lookup, including locally available target snapshots. */
    list(): Promise<PlanListEntry[]>;
    /** List saved definitions for a picker, with no execution or target-branch lookup. */
    listSaved(): Promise<PlanListEntry[]>;
    /** Return valid saved choices with their Plan and Project identities. */
    selectable(scope?: "all" | "canonical"): Promise<SelectableCheckoutPlan[]>;
    /** Resolve one saved active document by its exact name, ID or saved path. */
    saved(reference: string): Promise<LoadedPlan | null>;
    /** Read the selected picker entry without opening its execution workflow. */
    menu(entry: PlanMenuEntry): Promise<ResolvedCheckoutPlan>;
    /** Follow the durable ID to the current operational document and its evidence. */
    evidenceById(id: string): Promise<PlanResource>;
    /** Read the action candidate and its verified local reservation. Confirmed absence throws PlanNotFoundError. */
    actionSourceById(id: string): Promise<CheckoutPlanActionLookup>;
    /** Read an active resource by ID. */
    byId(id: string): Promise<PlanResource>;
    /** Read body, revision and body hash for an active resource by ID. */
    bodyById(id: string): Promise<PlanBodyResource>;
    /** Return healthy resources alongside document diagnostics. */
    catalog(): Promise<ReadPlanResourceCatalogResult>;
    /** Return resources or fail on the first catalog diagnostic. */
    resources(): Promise<PlanResource[]>;
    /** Resolve an active stored reference or an explicitly supported external path. */
    resolve(reference: string): Promise<ResolvedCheckoutPlan>;
    /** List active children of the selected parent. */
    children(parent: string): Promise<PlanListEntry[]>;
    /** List archived documents, retaining the backend's identity metadata. */
    archives(): Promise<ArchivedPlanEntry[]>;
    /** Read an archived document by name or explicitly by ID. */
    archived(reference: string, byId?: boolean): Promise<ArchivedPlanDocument | null>;
    /** Locate the local document for a diagnostic even when reading it fails. */
    reference(reference: string): Promise<string>;
    /** Compare dependencies with the active siblings reported by the bound owner. */
    siblingDependencies(parent: string, dependencies: PlanDependencyInput): Promise<PlanDependencyState[]>;
}

type ReadSource = <Result>(query: (cwd: string) => Promise<Result>) => Promise<Result>;

function bindDocuments(read: ReadSource): CheckoutPlanDocuments {
    const list = (cwd: string) => listLocalPlans(cwd);
    const evidence = (cwd: string, id: string) => findLocalPlanEvidenceById(cwd, id);
    const catalog = (cwd: string) => readLocalResourceCatalog(cwd);
    return {
        load: (reference) => read((cwd) => loadLocalPlan(cwd, reference)),
        strict: (name) => read((cwd) => readWorkflowPlanStrict(cwd, name)),
        list: () => read(list),
        listSaved: () => read((cwd) => listSaved(cwd)),
        selectable: (scope) => read((cwd) => listSelectable(cwd, scope)),
        saved: (reference) =>
            read(async (cwd) => {
                const selected = (await listLocalPlanDocuments(cwd)).find(
                    (plan) => plan.name === reference || plan.attrs.planId === reference || plan.path === reference,
                );
                return selected ? await loadLocalPlan(cwd, selected.name) : null;
            }),
        menu: (entry) => read((cwd) => readMenuDocument(cwd, entry)),
        evidenceById: (id) => read((cwd) => evidence(cwd, id)),
        actionSourceById: (id) =>
            read(async (cwd) => {
                return await readLocalHomeStore(
                    cwd,
                    async () => {
                        const owner = currentPackageProject();
                        return owner
                            ? await projectPlanFiles.forOwner(owner).readActionSource(id)
                            : { plan: await findLocalPlanEvidenceByIdInProject(cwd, id) };
                    },
                    () => {
                        throw new PlanNotFoundError(id);
                    },
                );
            }),
        byId: (id) => read((cwd) => findLocalPlanById(cwd, id)),
        bodyById: (id) => read((cwd) => readLocalPlanBody(cwd, id)),
        catalog: () => read(catalog),
        resources: () => read(listLocalPlanResources),
        resolve: (reference) => read((cwd) => resolveLocalPlan(cwd, reference)),
        children: (parent) => read((cwd) => findLocalPlanChildren(cwd, parent)),
        archives: () => read((cwd) => listLocalArchivedPlans(cwd)),
        archived: (reference, byId = false) => read((cwd) => readLocalArchivedPlan(cwd, reference, byId)),
        reference: (reference) => read((cwd) => planDocumentReference(cwd, reference)),
        siblingDependencies: (parent, dependencies) =>
            read((cwd) => readSiblingDependencies(cwd, parent, dependencies)),
    };
}

function listSaved(cwd: string) {
    return listLocalPlanDocuments(cwd);
}

/** Read package Markdown through the current admitted Project, including archived packages. */
async function readPackageDocument(planId: string, name = "context.md"): Promise<PlanDocumentView> {
    const owner = currentPackageProject();
    if (!owner) throw new Error("Package authority requires explicit admission.");
    return await projectPlanDocuments.forOwner(owner).readPlanDocuments(planId, name);
}

/** Read a registered editor document, with the checked body hash and revision for context. */
async function readEditorDocument(planId: string, name: string): Promise<PlanDocumentView | PlanEditorDocument> {
    const owner = currentPackageProject();
    if (!owner || name !== "context.md") return await readPackageDocument(planId, name);
    return (
        await projectPlanDocuments
            .forOwner(owner)
            .readEditor(planStorePreconditions.requireId(planId), { activeOnly: false })
    ).document;
}

interface PlanDocumentLinkOptions {
    context?: "package" | "editor";
    expectedRevision?: string;
}

/** Follow a link within the admitted Project and check the displayed revision for this Plan's documents. */
async function readLink(
    planId: string,
    target: string,
    { context = "package", expectedRevision }: PlanDocumentLinkOptions = {},
): Promise<PlanDocumentView | PlanEditorDocument | null> {
    const owner = currentPackageProject();
    if (!owner) return null;
    const link = await projectPlanDocuments.forOwner(owner).resolvePlanDocumentLink(planId, target);
    if (!link) return null;
    const editorContext = context === "editor" && link.resource === "context.md";
    if (editorContext && !isPlanId(link.planId)) throw new Error("Linked Plan is missing its durable ID.");
    const document = editorContext
        ? await readEditorDocument(link.planId, link.resource)
        : await readPackageDocument(link.planId, link.resource);
    if (expectedRevision && document.planId === planId && document.revision !== expectedRevision)
        throw new ProjectStorePreconditionError("Plan documents changed. Refresh the review.");
    return document;
}

/** Read one live Plan resource under the admitted Project owner. */
async function readResource(
    cwd: string,
    identity: PlanDocumentIdentity,
    resource = "context.md",
): Promise<CheckoutPlanDocumentView> {
    return await readLocalHomeStore<CheckoutPlanDocumentView>(
        cwd,
        async () => {
            if (currentPackageProject()) return await readPackageDocument(identity.planId, resource);
            if (resource !== "context.md") throw new Error("This Plan has no separate document.");

            const plan = await checkoutPlanDocuments.open(cwd).load(identity.planName);
            if (!plan || plan.attrs.planId !== identity.planId) throw new Error("The selected Plan is unavailable.");
            return {
                planId: identity.planId,
                planName: identity.planName,
                resource: "context.md",
                revision: plan.revision,
                body: plan.body,
                writable: !isSharedPlanLocked(plan.attrs),
                documents: [{ name: "context.md", role: "context" }],
            };
        },
        () => {
            throw new Error("The selected Plan is unavailable.");
        },
    );
}

async function assertRetainedPlanPath(root: string, path: string, planName: string): Promise<string> {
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
    const canonicalPath = await realpath(path);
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

/** Authorize browsing the exact resource, including a checked local Git snapshot. */
async function assertReadableResource(root: string, resource: PlanResourceReference): Promise<string> {
    const selection = currentPackageProject();
    if (selection) {
        if ((await realpath(root)) !== (await realpath(projects.home.storeLocation(selection))))
            throw new Error("Plan resource belongs to another Project.");
        if (!resource.planId) throw new Error("Plan resource identity is missing.");
        const plan = await selectedPackage({ planId: resource.planId });
        if (!plan.documents.some((document) => join(plan.path, document.name) === resource.path))
            throw new Error("Plan resource is not an admitted document.");
        return resource.path;
    }

    const snapshot = resource.path.match(/^([a-f0-9]{40,64}):(.+)$/);
    if (!snapshot) return await assertRetainedPlanPath(root, resource.path, resource.planName);
    const access = await inspectProjectRuntimeReadAccess(root);
    if (access.kind === "blocked") throw new ProjectRuntimeEntryRefusedError(access);
    if (snapshot[2] !== `docs/plans/${resource.planName}.md`) throw new Error("Plan snapshot identity is invalid.");
    const plan = await loadTargetPlan(root, resource.planName, snapshot[1]);
    if (!plan || plan.path !== resource.path) throw new Error("Plan snapshot is unavailable.");
    return resource.path;
}

/** Present a coherent selected review document without exposing package metadata or bytes. */
async function readReviewPresentation(planId?: string): Promise<PlanReviewPresentation | undefined> {
    const selection = currentPackageSelection();
    const owner = currentPackageProject();
    planId ||= selection?.planId;
    if (!owner || !planId) return undefined;

    const { loaded: plan, selected } = await projectPlanFiles
        .forOwner(owner)
        .readWorkflowGeneration({ planId }, selection);
    return {
        planId,
        plan: plan.body,
        planName: selected.metadata.name,
        frontmatter: plan.attrs,
        classification: plan.attrs.classification,
        documentRevision: plan.revision,
        linkedFiles: Object.fromEntries(
            selected.documents.map((entry) => [
                entry.name,
                entry.name === "context.md" ? plan.body : new TextDecoder().decode(entry.bytes),
            ]),
        ),
    };
}

/** Read document and edit capability together, without requiring a surface to select a storage kind. */
async function readDetail(cwd: string, planId: string, reviewOnly = false): Promise<CheckoutPlanDetail> {
    return await readLocalHomeStore(
        cwd,
        async () => {
            const owner = currentPackageProject();
            if (owner) {
                const id = normalizePlanId(planId);
                if (!id) throw new Error("Plan not found.");
                return await projectPlanDocuments.forOwner(owner).readEditor(id, { reviewOnly });
            }
            const base = reviewOnly
                ? await checkoutPlanDocuments.open(cwd).evidenceById(planId)
                : await checkoutPlanDocuments.open(cwd).byId(planId);
            if (!base) throw new Error("Plan not found.");
            await assertReadableResource(cwd, { ...base, planName: base.planName || base.name });
            const resource =
                reviewOnly || isProjectPlan(base.attrs) ? base : await checkoutPlanDocuments.open(cwd).bodyById(planId);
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

/** Passive operational reads for checkout and host consumers. */
export const checkoutPlanDocuments = {
    /** Hold the admitted owner and retained execution across reads. */
    open(cwd: string): CheckoutPlanDocuments {
        try {
            return bindDocuments(bindCheckoutPlanRead(cwd));
        } catch (error) {
            return bindDocuments(() => Promise.reject(error));
        }
    },
    /** A retained original owns the child's attempt, not the parent Epic. */
    readChildParent(cwd: string, childPath: string, childId: string | undefined, parent: string) {
        const read = () => checkoutPlanDocuments.open(cwd).resolve(parent);
        return isRetainedOriginalDocument(childPath, childId) ? withoutRetainedCheckoutSource(read) : read();
    },
    readPackageDocument,
    readResource,
    readDetail,
    assertReadableResource,
    readEditorDocument,
    readLink,
    readReviewPresentation,
};

async function findLocalPlanEvidenceById(cwd: string, planId: string): Promise<PlanResource> {
    return await readLocalHomeStore(
        cwd,
        () => findLocalPlanEvidenceByIdInProject(cwd, planId),
        () => {
            throw new PlanNotFoundError(planId);
        },
    );
}

async function findLocalPlanEvidenceByIdInProject(cwd: string, planId: string): Promise<PlanResource> {
    const owner = currentPackageProject();
    if (owner) return await projectPlanFiles.forOwner(owner).readResource({ planId });
    return await withProjectRuntimeReadScope(async () => {
        const normalized = normalizePlanId(planId);
        if (!normalized) throw new Error("Plan ID cannot be empty");
        const matches = await listRetainedWorkflowPlansById(cwd, normalized);
        if (matches.length > 1) {
            throw new Error(
                `Duplicate planId values found for ${normalized}; repair plan front matter before continuing.`,
            );
        }
        if (matches.length === 0) throw new PlanNotFoundError(normalized);
        // Catalog entries can be Git snapshots. Resolve their document authority without writing or fetching.
        const { plan: loaded, archived } = await resolveRetainedPlanLocation(cwd, matches[0].name, { readOnly: true });
        if (archived) throw new PlanNotFoundError(normalized);
        if (!loaded) throw new Error("The saved Plan is no longer available.");
        const durableId = loaded.attrs.planId;
        if (!durableId) {
            throw new Error(
                "Plan is missing durable planId metadata; adopt or repair it locally before remote action.",
            );
        }
        if (durableId !== normalized && stripSequencePrefix(durableId) !== normalized)
            throw new PlanAccessMismatchError("The saved document belongs to a different Plan.");
        return {
            planName: matches[0].name,
            name: matches[0].name,
            relativePath: `${PLANS_DIR_NAME}/${matches[0].name}.md`,
            path: loaded.path,
            planId: durableId,
            attrs: loaded.attrs,
            body: loaded.body,
            markdown: loaded.markdown,
            revision: loaded.revision,
            controllerRevision: loaded.controllerRevision,
            readAvailability: loaded.readAvailability,
        };
    });
}

async function readLocalPlanBody(cwd: string, planId: string): Promise<PlanBodyResource> {
    return await readLocalHomeStore(
        cwd,
        () => readLocalPlanBodyInProject(cwd, planId),
        () => {
            throw new PlanNotFoundError(planId);
        },
    );
}

async function readLocalPlanBodyInProject(cwd: string, planId: string): Promise<PlanBodyResource> {
    const resource = await findLocalPlanById(cwd, planId);
    if (!currentPackageProject() && isProjectPlan(resource.attrs)) {
        throw new Error("Epic Plan bodies are not editable in the workspace body editor.");
    }
    const markdown = resource.markdown;
    if (!currentPackageProject()) parsePlanFrontMatter(markdown);
    const body = currentPackageProject() ? markdown : splitPlanMarkdownBody(markdown).body;
    return {
        ...resource,
        body,
        markdown,
        bodyHash: await hashPlanBody(body),
    };
}

async function findLocalPlanChildren(cwd: string, parentPlan: string): Promise<Array<PlanListEntry>> {
    return await readLocalHomeStore(
        cwd,
        () => findLocalPlanChildrenInProject(cwd, parentPlan),
        () => [],
    );
}

async function findLocalPlanChildrenInProject(cwd: string, parentPlan: string): Promise<Array<PlanListEntry>> {
    const packageSelection = currentPackageProject();
    if (packageSelection) {
        const parent = await selectedPackage(parentPlan);
        const catalog = await listPlanPackages(packageSelection);
        if (catalog.issues.length) throw new Error(catalog.issues[0].message);
        return (
            await Promise.all(
                catalog.packages
                    .filter((p) => p.metadata.parentPlanId === parent.metadata.planId)
                    .map(async (p) => ({ name: p.metadata.name, ...(await loadPackageWorkflowPlan(p.metadata.name)) })),
            )
        ).sort(compareChildPlansByOrder);
    }
    const { name } = canonicalizeStoredPlanName(parentPlan);
    const plans = await listPlansWithTargetChildren(cwd, name);
    return plans.filter((plan) => plan.attrs.parentPlan === name).sort(compareChildPlansByOrder);
}

async function resolveLocalPlan(cwd: string, arg: string): Promise<ResolvedCheckoutPlan> {
    return await readLocalHomeStore(
        cwd,
        () => resolveLocalPlanInProject(cwd, arg),
        () => {
            throw new Error(`Plan not found: ${arg}. Import an external Plan explicitly first.`);
        },
    );
}

async function resolveLocalPlanInProject(cwd: string, arg: string): Promise<ResolvedCheckoutPlan> {
    if (currentPackageProject()) return { ...(await loadPackageWorkflowPlan(arg)), planName: arg };
    try {
        const plan = await loadLocalPlan(cwd, arg);
        if (plan) {
            const { name } = canonicalizeStoredPlanName(arg);
            return { ...plan, planName: name };
        }
    } catch (error) {
        if (error instanceof ProjectRuntimeEntryRefusedError) throw error;
        // Not a valid stored plan name. Fall through to external path handling.
    }

    const isPath = arg.includes("/") || arg.includes("\\") || arg.endsWith(".md");

    if (isPath) {
        const absPath = resolve(cwd, arg);
        const projectRelative = relative(cwd, absPath).replaceAll("\\", "/");
        if (projectRelative === "plans" || projectRelative.startsWith("plans/")) {
            throw new Error(
                `Legacy Plan path is not supported: ${projectRelative}. RunWield reads Plans only from ${PLANS_DIR_NAME}/.`,
            );
        }
        const plan = await checkoutPlanDocumentFiles.readExternal(absPath);
        const planName = basename(absPath, ".md");
        return { ...plan, planName };
    }

    throw new Error(`Plan not found: ${arg}. Use '${CLI_BIN} plans' to list available plans.`);
}

async function readSiblingDependencies(
    cwd: string,
    parentPlan: string,
    dependencies: PlanDependencyInput,
): Promise<PlanDependencyState[]> {
    const { name: parentPlanName } = canonicalizeStoredPlanName(parentPlan);
    if (hasRetainedCheckoutSource(cwd)) {
        const family = await checkoutEpicBranches.inspectRetainedFamily(cwd, parentPlanName);
        if (family) {
            if (family.targetConflict) throw new PlanAccessMismatchError(family.targetConflict);
            if (family.targetOwned === false && !family.targetEpicMissing) {
                throw new PlanAccessMismatchError(
                    `The target branch has a different or unverified Epic at ${parentPlanName}.`,
                );
            }
            return resolveSiblingChildPlanDependencyStates(parentPlanName, dependencies, family.children);
        }
    }
    const siblings = await findLocalPlanChildren(cwd, parentPlanName);
    return resolveSiblingChildPlanDependencyStates(parentPlanName, dependencies, siblings);
}

async function planDocumentReference(cwd: string, reference: string): Promise<string> {
    const { name } = canonicalizeStoredPlanName(reference);
    const owner = inspectLocalHomeStore(cwd);
    if (owner.kind === "empty") return name;
    if (owner.kind !== "local") return storedCheckoutPlanPath(cwd, name);
    const catalog = await listPlanPackages(owner.identity, true);
    const plan = catalog.packages.find((entry) => entry.metadata.name === name || entry.metadata.planId === reference);
    return plan
        ? join(plan.path, "context.md")
        : join(
              projects.home.personalRoot(owner.identity),
              "projects",
              owner.identity.projectId,
              "plans",
              name,
              "context.md",
          );
}

async function listSelectable(cwd: string, scope: "all" | "canonical" = "all") {
    const retained = hasRetainedCheckoutSource(cwd);
    if (retained && scope === "canonical") return [];
    const projectId = retained ? undefined : checkoutPlanIdentity(cwd)?.projectId;
    if (!retained && !projectId) return [];
    return (await listSaved(cwd)).map(({ name, path, attrs }) => ({
        name,
        path,
        attrs,
        planId: attrs.planId,
        projectId,
    }));
}

async function readMenuDocument(cwd: string, entry: PlanMenuEntry) {
    const owner = inspectLocalHomeStore(cwd);
    if (owner.kind !== "local") throw new Error("No saved Plan store for this Project.");
    const plan = await readPlanPackage(owner.identity, { name: entry.name, planId: entry.attrs.planId });
    if (plan.kind !== "loaded") throw new Error(plan.message);
    if (plan.metadata.archive && !plan.metadata.archive.restoredAt)
        throw new Error(`This Plan is archived: ${entry.name}`);
    const document = packageDocumentContent(plan, "context.md");
    if (!document) throw new Error(`Plan document not found: ${entry.name}`);
    const { body, revision } = document;
    const attrs = entry.attrs;
    return {
        planName: entry.name,
        path: join(plan.path, "context.md"),
        body,
        markdown: mergeFrontMatterText(body, attrs),
        attrs,
        revision,
    };
}

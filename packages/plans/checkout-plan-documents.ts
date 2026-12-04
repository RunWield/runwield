import { basename, join, relative, resolve } from "node:path";
import type { FrontMatterValue } from "@runwield/parsing/front-matter";
import { CLI_BIN } from "@runwield/resources/cli-name";
import { ProjectRuntimeEntryRefusedError, withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import {
    findPlanById as findLocalPlanById,
    listLocalArchivedPlans,
    listLocalPlanDocuments,
    listPlans as listLocalPlans,
    listPlansWithTargetChildren,
    listPlanResources as listLocalPlanResources,
    readLocalArchivedPlan,
    readPlanResourceCatalog as readLocalResourceCatalog,
} from "./project-plan-catalog.ts";
import { listRetainedWorkflowPlansById } from "./active-plan-catalog.ts";
import type {
    ArchivedPlanDocument,
    ArchivedPlanEntry,
    LoadedPlan,
    PlanListEntry,
    PlanResource,
    ReadPlanResourceCatalogResult,
} from "./project-plan-catalog.ts";
import { loadPlan as loadLocalPlan, storedCheckoutPlanPath } from "./checkout-plan-read.ts";
import {
    canonicalizeStoredPlanName,
    compareChildPlansByOrder,
    hashPlanBody,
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
import {
    listManagedArchives,
    listManagedPlans,
    readManagedArchive,
    readManagedResourceCatalog,
} from "./managed-plan-catalog.ts";
import { readManagedPlan, readManagedPlanResource } from "./managed-plan-client.ts";
import { readManagedPlanBody } from "./managed-plan-documents.ts";
import { selectManagedPlan } from "./managed-plan-review.ts";
import { managedPlanStoreActive, managedRetainedExecutionActive } from "./managed-project-connection.ts";
import { listPlanPackages, packageDocumentContent, readPlanPackage } from "./package-storage.ts";
import { projectPlanFiles } from "./project-plan-files.ts";
import { checkoutPlanDocumentFiles } from "./checkout-plan-document-files.ts";
import { bindCheckoutPlanRead, readWorkflowPlanStrict } from "./project-plan-read-access.ts";
import { checkoutPlanIdentity } from "./project-store-binding.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";
import { hasRetainedCheckoutSource } from "./retained-checkout.ts";
import { resolveRetainedPlanLocation } from "./retained-plan-location.ts";
import { PlanAccessMismatchError, PlanNotFoundError } from "./store-errors.ts";
import { stripSequencePrefix } from "./store-format.ts";
import type { PlanFrontMatter } from "./document.ts";
import type { ProjectId, ProjectIdentity } from "@runwield/projects";
import type { ProjectPlanReadAvailability as PlanReadAvailability } from "./store.ts";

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
    /** Read one active document by name. Managed references also accept a durable ID or an admitted saved path. */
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
    /** Read an active local resource by ID. The managed owner can also return archived resources. */
    byId(id: string): Promise<PlanResource>;
    /** Read body, revision and body hash by ID. The local lookup uses active resources. Managed results can include archived prose. */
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
    const list = (cwd: string) => (managedPlanStoreActive() ? listManagedPlans(cwd) : listLocalPlans(cwd));
    const evidence = (cwd: string, id: string) =>
        managedPlanStoreActive() ? readManagedPlanResource(cwd, id) : findLocalPlanEvidenceById(cwd, id);
    const catalog = (cwd: string) =>
        managedPlanStoreActive() ? readManagedResourceCatalog(cwd) : readLocalResourceCatalog(cwd);
    return {
        load: (reference) =>
            read((cwd) => (managedPlanStoreActive() ? readManagedPlan(cwd, reference) : loadLocalPlan(cwd, reference))),
        strict: (name) => read((cwd) => readWorkflowPlanStrict(cwd, name)),
        list: () => read(list),
        listSaved: () => read((cwd) => listSaved(cwd)),
        selectable: (scope) => read((cwd) => listSelectable(cwd, scope)),
        saved: (reference) =>
            read(async (cwd) => {
                if (managedPlanStoreActive()) return await readManagedPlan(cwd, reference);
                const selected = (await listLocalPlanDocuments(cwd)).find(
                    (plan) => plan.name === reference || plan.attrs.planId === reference || plan.path === reference,
                );
                return selected ? await loadLocalPlan(cwd, selected.name) : null;
            }),
        menu: (entry) => read((cwd) => readMenuDocument(cwd, entry)),
        evidenceById: (id) => read((cwd) => evidence(cwd, id)),
        actionSourceById: (id) =>
            read(async (cwd) => {
                if (managedPlanStoreActive()) return { plan: await evidence(cwd, id) };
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
        byId: (id) => read((cwd) => (managedPlanStoreActive() ? evidence(cwd, id) : findLocalPlanById(cwd, id))),
        bodyById: (id) =>
            read((cwd) => (managedPlanStoreActive() ? readManagedPlanBody(cwd, id) : readLocalPlanBody(cwd, id))),
        catalog: () => read(catalog),
        resources: () =>
            read(async (cwd) => {
                if (!managedPlanStoreActive()) return await listLocalPlanResources(cwd);
                const { diagnostics, resources } = await catalog(cwd);
                if (diagnostics.length) throw new Error(diagnostics[0].message);
                return resources;
            }),
        resolve: (reference) =>
            read(async (cwd) => {
                if (!managedPlanStoreActive()) return await resolveLocalPlan(cwd, reference);
                const selected = await selectManagedPlan(cwd, reference);
                const plan = await readManagedPlan(cwd, selected.planId);
                if (!plan) throw new Error(`Plan not found: ${reference}`);
                return { ...plan, planName: selected.planName };
            }),
        children: (parent) =>
            read(async (cwd) => {
                if (!managedPlanStoreActive()) return await findLocalPlanChildren(cwd, parent);
                const { planName, planId } = await selectManagedPlan(cwd, parent);
                return managedChildren(await listManagedPlans(cwd), planName, planId);
            }),
        archives: () =>
            read((cwd) => (managedPlanStoreActive() ? listManagedArchives(cwd) : listLocalArchivedPlans(cwd))),
        archived: (reference, byId = false) =>
            read((cwd) =>
                managedPlanStoreActive()
                    ? readManagedArchive(cwd, reference, byId)
                    : readLocalArchivedPlan(cwd, reference, byId),
            ),
        reference: (reference) => read((cwd) => planDocumentReference(cwd, reference)),
        siblingDependencies: (parent, dependencies) =>
            read((cwd) => readSiblingDependencies(cwd, parent, dependencies)),
    };
}

function listSaved(cwd: string) {
    return managedPlanStoreActive() ? listManagedPlans(cwd, true) : listLocalPlanDocuments(cwd);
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

function managedChildren(plans: PlanListEntry[], parentName: string, parentId?: string): PlanListEntry[] {
    return plans.filter(
        ({ attrs }) => attrs.parentPlan === parentName || (parentId !== undefined && attrs.parentPlan === parentId),
    );
}

async function readSiblingDependencies(
    cwd: string,
    parentPlan: string,
    dependencies: PlanDependencyInput,
): Promise<PlanDependencyState[]> {
    const { name: parentPlanName } = canonicalizeStoredPlanName(parentPlan);
    if (!managedPlanStoreActive()) {
        const siblings = await findLocalPlanChildren(cwd, parentPlanName);
        return resolveSiblingChildPlanDependencyStates(parentPlanName, dependencies, siblings);
    }
    // Resolve the family from one passive catalog response from the laptop owner.
    const catalog = await listManagedPlans(cwd);
    const parent =
        catalog.find(({ name }) => name === parentPlanName) ?? catalog.find(({ attrs }) => attrs.planId === parentPlan);
    const siblings = parent ? managedChildren(catalog, parent.name, parent.attrs.planId) : [];
    return resolveSiblingChildPlanDependencyStates(parent?.name ?? parentPlanName, dependencies, siblings);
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
              owner.identity.executionAccountHome,
              ".wld",
              "projects",
              owner.identity.projectId,
              "plans",
              name,
              "context.md",
          );
}

async function listSelectable(cwd: string, scope: "all" | "canonical" = "all") {
    const retained = managedRetainedExecutionActive() || hasRetainedCheckoutSource(cwd);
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
    if (managedPlanStoreActive()) {
        const plan = await readManagedPlan(cwd, entry.attrs.planId || entry.name);
        if (!plan) throw new Error(`Plan not found: ${entry.name}`);
        return { ...plan, planName: entry.name };
    }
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

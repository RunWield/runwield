import { bindProjectPlanArtifacts } from "./project-plan-artifacts.ts";
import { readActiveProjectPlan, readProjectPlanDisplayCatalog } from "./active-plan-catalog.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { projects, type ProjectId, type ProjectIdentity, type ProjectStoreIdentity } from "@runwield/projects";
import { enter } from "@runwield/project-runtime";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { remoteProjectOwner } from "@runwield/resources/personal";
import { isPlanId, normalizePlanId } from "@runwield/plan-storage-format";
import { assertSharedPlanWriteAllowed } from "./collaboration-lock.ts";
import type { PlanFrontMatter, PlanFrontMatterInput } from "./document.ts";
import {
    canonicalizeStoredPlanName,
    hashPlanBody,
    type PlanId,
    injectFrontMatter,
    normalizeCollaborationFrontMatter,
    parsePlanFrontMatter,
    type CollaborationFrontMatter,
} from "./format.ts";
import {
    operationDigest,
    operationHash,
    planOperationReceiptDirectory,
    readPlanAuthoringDocument,
    retainPlanAuthoringDocument,
    runReceiptedPlanAuthoring,
    type OperationOutcome,
} from "./operation-receipts.ts";
import { bindProjectPlanHistory } from "./local-history.ts";
import { inspectLocalHomeStore } from "./local-plan-owner.ts";
import { authorManagedPlan, createManagedPlanDocument, reviseManagedPlanDocument } from "./managed-plan-authoring.ts";
import { readManagedResourceCatalog } from "./managed-plan-catalog.ts";
import { readManagedActivePlanDocument } from "./managed-plan-client.ts";
import { readManagedPlanBody, saveManagedPlanBody } from "./managed-plan-documents.ts";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import { packageDocumentText } from "./package-data.ts";
import {
    authoredPlanPackage,
    commitPlanPackageBatch,
    commitPulledPlanPackage,
    listPlanPackages,
    packageDefinitionStrings,
    packageWorkflowRevision,
    preservePlanDefinitionOrder,
    readPlanPackage,
    resolvePlanPackageReference,
    withPlanPackageCatalogDiscovery,
    withPlanPackageLocks,
    type PackageDefinition,
    type PlanPackageBatchWrite,
} from "./package-storage.ts";
import { readProjectArchivedPlan } from "./project-plan-catalog.ts";
import { projectPlanDocuments } from "./project-plan-documents.ts";
import { projectPlanCatalogFields, projectPlanDocumentFields, projectPlanFiles } from "./project-plan-files.ts";
import type {
    LegacyManagedPlanAuthoring,
    ManagedPlanCreation,
    ManagedPlanRevision,
    ProjectStoreBinding,
} from "./project-store-wire.ts";
import { bindProjectPlanStoreCollections } from "./project-store-collections.ts";
import { currentPackageProject, withPackageProject } from "./project-workflow-scope.ts";
import { hasRetainedCheckoutSource } from "./retained-checkout.ts";
import { PlanNotFoundError, StalePlanBodyError, StalePlanWriteError } from "./store-errors.ts";
import type {
    CreateProjectPlan,
    EditProjectPlanBody,
    PlanAuthoringDefinition,
    PlanAuthoringInput,
    ProjectPlanDocument,
    ProjectPlanStoreOptions,
    ProjectPlanStore,
    ReviseProjectPlan,
} from "./store.ts";
import type { PackageDocuments } from "./history.ts";

interface CanonicalPlanWriteOptions {
    authoredPlanId?: string;
    definition?: PlanAuthoringDefinition;
    expectedRevision?: string;
    validationMarkdown?: string;
    pulledCollaboration?: CollaborationFrontMatter;
}

/** Trusted local adapters can still save legacy Markdown and front-matter fields to the canonical package. */
interface CanonicalPlanWrite {
    name: string;
    markdown: string;
    overrides: PlanFrontMatterInput;
    options: CanonicalPlanWriteOptions;
}

interface CanonicalPlanAuthoringWrite extends CanonicalPlanWrite {
    options: CanonicalPlanWriteOptions & { definition: PlanAuthoringDefinition };
}

interface CanonicalPlanWriteResult {
    contextPath: string;
    revision: string;
}

interface CanonicalPlanAuthoringResult extends CanonicalPlanWriteResult {
    document: ProjectPlanDocument;
}

type ManagedPlanCreateRequest = ManagedPlanCreation | LegacyManagedPlanAuthoring;
type ManagedPlanReviseRequest = ManagedPlanRevision | LegacyManagedPlanAuthoring;

interface ManagedPlanAuthoringFiles {
    /** Reserve a fresh Plan ID once or use the ID in an authenticated historical creation request. */
    createPlan(request: ManagedPlanCreateRequest): Promise<OperationOutcome>;
    /** Write the existing Plan at the expected revision or return its original completed outcome. */
    revisePlan(request: ManagedPlanReviseRequest): Promise<OperationOutcome>;
    readResult(operationId: string, planId: string, revision: string): ProjectPlanDocument | undefined;
}

/** Project authored front matter into the canonical Plan definition used by family writes. */
export function authoredPackageDefinition(attrs: PlanFrontMatter, status: string = attrs.status): PackageDefinition {
    const definition: PackageDefinition = {
        classification: attrs.classification === "PROJECT" ? "PROJECT" : "PLANNED_CHANGE",
        status,
    };
    for (const key of [
        ...packageDefinitionStrings,
        "affectedPaths",
        "order",
        "frontend",
        "devServerHmr",
        "tickets",
        "supersedes",
        "planDeviations",
    ]) {
        const value = attrs[key as keyof PlanFrontMatter];
        if (value !== undefined && value !== null) Object.assign(definition, { [key]: value });
    }
    return definition;
}

/** Validate typed authoring before the caller prepares any checkout for the write. */
function canonicalPlanAuthoring(input: PlanAuthoringInput, authoredPlanId?: string): CanonicalPlanAuthoringWrite {
    if (
        /^\ufeff?---\s*\r?\n/.test(input.contextMarkdown) ||
        (input.validationMarkdown && /^\ufeff?---\s*\r?\n/.test(input.validationMarkdown))
    )
        throw new Error("Live Plan documents contain Markdown only. Supply definition facts through the tool fields.");
    const definition = input.definition || {};
    const allowedDefinitionFields = new Set<string>([
        "classification",
        "type",
        "summary",
        "title",
        "tickets",
        "supersedes",
        "workKind",
        "complexity",
        "affectedPaths",
        "executionAgent",
        "collaborationRecommendation",
        "targetBranch",
        "order",
        "frontend",
        "devServerCommand",
        "devServerUrl",
        "devServerHmr",
    ]);
    for (const field of Object.keys(definition))
        if (!allowedDefinitionFields.has(field))
            throw new Error(`Plan authoring cannot change protected field: ${field}`);
    return {
        name: input.planName,
        markdown: input.contextMarkdown,
        overrides: {
            ...definition,
            status: "draft",
            parentPlan: input.parentPlan,
            dependencies: input.dependencies,
        },
        options: {
            expectedRevision: input.expectedRevision,
            validationMarkdown: input.validationMarkdown,
            definition,
            authoredPlanId,
        },
    };
}

/** Commit definition, prose, and review state together under the canonical package locks. */
function saveCanonicalPlan(
    identity: ProjectStoreIdentity,
    request: CanonicalPlanAuthoringWrite,
): Promise<CanonicalPlanAuthoringResult>;
function saveCanonicalPlan(
    identity: ProjectStoreIdentity,
    request: CanonicalPlanWrite,
): Promise<CanonicalPlanWriteResult>;
async function saveCanonicalPlan(
    identity: ProjectStoreIdentity,
    { name, markdown, overrides, options }: CanonicalPlanWrite,
): Promise<CanonicalPlanWriteResult> {
    const files = projectPlanFiles.forOwner(identity);
    return await withPlanPackageCatalogDiscovery(identity, async () => {
        const parsed = parsePlanFrontMatter(injectFrontMatter(markdown, overrides));
        const catalog = await listPlanPackages(identity, true);
        if (catalog.issues.length) throw new Error(catalog.issues[0].message);
        const existing = catalog.packages.find((plan) => plan.metadata.name === name);
        if (!existing && options.expectedRevision !== undefined)
            throw new StalePlanWriteError(options.expectedRevision, "missing");
        const planId = existing?.metadata.planId || options.authoredPlanId || parsed.attrs.planId || randomUUID();
        if (existing && options.pulledCollaboration) throw new Error(`Plan already exists: ${name}`);
        if (existing && options.authoredPlanId && options.expectedRevision === undefined)
            throw new StalePlanWriteError("absent", packageWorkflowRevision(existing));
        if (options.authoredPlanId && options.authoredPlanId !== planId) throw new Error("Authoring identity changed.");
        return await withPlanPackageLocks(identity, [planId], async () => {
            const current = existing ? await readPlanPackage(identity, { planId }) : null;
            if (current && current.kind !== "loaded") throw new Error(current.message);
            if (current) {
                if (current.metadata.archive && !current.metadata.archive.restoredAt)
                    throw new Error("This Plan package is archived.");
                assertSharedPlanWriteAllowed(await files.readController(current));
                const revision = packageWorkflowRevision(current);
                if (options.expectedRevision !== revision)
                    throw new StalePlanWriteError(options.expectedRevision || "required", revision);
            }
            const definition =
                options.definition && current
                    ? { ...current.metadata.definition }
                    : authoredPackageDefinition(parsed.attrs, current?.metadata.definition.status);
            if (options.definition) {
                for (const [key, value] of Object.entries(options.definition)) {
                    if (value !== undefined) Object.assign(definition, { [key]: value });
                }
            }
            const parentReference =
                parsed.attrs.parentPlan ??
                (options.definition && current
                    ? catalog.packages.find((plan) => plan.metadata.planId === current.metadata.parentPlanId)?.metadata
                          .name
                    : undefined);
            const related = (reference: string) =>
                resolvePlanPackageReference(catalog.packages, reference, parentReference);
            const parentPlanId =
                overrides.parentPlan === undefined && options.definition && current
                    ? current.metadata.parentPlanId
                    : parsed.attrs.parentPlan
                      ? related(parsed.attrs.parentPlan)
                      : null;
            const dependencyPlanIds =
                overrides.dependencies === undefined && options.definition && current
                    ? current.metadata.dependencyPlanIds
                    : (parsed.attrs.dependencies || []).map(related);
            const documents: PackageDocuments = current
                ? packageDocumentText(current.documents)
                : {
                      "context.md": "",
                      "validation.md": "# Validation\n\nSee the Verification Plan in [context.md](context.md).\n",
                  };
            const nextValidation = options.validationMarkdown ?? documents["validation.md"];
            const review =
                current &&
                (await files.prepareReviewInvalidation(current, {
                    kind: "edit",
                    definition: { definition, parentPlanId, dependencyPlanIds },
                    documents: [
                        { previous: documents["context.md"], next: parsed.body },
                        { previous: documents["validation.md"], next: nextValidation },
                    ],
                }));
            const nextDefinition = review ? { ...definition, status: review.definition.status } : definition;
            const write: PlanPackageBatchWrite = {
                before: current ? { metadata: current.metadata, documents } : null,
                metadata: {
                    ...(current?.metadata || {
                        version: 1,
                        createdAt: new Date().toISOString(),
                        controller: normalizeCollaborationFrontMatter(options.pulledCollaboration),
                        references: { sessionIds: [] },
                        archive: null,
                    }),
                    name,
                    planId,
                    revision: (current?.metadata.revision || 0) + 1,
                    ...review,
                    definition: current
                        ? preservePlanDefinitionOrder(current.metadata.definition, nextDefinition)
                        : nextDefinition,
                    parentPlanId,
                    dependencyPlanIds,
                },
                documents: {
                    ...documents,
                    "context.md": parsed.body,
                    "validation.md": nextValidation,
                },
            };
            const authored = options.definition && authoredPlanPackage(identity, write);
            const document = authored && (await files.projectAuthoredDocument(authored));
            if (document) retainPlanAuthoringDocument(document);
            if (options.pulledCollaboration) await commitPulledPlanPackage(identity, write);
            else await commitPlanPackageBatch(identity, [write]);
            if (authored && document)
                return { contextPath: join(authored.path, "context.md"), revision: document.revision, document };
            const saved = await readPlanPackage(identity, { planId });
            if (saved.kind !== "loaded") throw new Error(saved.message);
            return { contextPath: join(saved.path, "context.md"), revision: packageWorkflowRevision(saved) };
        });
    });
}

/** Prepare the local owner before writing canonical Markdown and definition fields. */
async function prepareLocalPlanAuthoring(cwd: string): Promise<ProjectStoreIdentity | null> {
    if (remoteProjectOwner()?.kind === "managed-remote" || hasRetainedCheckoutSource(cwd)) return null;
    if (!projects.home.current()) {
        const bound = currentPackageProject();
        // Checkout evidence can outlive its home registration. Explicit authoring can restore that binding.
        if (
            bound &&
            !projects.home.isOwner(bound) &&
            bound.checkoutRoot === cwd &&
            projects.checkout.historicalRoots(bound)[0] === cwd
        )
            await enter(bound);
        else await enterProjectRuntime(cwd);
    }
    const store = inspectLocalHomeStore(cwd);
    if (store.kind !== "local") throw new Error("Local Plan authoring requires an admitted Project.");
    return store.identity;
}

async function authorPackagePlan(
    cwd: string,
    input: PlanAuthoringInput,
    planId?: string,
): Promise<ProjectPlanDocument> {
    const request = canonicalPlanAuthoring(input, planId);
    const identity = await prepareLocalPlanAuthoring(cwd);
    if (!identity) throw new Error("This launch owner does not support local package authoring.");
    return await withPackageProject(cwd, identity, async () => (await saveCanonicalPlan(identity, request)).document);
}

/** Agent authoring by name keeps the owner's existing revision and return contract. */
export async function authorCheckoutPlan(cwd: string, input: PlanAuthoringInput): Promise<void> {
    if (managedPlanStoreActive()) return await authorManagedPlan(cwd, input);
    await authorPackagePlan(cwd, input);
}

async function saveLocalHomePlan(cwd: string, request: CanonicalPlanWrite): Promise<string | null> {
    const identity = await prepareLocalPlanAuthoring(cwd);
    if (!identity) return null;
    return await withPackageProject(
        cwd,
        identity,
        async () => (await saveCanonicalPlan(identity, request)).contextPath,
    );
}

/** A nullable result leaves the retained checkout's legacy write to its existing adapter. */
export function saveLocalPlan(
    cwd: string,
    name: string,
    markdown: string,
    overrides: PlanFrontMatterInput,
    options: Pick<CanonicalPlanWriteOptions, "expectedRevision">,
): Promise<string | null> {
    return saveLocalHomePlan(cwd, { name, markdown, overrides, options });
}

/** Store a new shared Plan and its collaboration lock as one canonical write. */
export function saveLocalPulledPlan(
    cwd: string,
    name: string,
    body: string,
    attrs: PlanFrontMatterInput,
): Promise<string | null> {
    const planId = normalizePlanId(attrs.planId);
    if (!planId) throw new Error("Pulled collaboration Plan requires a planId");
    return saveLocalHomePlan(cwd, {
        name,
        markdown: body,
        overrides: attrs,
        options: { authoredPlanId: planId, pulledCollaboration: normalizeCollaborationFrontMatter(attrs) },
    });
}

function requireBoundPlanId(planId: string) {
    if (!isPlanId(planId)) throw new Error("Plan access requires a durable Plan ID.");
    return planId;
}

function boundLocalPlanFiles() {
    const owner = currentPackageProject();
    if (!owner) throw new Error("Plan authoring requires an admitted Project.");
    return projectPlanFiles.forOwner(owner);
}

function boundLocalPlanDocuments() {
    const owner = currentPackageProject();
    if (!owner) throw new Error("Plan editing requires an admitted Project.");
    return projectPlanDocuments.forOwner(owner);
}

/** Bind Plan authoring, document editing, Work Records, and publication copies to the same admitted owner. */
export function bindProjectPlanStoreOperations(projectId: ProjectId, options: ProjectPlanStoreOptions) {
    const binding = bindProjectPlanStoreCollections(projectId, options);
    const { run } = binding;
    function create(input: CreateProjectPlan): Promise<ProjectPlanDocument> {
        return run((cwd) =>
            managedPlanStoreActive()
                ? createManagedPlanDocument(cwd, input)
                : authorPackagePlan(cwd, { ...input, expectedRevision: undefined }, randomUUID()),
        );
    }

    function revise(id: string, input: ReviseProjectPlan): Promise<ProjectPlanDocument> {
        return run(async (cwd) => {
            const planId = requireBoundPlanId(id);
            const { expectedRevision } = input;
            if (!expectedRevision) throw new Error("Plan mutation requires an expected revision.");
            if (managedPlanStoreActive()) return await reviseManagedPlanDocument(cwd, planId, input);
            const current = await boundLocalPlanFiles().read(planId);
            if (expectedRevision !== current.revision)
                throw new StalePlanWriteError(expectedRevision, current.revision);
            return await authorPackagePlan(cwd, { ...input, planName: current.name }, planId);
        });
    }

    function editBody(id: string, { body, expectedRevision }: EditProjectPlanBody): Promise<ProjectPlanDocument> {
        return run(async (cwd) => {
            const planId = requireBoundPlanId(id);
            if (!expectedRevision) throw new Error("Plan mutation requires an expected revision.");
            if (!managedPlanStoreActive())
                return (await boundLocalPlanDocuments().editBody(planId, { body, expectedRevision })).plan;
            await readManagedActivePlanDocument(cwd, planId);
            const current = await readManagedPlanBody(cwd, planId);
            if (expectedRevision !== current.revision)
                throw new StalePlanWriteError(expectedRevision, current.revision);
            const saved = await saveManagedPlanBody(cwd, planId, body, current.bodyHash, expectedRevision);
            if (saved.planId !== planId) throw new PlanNotFoundError(planId);
            return { ...projectPlanDocumentFields(saved), planId };
        });
    }

    function editBodyWithHash(
        planId: PlanId,
        input: EditProjectPlanBody,
        expectedBodyHash: string,
    ): Promise<ProjectPlanDocument> {
        return run(async (cwd) => {
            if (!managedPlanStoreActive())
                return (await boundLocalPlanDocuments().editBody(planId, input, expectedBodyHash)).plan;
            const current = await readManagedActivePlanDocument(cwd, planId);
            if (input.expectedRevision !== current.revision)
                throw new StalePlanWriteError(input.expectedRevision, current.revision);
            const actual = await hashPlanBody(current.body);
            if (actual !== expectedBodyHash) throw new StalePlanBodyError(expectedBodyHash, actual);
            return await editBody(planId, input);
        });
    }

    async function resolveAuthoredPlan(
        reference: string,
        expectedPlanId?: string,
    ): Promise<ProjectPlanDocument | undefined> {
        const { name } = canonicalizeStoredPlanName(reference);
        const planId = expectedPlanId === undefined ? undefined : requireBoundPlanId(expectedPlanId);
        return await run(async (cwd) => {
            const managed = managedPlanStoreActive();
            if (planId !== undefined) {
                const plan = managed
                    ? await readManagedActivePlanDocument(cwd, planId)
                    : await boundLocalPlanFiles().read(planId);
                if (plan.name !== name) throw new Error("The bound Plan identity changed.");
                return plan;
            }
            const catalog = managed
                ? projectPlanCatalogFields(await readManagedResourceCatalog(cwd), cwd)
                : await boundLocalPlanFiles().list();
            const entry = catalog.resources.find((plan) => plan.name === name);
            return entry?.planId ? { ...entry, planId: entry.planId } : undefined;
        }, "read");
    }

    async function author(input: PlanAuthoringInput, expectedPlanId?: string): Promise<ProjectPlanDocument> {
        const { planName: reference, expectedRevision, ...draft } = input;
        if (expectedRevision === undefined && expectedPlanId === undefined)
            return await create({ ...draft, planName: canonicalizeStoredPlanName(reference).name });
        const current = await resolveAuthoredPlan(reference, expectedPlanId);
        if (!current) throw new StalePlanWriteError(expectedRevision || "required", "missing");
        if (!expectedRevision) throw new StalePlanWriteError("required", current.revision);
        return await revise(current.planId, { ...draft, expectedRevision });
    }

    const { history, resolveHistoryPlan } = bindProjectPlanHistory(run);
    const store: ProjectPlanStore = {
        projectId,
        artifacts: bindProjectPlanArtifacts(run),
        history,
        workRecords: binding.workRecords,
        publicationCopies: binding.publicationCopies,
        list: () => run(readProjectPlanDisplayCatalog, "read"),
        read: (id) => run((cwd) => readActiveProjectPlan(cwd, requireBoundPlanId(id)), "read"),
        readArchived: (id) => run((cwd) => readProjectArchivedPlan(cwd, requireBoundPlanId(id)), "read"),
        create,
        revise,
        editBody,
    };
    return { store, run, resolveHistoryPlan, editBodyWithHash, resolveAuthoredPlan, author };
}

function assertCheckoutRegistration(owner: ProjectIdentity, registrationPath: string): void {
    const inspected = projects.checkout.inspect(registrationPath);
    if (
        inspected.kind !== "existing" ||
        inspected.identity.projectId !== owner.projectId ||
        inspected.identity.repositoryId !== owner.repositoryId ||
        inspected.identity.checkoutId !== owner.checkoutId ||
        inspected.identity.checkoutRoot !== owner.checkoutRoot ||
        inspected.identity.personalOwner.kind !== owner.personalOwner.kind ||
        inspected.identity.personalOwner.identity !== owner.personalOwner.identity ||
        inspected.identity.executionAccountHome !== owner.executionAccountHome
    )
        throw new Error("Project store authority changed.");
}

async function prepareManagedAuthoring(owner: ProjectStoreIdentity, registrationPath: string): Promise<void> {
    if (remoteProjectOwner()?.kind === "managed-remote" || hasRetainedCheckoutSource(registrationPath))
        throw new Error("This launch owner does not support local package authoring.");
    if (projects.home.isOwner(owner)) return;
    // The host's original path can change while the writer is waiting for the catalog lock.
    assertCheckoutRegistration(owner, registrationPath);
    // An admitted checkout can still need its home registration restored before writing.
    if (owner.checkoutRoot === registrationPath && projects.checkout.historicalRoots(owner)[0] === registrationPath)
        await enter(owner);
    else await enterProjectRuntime(registrationPath);
    assertCheckoutRegistration(owner, registrationPath);
}

/** Retain the trusted host registration path separately from wire authoring requests. */
function forOwner(owner: ProjectStoreIdentity, registrationPath: string): ManagedPlanAuthoringFiles {
    const binding: ProjectStoreBinding = {
        projectId: owner.projectId,
        repositoryId: owner.repositoryId,
        ownerId: operationHash(owner.personalOwner.identity),
    };

    async function withAuthoringReceipt(
        command: ManagedPlanCreateRequest | ManagedPlanReviseRequest,
        existingPlanId: string | undefined,
        write: (planId: string) => Promise<void>,
    ): Promise<OperationOutcome> {
        // Hash the original wire command. Historical commands keep the same digest and receipt files.
        return await withPlanPackageCatalogDiscovery(owner, () =>
            runReceiptedPlanAuthoring(
                planOperationReceiptDirectory(owner),
                command.operationId,
                operationDigest(JSON.stringify({ binding, command })),
                existingPlanId,
                write,
            ),
        );
    }

    async function writePlan(input: PlanAuthoringInput, planId: string): Promise<void> {
        const write = canonicalPlanAuthoring(input, planId);
        await prepareManagedAuthoring(owner, registrationPath);
        await saveCanonicalPlan(owner, write);
    }

    return {
        readResult(operationId, planId, revision) {
            return readPlanAuthoringDocument(planOperationReceiptDirectory(owner), operationId, planId, revision);
        },
        async createPlan(request) {
            if (request.kind === "author-plan" && request.input.expectedRevision !== undefined)
                throw new Error("Historical creation cannot carry an expected revision.");
            const planId = request.kind === "author-plan" ? request.planId : undefined;
            return await withAuthoringReceipt(request, planId, (chosenPlanId) =>
                writePlan({ ...request.input, expectedRevision: undefined }, chosenPlanId),
            );
        },
        async revisePlan(request) {
            if (request.kind === "author-plan" && request.input.expectedRevision === undefined)
                throw new Error("Historical revision requires an expected revision.");
            return await withAuthoringReceipt(request, request.planId, async (planId) => {
                // Historical requests retain their saved name as well as the Plan ID.
                if (request.kind === "author-plan") return await writePlan(request.input, planId);
                const target = await readPlanPackage(owner, { planId });
                if (target.kind === "missing") throw new PlanNotFoundError(planId);
                if (target.kind !== "loaded") throw new Error(target.message);
                if (target.metadata.archive && !target.metadata.archive.restoredAt) throw new PlanNotFoundError(planId);
                return await writePlan(
                    { ...request.input, planName: target.metadata.name, expectedRevision: request.expectedRevision },
                    planId,
                );
            });
        },
    };
}

/** Canonical authoring and receipt recovery for an authenticated SSH host's admitted Project. */
export const projectPlanAuthoring = { forOwner };

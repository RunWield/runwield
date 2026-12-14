import { posix, resolve } from "node:path";
import { checkedProjectRuntimeLayout, WORKFLOW_DETAILS_PENDING } from "@runwield/project-runtime/layout";
import { withWorktreeRegistryMutation } from "@runwield/project-runtime/retained-registry";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { withCheckoutCatalogLock, withCheckoutPlanLock } from "./checkout-locks.ts";
import { readCheckoutMarkdown, writeObservedCheckoutMarkdown } from "./checkout-markdown.ts";
import {
    assertSharedPlanWriteAllowed,
    isSharedPlanLocked,
    type CollaborationWriteOptions,
} from "./collaboration-lock.ts";
import {
    decodePackageMarkdown,
    hashPlanBody,
    isEpicArtifactName,
    isEpicArtifactPlanName,
    parsePlanTextStrict,
    splitPlanMarkdownBody,
    type PlanId,
} from "./format.ts";
import { packageDocumentText, type PackageResourceRole } from "./package-data.ts";
import {
    commitPlanPackageBatch,
    listPlanPackages,
    packageDocumentContent,
    packageWorkflowRevision,
    savePlanPackageDocument,
    type LoadedPlanPackage,
    type PlanPackageBatchWrite,
} from "./package-storage.ts";
import { projectPlanDocumentFields, projectPlanFiles, type PackageReadSelection } from "./project-plan-files.ts";
import { withRetainedCheckoutSource } from "./retained-checkout.ts";
import { StalePlanBodyError, StalePlanWriteError } from "./store-errors.ts";
import type { EditProjectPlanBody, ProjectPlanDocument } from "./store.ts";
import type { PlanResource } from "./project-plan-catalog.ts";

export interface PlanDocumentView {
    planId: string;
    planName: string;
    resource: string;
    revision: string;
    metadataRevision: number;
    body: string;
    writable: boolean;
    documents: Array<{ name: string; role: PackageResourceRole }>;
}

/** The canonical context document and body hash shown in the editor. */
export interface PlanEditorDocument extends PlanDocumentView {
    bodyHash: string;
}

interface PlanEditorOptions {
    reviewOnly?: boolean;
    activeOnly?: boolean;
}

interface PlanEditorDetail {
    resource: PlanResource & { bodyHash: string };
    document: PlanEditorDocument;
    bodyEditing: boolean;
}

export interface PreparedPlanDocumentEdit {
    planId: string;
    resource: string;
    expectedRevision: string;
    body: string;
}

interface SavePlanBodyById extends CollaborationWriteOptions {
    body: string;
    expectedBodyHash: string;
    expectedRevision?: string;
}

interface WritePlanMarkdown {
    path: string;
    markdown: string;
    expectedRevision?: string;
}

function documentView(
    plan: LoadedPlanPackage,
    resource: string,
    content: Pick<PlanDocumentView, "body" | "revision">,
    writable: boolean,
): PlanDocumentView {
    return {
        ...content,
        planId: plan.metadata.planId,
        planName: plan.metadata.name,
        resource,
        metadataRevision: plan.metadata.revision,
        writable,
        documents: plan.documents.map(({ name, role }) => ({ name, role })),
    };
}

/** Canonical document operations for an admitted personal Project owner. */
function forOwner(owner: ProjectStoreIdentity) {
    const files = projectPlanFiles.forOwner(owner);

    /** Save an edit against the exact context shown by a retained review. Storage checks stay with the owner. */
    async function saveReviewedPlanDocument(
        planName: string,
        before: string,
        after: string,
        selection?: PackageReadSelection,
    ): Promise<void> {
        await files.withFamilyLocks(
            [planName],
            async () => {
                const plan = await files.select(planName, selection);
                if (plan.metadata.archive && !plan.metadata.archive.restoredAt)
                    throw new Error("This Plan package is archived.");
                assertSharedPlanWriteAllowed(await files.readController(plan));
                const document = plan.documents.find((entry) => entry.name === "context.md")!;
                if (new TextDecoder().decode(document.bytes) !== before)
                    throw new Error(`Plan ${planName} changed before saving review edits.`);
                if (after !== before)
                    await savePlanPackageDocument(owner, plan.metadata.planId, "context.md", document.hash, after);
            },
            selection,
        );
    }

    /** Document identity is resolved inside the admitted Project, never from a host path. */
    async function readPlanDocuments(planId: string, name = "context.md"): Promise<PlanDocumentView> {
        const plan = await files.select({ planId });
        const content = packageDocumentContent(plan, name);
        if (!content) throw new Error("Plan document not found.");
        const controller = await files.readController(plan);
        const writable =
            (!plan.metadata.archive || Boolean(plan.metadata.archive.restoredAt)) && !isSharedPlanLocked(controller);
        return documentView(plan, name, { body: content.body, revision: content.revision }, writable);
    }

    /** Validate all selected generations before publishing prose and review state together. */
    async function savePlanDocumentBatch(edits: PreparedPlanDocumentEdit[]): Promise<void> {
        if (!edits.length) throw new Error("A document batch requires an admitted Project and edits.");
        const grouped = Map.groupBy(edits, (edit) => edit.planId);
        await files.withFamilyLocks(
            [...grouped.keys()].map((planId) => ({ planId })),
            async () => {
                const writes: PlanPackageBatchWrite[] = [];
                for (const [planId, changes] of grouped) {
                    const plan = await files.select({ planId });
                    if (plan.metadata.archive && !plan.metadata.archive.restoredAt)
                        throw new Error("This Plan package is archived.");
                    assertSharedPlanWriteAllowed(await files.readController(plan));
                    const revision = packageWorkflowRevision(plan);
                    const previous = packageDocumentText(plan.documents);
                    const documents = { ...previous };
                    const changed = [];
                    const seen = new Set<string>();
                    for (const edit of changes) {
                        if (edit.expectedRevision !== revision)
                            throw new StalePlanWriteError(edit.expectedRevision, revision);
                        const doc = plan.documents.find((item) => item.name === edit.resource);
                        if (!doc || seen.has(doc.name)) throw new Error("Unknown or duplicate Plan document.");
                        if (/^\ufeff?---\s*\r?\n/.test(edit.body))
                            throw new Error("Live Plan documents must not contain YAML front matter.");
                        seen.add(doc.name);
                        changed.push({ previous: previous[doc.name]!, next: edit.body });
                        documents[doc.name] = edit.body;
                    }
                    const review = await files.prepareReviewInvalidation(plan, {
                        kind: "edit",
                        documents: changed,
                    });
                    writes.push({
                        before: { metadata: plan.metadata, documents: previous },
                        metadata: { ...plan.metadata, ...review, revision: plan.metadata.revision + 1 },
                        documents,
                    });
                }
                await commitPlanPackageBatch(owner, writes);
            },
        );
    }

    async function savePlanDocument(
        planId: string,
        name: string,
        revision: string,
        body: string,
        options: CollaborationWriteOptions = {},
    ): Promise<PlanDocumentView> {
        return await files.withFamilyLocks([{ planId }], async () => {
            const plan = await files.select({ planId });
            const document = plan.documents.find((entry) => entry.name === name);
            if (!document) throw new Error("Plan document not found.");
            const currentRevision = packageWorkflowRevision(plan);
            if (currentRevision !== revision) throw new StalePlanWriteError(revision, currentRevision);
            if (plan.metadata.archive && !plan.metadata.archive.restoredAt)
                throw new Error("This Plan package is archived.");
            const controller = await files.readController(plan);
            assertSharedPlanWriteAllowed(controller, options);
            const writable = !isSharedPlanLocked(controller);
            const previous = isEpicArtifactName(document.name)
                ? decodePackageMarkdown(document.bytes)
                : new TextDecoder().decode(document.bytes);
            if (previous === body) return documentView(plan, name, { body, revision }, writable);
            const changed = await files.prepareReviewInvalidation(plan, {
                kind: "edit",
                documents: [{ previous, next: body }],
            });
            if (!changed) {
                const saved = await savePlanPackageDocument(owner, planId, document.name, document.hash, body);
                const presentedBody = isEpicArtifactName(document.name)
                    ? saved.body
                    : saved.body.replace(/^\ufeff/, "");
                return documentView(plan, name, { body: presentedBody, revision: saved.revision }, writable);
            }
            const metadata = { ...plan.metadata, ...changed, revision: plan.metadata.revision + 1 };
            const documents = packageDocumentText(plan.documents);
            await commitPlanPackageBatch(owner, [
                {
                    before: { metadata: plan.metadata, documents },
                    metadata,
                    documents: { ...documents, [document.name]: body },
                },
            ]);
            const hash = await hashPlanBody(body);
            const bytes = new TextEncoder().encode(body);
            const committed = {
                ...plan,
                metadata,
                documents: plan.documents.map((entry) => (entry === document ? { ...entry, bytes, hash } : entry)),
            };
            const content = packageDocumentContent(committed, name)!;
            return documentView(committed, name, { body: content.body, revision: content.revision }, writable);
        });
    }

    async function saveBody(planId: string, input: SavePlanBodyById) {
        return await files.withFamilyLocks([{ planId }], async () => {
            const { retained, loaded, canonicalRevision } = await files.readDocumentWriteSource({ planId });
            assertSharedPlanWriteAllowed(loaded.attrs, input);
            if (input.expectedRevision !== loaded.revision)
                throw new StalePlanWriteError(input.expectedRevision || "required", loaded.revision);
            const actual = await hashPlanBody(loaded.body);
            if (actual !== input.expectedBodyHash) throw new StalePlanBodyError(input.expectedBodyHash, actual);
            if (retained) throw new StalePlanWriteError(loaded.revision, canonicalRevision);
            const document = await savePlanDocument(planId, "context.md", loaded.revision, input.body, input);
            const resource = await files.readResource({ planId });
            const bodyHash = await hashPlanBody(document.body);
            return {
                resource: {
                    ...resource,
                    body: document.body,
                    markdown: document.body,
                    revision: document.revision,
                    bodyHash,
                },
                document: { ...document, bodyHash },
            };
        });
    }

    /** Match the caller's observed workflow revision and body hash before writing canonical prose. */
    async function saveBodyById(planId: string, input: SavePlanBodyById) {
        return (await saveBody(planId, input)).resource;
    }

    async function editCanonicalBody(planId: PlanId, input: EditProjectPlanBody, observedBodyHash?: string) {
        const current = await files.read(planId);
        if (input.expectedRevision !== current.revision)
            throw new StalePlanWriteError(input.expectedRevision, current.revision);
        const expectedBodyHash = observedBodyHash ?? (await hashPlanBody(current.body));
        const saved = await saveBody(planId, { ...input, expectedBodyHash });
        const plan: ProjectPlanDocument = { ...projectPlanDocumentFields(saved.resource), planId };
        return { plan, document: saved.document };
    }

    /** Save the active Project editor's observed document through its current owner. */
    async function editBody(planId: PlanId, input: EditProjectPlanBody, expectedBodyHash?: string) {
        const { retained } = await files.readEditorResource(planId);
        if (!retained) return await editCanonicalBody(planId, input, expectedBodyHash);
        if (input.expectedRevision !== retained.projectRevision)
            throw new StalePlanWriteError(input.expectedRevision, retained.projectRevision);
        const checkout = retained.checkout;
        if (!checkout || projects.home.isOwner(owner))
            throw new Error("The original Plan checkout is unavailable for editing. Restore it and reopen the Plan.");

        const admittedCheckout = owner;
        async function saveCurrent() {
            projects.launch.verifyAccountHome(admittedCheckout);
            const admitted = projects.checkout.inspect(admittedCheckout.checkoutRoot, { context: admittedCheckout });
            if (
                admitted.kind !== "existing" ||
                admitted.identity.projectId !== admittedCheckout.projectId ||
                admitted.identity.repositoryId !== admittedCheckout.repositoryId ||
                admitted.identity.checkoutId !== admittedCheckout.checkoutId ||
                admitted.identity.personalOwner.identity !== admittedCheckout.personalOwner.identity
            )
                throw new Error("Project Plan authority changed.");
            const { selected, retained: current, editTarget, resource } = await files.readEditorResource(planId);
            const revision = current?.projectRevision ?? resource.revision;
            if (input.expectedRevision !== revision || !current?.checkout || !editTarget)
                throw new StalePlanWriteError(input.expectedRevision, revision);
            if (current.readAvailability.kind === "pending")
                throw new Error(current.readAvailability.message || WORKFLOW_DETAILS_PENDING);
            assertSharedPlanWriteAllowed(await files.readController(selected));
            assertSharedPlanWriteAllowed(current.attrs);
            if (expectedBodyHash !== undefined) {
                const actual = await hashPlanBody(current.body);
                if (actual !== expectedBodyHash) throw new StalePlanBodyError(expectedBodyHash, actual);
            }
            let committedRevision = current.revision;
            let committedBody = current.body;
            if (current.body !== input.body) {
                const { frontMatterBlock } = splitPlanMarkdownBody(current.markdown);
                const separator =
                    frontMatterBlock.endsWith("\n") || !input.body
                        ? ""
                        : frontMatterBlock.includes("\r\n")
                          ? "\r\n"
                          : "\n";
                const markdown = `${frontMatterBlock}${separator}${input.body}`;
                const next = await parsePlanTextStrict(markdown, current.path);
                if (next.kind === "malformed") throw next.error;
                committedRevision = await withRetainedCheckoutSource(current.checkout, async () => {
                    const read = await readCheckoutMarkdown(current.path);
                    const observed =
                        read.kind === "read" ? await parsePlanTextStrict(read.markdown, current.path) : read;
                    return await writeObservedCheckoutMarkdown(
                        current.path,
                        markdown,
                        { expectedRevision: current.revision, current: observed },
                        editTarget,
                    );
                });
                committedBody = splitPlanMarkdownBody(markdown).body;
            }
            const plan: ProjectPlanDocument = {
                ...projectPlanDocumentFields({
                    ...resource,
                    body: committedBody,
                    projectRevision: editTarget.projectRevisionFor(committedRevision),
                }),
                planId,
            };
            return {
                plan,
                document: {
                    planId,
                    planName: plan.name,
                    resource: "context.md",
                    body: plan.body,
                    bodyHash: await hashPlanBody(plan.body),
                    revision: plan.revision,
                    metadataRevision: selected.metadata.revision,
                    writable: true,
                    documents: selected.documents.map(({ name, role }) => ({ name, role })),
                },
            };
        }

        return await projects.launch.withContext(owner, async () => {
            const catalog = await checkedProjectRuntimeLayout(owner.checkoutRoot);
            const original = await checkedProjectRuntimeLayout(checkout.checkoutRoot);
            // Use the same checkout locks as the resumed workflow, then freeze the import and attempt.
            return await withCheckoutCatalogLock(catalog, () =>
                withCheckoutPlanLock(original, retained.planName, () =>
                    files.withFamilyLocks([{ planId }], () => withWorktreeRegistryMutation(catalog, saveCurrent)),
                ),
            );
        });
    }

    /** A path supplied by an editor must still identify the selected canonical document. */
    async function writeMarkdown(planName: string, input: WritePlanMarkdown, selection?: PackageReadSelection) {
        return await files.withFamilyLocks(
            [planName],
            async () => {
                const { planId, retained, loaded, canonicalRevision } = await files.readDocumentWriteSource(
                    planName,
                    selection,
                );
                if (resolve(input.path) !== resolve(loaded.path))
                    throw new Error("Plan path does not match its canonical owner.");
                if (input.expectedRevision !== undefined && loaded.revision !== input.expectedRevision)
                    throw new StalePlanWriteError(input.expectedRevision, loaded.revision);
                if (retained) throw new StalePlanWriteError(loaded.revision, canonicalRevision);
                const saved = await savePlanDocument(planId, "context.md", loaded.revision, input.markdown);
                return saved.revision;
            },
            selection,
        );
    }

    /** A name-based edit selects the active document and checks the revision before the write. */
    async function saveProse(planName: string, body: string, revision: string, selection?: PackageReadSelection) {
        if (isEpicArtifactPlanName(planName)) throw new StalePlanWriteError(revision, "missing");
        const current = await files.readActiveWorkflowByName(planName);
        if (current.kind === "not_found") throw new StalePlanWriteError(revision, "missing");
        if (current.revision !== revision) throw new StalePlanWriteError(revision, current.revision);
        assertSharedPlanWriteAllowed(current.attrs);
        return await writeMarkdown(
            planName,
            { path: current.path, markdown: body, expectedRevision: revision },
            selection,
        );
    }

    /** Present the body and observed revision from the same verified Plan source. */
    async function readEditor(planId: PlanId, options: PlanEditorOptions = {}): Promise<PlanEditorDetail> {
        const activeOnly = options.activeOnly ?? !options.reviewOnly;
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

    /** Resolve a Markdown link against its admitted document, preserving repository containment for other files. */
    async function resolvePlanDocumentLink(planId: string, target: string) {
        const plan = await files.select({ planId });
        const name = target.split("#")[0];
        if (plan.documents.some((document) => document.name === name)) return { planId, resource: name };
        if (name.startsWith("/") || name.includes("\\") || /^[a-z]+:/i.test(name))
            throw new Error("Document link is outside this Project.");
        const resolved = posix.normalize(posix.join(posix.dirname(plan.metadata.name), name));
        if (resolved === ".." || resolved.startsWith("../")) return null;
        const catalog = await listPlanPackages(owner);
        const linked = catalog.packages.find((entry) => `${entry.metadata.name}.md` === resolved);
        return linked ? { planId: linked.metadata.planId, resource: "context.md" } : null;
    }

    return {
        readPlanDocuments,
        readEditor,
        savePlanDocument,
        editBody,
        saveBodyById,
        saveProse,
        writeMarkdown,
        savePlanDocumentBatch,
        saveReviewedPlanDocument,
        resolvePlanDocumentLink,
    };
}

export const projectPlanDocuments = { forOwner };

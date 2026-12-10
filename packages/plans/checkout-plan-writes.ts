import { prepareWorktreeRegistry } from "./checkout-worktree-registry.ts";
import { saveLocalPlan } from "./project-plan-authoring.ts";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { projects } from "@runwield/projects";
import { requestWorkspaceSearchRefresh } from "@runwield/resources/workspace-search-refresh";
import { atomicWriteTextFileIfAbsent } from "@runwield/resources/fs";
import { extractYaml, test as hasFrontMatter } from "@runwield/parsing/front-matter";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { withPlanCatalogLock, withPlanLock } from "./checkout-locks.ts";
import {
    readExactRetainedPlanMarkdown,
    writeExactCheckoutArtifact,
    writeExactRetainedPlanMarkdown,
    writeObservedCheckoutMarkdown,
    writeRetainedPlanMarkdown,
} from "./checkout-markdown.ts";
import {
    getPlanDocumentRoot,
    loadPlan,
    loadPlanFileStrict,
    planControllerLocation,
    PlanFileIssueError,
    storedCheckoutPlanLocation,
    storedCheckoutPlanPath,
} from "./checkout-plan-read.ts";
import { assertSharedPlanWriteAllowed, type CollaborationWriteOptions } from "./collaboration-lock.ts";
import { effectivePlanLifecycleAttrs, pickControllerState, stripRuntimeFields } from "./controller-state.ts";
import type { PlanFrontMatter, PlanFrontMatterInput, PlanFrontMatterWithCustomFields } from "./document.ts";
import {
    assertNotReservedEpicArtifactPlanName,
    COLLABORATION_STATE_REMOTE_CANONICAL,
    getDeclaredPlanStatus,
    hashPlanBody,
    getPlanRevisionForText,
    injectFrontMatter,
    isEpicArtifactPlanName,
    isProjectPlan,
    splitPlanMarkdownBody,
    mergeFrontMatterText,
    parsePlanFrontMatter,
    planDocumentMarkdown,
    PLAN_DEFINITION_FIELDS,
    type PlanDefinitionChanges,
} from "./format.ts";
import { settleRetainedReviewExecutionWrite } from "./individual-review.ts";
import {
    commitPackageWorkflowVersion,
    loadPackageWorkflowPlan,
    packageWorkflowLocks,
    updatePackageWorkflowMetadata,
} from "./lifecycle-metadata.ts";
import { inspectLocalHomeStore, readLocalHomeStore, withLocalProjectAction } from "./local-plan-owner.ts";
import { projectPlanDocuments } from "./project-plan-documents.ts";
import { currentPackageProject, currentPackageSelection } from "./project-workflow-scope.ts";
import {
    hasRetainedCheckoutSource,
    requireRetainedCheckout,
    type RetainedCheckoutWriteSource,
} from "./retained-checkout.ts";
import { StalePlanBodyError, StalePlanWriteError } from "./store-errors.ts";
import type { PlanBodyResource } from "./checkout-plan-documents.ts";
import { findPlanById, readLocalArchivedPlan } from "./project-plan-catalog.ts";
import { prepareControllerView, readControllerRecord, writeControllerState } from "./workflow-controller.ts";

export interface CheckoutPlanMetadataWriteOptions extends CollaborationWriteOptions {
    expectedRevision?: string;
    expectedControllerRevision?: number;
    expectedPlanId?: string;
    retainedReviewExecution?: Pick<
        NonNullable<PlanFrontMatter["retainedReviewExecution"]>,
        "reviewOperationId" | "attemptId"
    >;
}

interface PlanFileIssue {
    message?: string;
    error?: Error;
    path?: string;
}

function controllerSource(filePath: string, planId: PlanFrontMatter["planId"]) {
    const location = planControllerLocation(filePath);
    if (!location) throw new Error(`Not a stored Plan path: ${filePath}`);
    return { cwd: location.cwd, identity: { planId, planName: location.planName } };
}

/** Prepare durable controller evidence for a write. */
export async function prepareControllerMetadata(
    filePath: string,
    attrs: PlanFrontMatter,
    expectedControllerRevision?: number,
) {
    const { cwd, identity } = controllerSource(filePath, attrs.planId);
    const view = await prepareControllerView(cwd, identity, attrs, expectedControllerRevision);
    return {
        attrs: effectivePlanLifecycleAttrs(attrs, view.state, view.publicationConfirmed),
        controllerRevision: view.revision,
    };
}

/** Observe the exact checkout document and enforce its collaboration policy without preparing the controller. */
export async function inspectWritableCheckoutPlan(filePath: string, options: CollaborationWriteOptions = {}) {
    const source = await loadPlanFileStrict(filePath, true);
    if (source.kind !== "loaded") return source;
    // The saved controller owns the lock when present. A historical document can
    // carry the lock preparation would import while the controller is absent.
    const { cwd, identity } = controllerSource(source.path, source.attrs.planId);
    const controller = await readControllerRecord(cwd, identity);
    assertSharedPlanWriteAllowed(controller?.state ?? source.attrs, options);
    return { ...source, controllerRevision: controller?.revision ?? 0 };
}

type ReviewedPlanDocument = { path: string; markdown: string };

/** Check the exact anonymous Markdown before a writer prepares identity metadata under its lock. */
export async function assertReviewedAnonymousPlanDocument(
    document: ReviewedPlanDocument | null,
    currentRevision: string | undefined,
    reviewedRevision: string,
): Promise<void> {
    const identityChanged = "The reviewed anonymous Plan changed. Review the current preview before recording.";
    if (!document || currentRevision !== reviewedRevision) throw new Error(identityChanged);
    const current = await readExactRetainedPlanMarkdown(document.path);
    if (current.kind !== "read" || current.markdown !== document.markdown) throw new Error(identityChanged);
}

export interface PlanIdentityPrecondition {
    expectedPlanId?: string;
    expectedRevision?: string;
    expectedAnonymousRevision?: string;
}

export async function prepareStoredPlan(
    cwd: string,
    planName: string,
    { expectedPlanId, expectedRevision, expectedAnonymousRevision }: PlanIdentityPrecondition = {},
) {
    const plan = await loadPlan(cwd, planName);
    if (expectedPlanId !== undefined && plan?.attrs.planId !== expectedPlanId)
        throw new Error("The bound Plan identity changed.");
    if (expectedRevision !== undefined && plan?.revision !== expectedRevision)
        throw new StalePlanWriteError(expectedRevision, plan?.revision ?? "missing");
    if (expectedAnonymousRevision !== undefined)
        await assertReviewedAnonymousPlanDocument(plan, plan?.revision, expectedAnonymousRevision);
    if (!plan) return null;
    return { ...plan, ...(await prepareControllerMetadata(plan.path, parsePlanFrontMatter(plan.markdown).attrs)) };
}

export function planIssueMessage(result: PlanFileIssue | null | undefined) {
    const issue: PlanFileIssue = result || {};
    return issue.message || issue.error?.message || issue.path || "Plan file issue";
}

/** Replace a prepared checkout document after checking its observed revision, when supplied. */
export async function writePlanMarkdownWithRevision(
    filePath: string,
    nextMarkdown: string,
    expectedRevision: string | undefined,
): Promise<string> {
    if (expectedRevision !== undefined)
        return await writeRetainedPlanMarkdown(filePath, nextMarkdown, expectedRevision);
    return await writeObservedCheckoutMarkdown(filePath, nextMarkdown);
}

/** Route a checked Markdown replacement through the canonical owner or the retained Plan lock. */
export async function writePlanMarkdownWithRevisionLocked(
    cwd: string,
    planName: string,
    filePath: string,
    nextMarkdown: string,
    expectedRevision: string | undefined,
    source?: "generated-epic-projection" | "agent-edit",
): Promise<string> {
    return await readLocalHomeStore(
        cwd,
        async () => {
            const project = currentPackageProject();
            if (project) {
                if (source === "generated-epic-projection") {
                    return await packageWorkflowLocks([planName], async () => {
                        const current = await loadPackageWorkflowPlan(planName);
                        if (resolve(filePath) !== resolve(current.path))
                            throw new Error("Plan path does not match its canonical owner.");
                        if (expectedRevision !== undefined && current.revision !== expectedRevision)
                            throw new StalePlanWriteError(expectedRevision, current.revision);
                        await projectPlanDocuments
                            .forOwner(project)
                            .saveReviewedPlanDocument(
                                planName,
                                current.markdown,
                                nextMarkdown,
                                currentPackageSelection(),
                            );
                        return (await loadPackageWorkflowPlan(planName)).revision;
                    });
                }
                return await projectPlanDocuments
                    .forOwner(project)
                    .writeMarkdown(
                        planName,
                        { path: filePath, markdown: nextMarkdown, expectedRevision },
                        currentPackageSelection(),
                    );
            }
            return await withPlanLock(cwd, planName, async () => {
                if (isEpicArtifactPlanName(planName)) {
                    if (expectedRevision === undefined)
                        throw new Error("An Epic artifact write requires its observed revision.");
                    return await writeExactCheckoutArtifact(filePath, nextMarkdown, expectedRevision);
                }
                const current = await inspectWritableCheckoutPlan(filePath);
                if (current.kind === "loaded" && current.revision === expectedRevision) {
                    if (
                        source === "agent-edit" &&
                        parsePlanFrontMatter(nextMarkdown).attrs.planId !== current.attrs.planId
                    )
                        throw new Error("Core owns the Plan ID. Edit the Plan without changing its identity.");
                    const prepared = await prepareControllerMetadata(
                        filePath,
                        current.attrs,
                        current.controllerRevision,
                    );
                    assertSharedPlanWriteAllowed(prepared.attrs);
                }
                return await writePlanMarkdownWithRevision(filePath, nextMarkdown, expectedRevision);
            });
        },
        () => {
            throw new Error(`Plan not found: ${planName}`);
        },
    );
}

/** Add a new agent-authored file under the retained checkout's catalog and Plan locks. */
export async function createRetainedAgentPlanFile(cwd: string, planName: string, filePath: string, content: string) {
    if (inspectLocalHomeStore(cwd).kind !== "retained-checkout")
        throw new Error("A retained Plan file requires its admitted checkout.");
    if (resolve(filePath) !== resolve(storedCheckoutPlanPath(cwd, planName)))
        throw new Error("Plan path does not match its retained owner.");
    const markdown = isEpicArtifactPlanName(planName)
        ? content
        : planDocumentMarkdown(injectFrontMatter(content, { planId: randomUUID() }));
    await withPlanCatalogLock(cwd, () =>
        withPlanLock(cwd, planName, async () => {
            try {
                await atomicWriteTextFileIfAbsent(filePath, markdown);
            } catch (error) {
                if (error instanceof Error && "code" in error && error.code === "EEXIST")
                    throw new Error(
                        `Refusing to overwrite an existing Plan: ${filePath}. Re-read it and use exact-text edit.`,
                    );
                throw error;
            }
        }),
    );
}

function leadingFrontMatterCandidate(markdown: string): string | undefined {
    const lines = markdown.split(/\r?\n/);
    if (lines[0] !== "---") return undefined;
    const bodyStart = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\s*$/.test(line));
    return lines.slice(1, bodyStart === -1 ? lines.length : bodyStart).join("\n");
}

function hasRemoteCanonicalCollaborationMarker(markdown: string): boolean {
    const frontMatter = leadingFrontMatterCandidate(markdown);
    if (frontMatter === undefined) return false;
    return frontMatter
        .split("\n")
        .some((line) => /^\s*["']?collaborationState["']?\s*:\s*["']?remote_canonical["']?(?:\s+#.*)?\s*$/.test(line));
}

/** Honor a shared Plan lock even if independent front matter errors prevent parsing. */
function assertPlanMarkdownWriteAllowed(markdown: string, options: CollaborationWriteOptions = {}) {
    try {
        const { attrs } = parsePlanFrontMatter(markdown);
        assertSharedPlanWriteAllowed(attrs, options);
    } catch (error) {
        if (error instanceof Error && error.name === "SharedPlanLockError") throw error;
        if (hasRemoteCanonicalCollaborationMarker(markdown)) {
            assertSharedPlanWriteAllowed({ collaborationState: COLLABORATION_STATE_REMOTE_CANONICAL }, options);
        }
    }
}

/** Apply trusted workflow metadata in the authority selected for this Plan. */
export async function updatePlanFrontMatter(
    cwd: string,
    planName: string,
    updates: Partial<PlanFrontMatter>,
    recoveryAttrs: Partial<PlanFrontMatter> = {},
    options: CheckoutPlanMetadataWriteOptions = {},
): Promise<PlanFrontMatterWithCustomFields> {
    if (checkoutPlanAccess.requiresWorkflow(cwd))
        return await checkoutPlanAccess.withWorkflow(
            cwd,
            planName,
            () => updatePlanFrontMatter(cwd, planName, updates, recoveryAttrs, options),
            options.expectedPlanId,
        );
    if (currentPackageProject()) {
        const target =
            options.expectedPlanId === undefined
                ? planName
                : { planId: options.expectedPlanId, expectedName: planName };
        return await updatePackageWorkflowMetadata(target, updates, options.expectedRevision);
    }
    return (await updateRetainedPlanFrontMatter(cwd, planName, updates, recoveryAttrs, options)).attrs;
}

export function assertDefinitionChanges(changes: PlanDefinitionChanges) {
    for (const field of Object.keys(changes))
        if (!PLAN_DEFINITION_FIELDS.some((allowed) => allowed === field))
            throw new Error(`Plan definition cannot change protected field: ${field}`);
}

/** Commit checked definition fields and return their saved version from its owner. */
export async function saveCheckoutSubmissionDefinition(
    cwd: string,
    name: string,
    changes: PlanDefinitionChanges,
    expectedRevision: string,
    expectedPlanId: string | undefined,
    retainedWrite: RetainedCheckoutWriteSource | undefined,
) {
    assertDefinitionChanges(changes);
    if (!retainedWrite) {
        if (!currentPackageProject()) throw new Error("Plan submission requires its admitted Project owner.");
        const target = expectedPlanId === undefined ? name : { planId: expectedPlanId, expectedName: name };
        return await commitPackageWorkflowVersion(target, changes, expectedRevision);
    }
    const { attrs, revision, controllerRevision } = await updateRetainedPlanFrontMatter(
        cwd,
        name,
        changes,
        {},
        {
            expectedRevision,
            expectedPlanId,
        },
        retainedWrite,
    );
    return { planId: attrs.planId, revision, controllerRevision };
}

/** Retained checkout operations can use the revision written under the Plan lock. */
export async function updateRetainedPlanFrontMatter(
    cwd: string,
    planName: string,
    updates: Partial<PlanFrontMatter>,
    recoveryAttrs: Partial<PlanFrontMatter>,
    options: CheckoutPlanMetadataWriteOptions,
    retainedWrite?: RetainedCheckoutWriteSource,
) {
    const update = async () => {
        if (retainedWrite) requireRetainedCheckout(retainedWrite.originPath, retainedWrite.origin);
        const source = await inspectWritableCheckoutPlan(storedCheckoutPlanPath(cwd, planName), options);
        if (source.kind === "not_found") throw new Error(`Plan not found: ${planName}`);
        if (source.kind === "malformed") throw source.error;
        if (source.kind !== "loaded") {
            throw new PlanFileIssueError(
                source.path,
                source.kind,
                planIssueMessage(source) || `Plan could not be updated: ${source.path}`,
            );
        }
        if (options.expectedPlanId !== undefined && source.attrs.planId !== options.expectedPlanId)
            throw new Error("Plan write source changed Plan ID.");

        if (options.expectedRevision === undefined) {
            throw new Error(`Plan Front Matter update for ${planName} requires expectedRevision.`);
        }
        if (source.revision !== options.expectedRevision) {
            throw new StalePlanWriteError(options.expectedRevision, source.revision);
        }
        const result = {
            ...source,
            ...(await prepareControllerMetadata(
                source.path,
                source.attrs,
                options.expectedControllerRevision ?? source.controllerRevision,
            )),
        };
        assertSharedPlanWriteAllowed(result.attrs, options);
        const attrs = { ...recoveryAttrs, ...updates, updatedAt: updates.updatedAt ?? new Date().toISOString() };
        const normalizedAttrs: PlanFrontMatterWithCustomFields = parsePlanFrontMatter(
            injectFrontMatter(result.markdown, attrs),
        ).attrs;
        const previousValues = new Map(Object.entries(result.attrs));
        const storedValues = new Map(
            Object.entries(hasFrontMatter(result.markdown) ? extractYaml(result.markdown).attrs : {}),
        );
        const nextValues = new Map(Object.entries(normalizedAttrs));
        const normalizedOverrides: PlanFrontMatterInput = {};
        for (const key of Object.keys(attrs)) {
            // Recovery attributes often contain the entire loaded Plan. Replacing
            // unchanged fields reformats YAML lists and invalidates sealed commits
            // during controller-only operations such as claiming a retry.
            // Explicit document updates must compare against the stored value:
            // parsing may already normalize a retired status that still needs
            // to be repaired on disk. Recovery defaults are not explicit edits.
            const previous = Object.hasOwn(updates, key) ? storedValues.get(key) : previousValues.get(key);
            if (JSON.stringify(nextValues.get(key)) === JSON.stringify(previous)) continue;
            normalizedOverrides[key] = normalizedAttrs[key];
        }
        const changesDocument = Object.keys(stripRuntimeFields(updates)).some((key) => key !== "summary");
        const withFm = changesDocument
            ? planDocumentMarkdown(mergeFrontMatterText(result.markdown, normalizedOverrides))
            : result.markdown;
        const retainedReviewExecution = options.retainedReviewExecution && {
            ...options.retainedReviewExecution,
            revision: await getPlanRevisionForText(withFm),
            controllerRevision: result.controllerRevision + 1,
        };
        let revision: string;
        let controllerRevision: number;
        if (retainedReviewExecution) {
            revision = await settleRetainedReviewExecutionWrite(cwd, planName, result.revision, {
                markdown: withFm,
                controllerState: pickControllerState({
                    ...updates,
                    updatedAt: attrs.updatedAt,
                    retainedReviewExecution,
                }),
            });
            controllerRevision = retainedReviewExecution.controllerRevision;
        } else {
            const controller = await writeControllerState(
                cwd,
                { planName, planId: result.attrs.planId },
                pickControllerState({ ...updates, updatedAt: attrs.updatedAt }),
                {
                    expectedRevision: result.controllerRevision,
                    ...(updates.worktreeId === null ? { recovery: null } : {}),
                },
            );
            controllerRevision = controller.revision;
            revision =
                withFm === result.markdown
                    ? result.revision
                    : await writeExactRetainedPlanMarkdown(result.path, withFm, result.revision);
        }
        const { attrs: committedAttrs } = await prepareControllerMetadata(
            result.path,
            parsePlanFrontMatter(withFm).attrs,
        );
        return { attrs: committedAttrs, revision, controllerRevision };
    };
    return await withPlanLock(cwd, planName, update, retainedWrite?.document);
}

interface CheckoutPlanSaveOptions extends CollaborationWriteOptions {
    expectedRevision?: string;
}

/** Save a named Plan with owner-assigned creation identity and unchanged edit identity. */
export async function saveRetainedCheckoutPlan(
    cwd: string,
    planName: string,
    content: string,
    overrides: PlanFrontMatterInput,
    options: CheckoutPlanSaveOptions,
) {
    return await saveRetainedCheckoutDocument(cwd, planName, content, overrides, options);
}

/** Restore a known identity from saved checkout evidence. */
export async function saveRestoredPlan(
    cwd: string,
    planName: string,
    content: string,
    fmOverrides: PlanFrontMatterInput = {},
    options: CheckoutPlanSaveOptions = {},
): Promise<string> {
    const localPath = await saveLocalPlan(cwd, planName, content, fmOverrides, options);
    if (localPath !== null) return localPath;
    await prepareWorktreeRegistry(cwd);
    return await restoreRetainedCheckoutPlan(cwd, planName, content, fmOverrides, options);
}

/** Reconstruct a saved checkout document with identity supplied by trusted source evidence. */
async function restoreRetainedCheckoutPlan(
    cwd: string,
    planName: string,
    content: string,
    overrides: PlanFrontMatterInput,
    options: CheckoutPlanSaveOptions,
): Promise<string> {
    return (await saveRetainedCheckoutDocument(cwd, planName, content, overrides, options, "saved-evidence")).path;
}

async function saveRetainedCheckoutDocument(
    cwd: string,
    planName: string,
    content: string,
    overrides: PlanFrontMatterInput,
    options: CheckoutPlanSaveOptions,
    source?: "saved-evidence",
) {
    assertNotReservedEpicArtifactPlanName(planName);
    return await withPlanCatalogLock(
        cwd,
        async () =>
            await withPlanLock(cwd, planName, async () => {
                const { name, path: filePath } = storedCheckoutPlanLocation(cwd, planName);
                const existing = await inspectWritableCheckoutPlan(filePath, options);
                if (existing.kind === "malformed") {
                    assertPlanMarkdownWriteAllowed(existing.markdown, options);
                    throw existing.error;
                } else if (existing.kind !== "loaded" && existing.kind !== "not_found") {
                    throw new PlanFileIssueError(
                        filePath,
                        existing.kind,
                        planIssueMessage(existing) || `Plan is not writable: ${filePath}`,
                    );
                }
                if (existing.kind === "loaded" && existing.revision !== options.expectedRevision) {
                    throw new StalePlanWriteError(options.expectedRevision || "required", existing.revision);
                }
                if (existing.kind === "not_found" && options.expectedRevision !== undefined)
                    throw new StalePlanWriteError(options.expectedRevision, "missing");
                const identity =
                    existing.kind === "loaded"
                        ? { planId: existing.attrs.planId }
                        : source === "saved-evidence"
                          ? {}
                          : { planId: randomUUID() };
                const withFm = injectFrontMatter(content, { ...overrides, ...identity });
                const documentAttrs = parsePlanFrontMatter(withFm).attrs;
                if (existing.kind === "loaded") {
                    const prepared = await prepareControllerMetadata(
                        filePath,
                        existing.attrs,
                        existing.controllerRevision,
                    );
                    assertSharedPlanWriteAllowed(prepared.attrs, options);
                }
                // Import once from the authoritative copy; an ordinary document save
                // can never overwrite workflow state with an old in-memory snapshot.
                const controller = await prepareControllerView(
                    cwd,
                    { planName: name, planId: documentAttrs.planId },
                    documentAttrs,
                );
                // Normalizing legacy CI status removes its phase from Markdown. Keep
                // that already-passed gate durably before replacing the old document.
                // Other saves still cannot overwrite controller state from a snapshot.
                if (
                    existing.kind === "loaded" &&
                    getDeclaredPlanStatus(existing.markdown) === "validated_ci" &&
                    documentAttrs.status === "implemented" &&
                    controller.state.validationPhase === undefined
                ) {
                    await writeControllerState(
                        cwd,
                        { planName: name, planId: documentAttrs.planId },
                        {
                            validationPhase: "semantic",
                        },
                        {
                            expectedRevision: controller.revision,
                        },
                    );
                }
                if (existing.kind === "loaded") {
                    const revision = await writePlanMarkdownWithRevision(filePath, withFm, options.expectedRevision);
                    return { path: filePath, planId: documentAttrs.planId, revision };
                }
                const document = planDocumentMarkdown(withFm);
                const revision = await getPlanRevisionForText(document);
                await atomicWriteTextFileIfAbsent(filePath, document);
                await requestWorkspaceSearchRefresh(projects.checkout.primaryRoot(cwd));
                return { path: filePath, planId: documentAttrs.planId, revision };
            }),
    );
}

interface CheckoutPlanBodyWrite extends CheckoutPlanSaveOptions {
    body: string;
    expectedPlanId?: string;
    expectedBodyHash?: string;
}

/** Save just the body under the lock of the admitted retained document. */
async function writeRetainedCheckoutBody(filePath: string, name: string, input: CheckoutPlanBodyWrite) {
    const current = await inspectWritableCheckoutPlan(filePath, input);
    if (current.kind === "malformed") throw current.error;
    if (current.kind !== "loaded") {
        if (current.kind === "not_found" && input.expectedRevision !== undefined)
            throw new StalePlanWriteError(input.expectedRevision, "missing");
        throw new PlanFileIssueError(current.path, current.kind, planIssueMessage(current));
    }
    if (input.expectedPlanId && current.attrs.planId !== input.expectedPlanId) {
        throw new Error(`The Plan identity changed before writing ${name}.`);
    }
    if (input.expectedRevision === undefined) throw new Error(`Plan body write for ${name} requires expectedRevision.`);
    if (current.revision !== input.expectedRevision)
        throw new StalePlanWriteError(input.expectedRevision, current.revision);
    const { frontMatterBlock, body } = splitPlanMarkdownBody(current.markdown);
    if (input.expectedBodyHash !== undefined) {
        const currentBodyHash = await hashPlanBody(body);
        if (currentBodyHash !== input.expectedBodyHash)
            throw new StalePlanBodyError(input.expectedBodyHash, currentBodyHash);
    }

    const { attrs } = await prepareControllerMetadata(current.path, current.attrs, current.controllerRevision);
    assertSharedPlanWriteAllowed(attrs, input);
    const separator =
        frontMatterBlock.endsWith("\n") || !input.body ? "" : frontMatterBlock.includes("\r\n") ? "\r\n" : "\n";
    const markdown = `${frontMatterBlock}${separator}${input.body}`;
    const revision = await writeExactRetainedPlanMarkdown(filePath, markdown, current.revision);
    return { attrs, body: input.body, markdown, revision, bodyHash: await hashPlanBody(input.body) };
}

/** Replace prose against an observed revision while preserving all owner metadata. */
export async function savePlanProse(
    cwd: string,
    name: string,
    body: string,
    expectedRevision: string,
    expectedPlanId?: string,
): Promise<string> {
    return await checkoutPlanAccess.withWorkflow(
        cwd,
        name,
        async () => {
            const owner = currentPackageProject();
            if (owner) {
                return await readLocalHomeStore(
                    cwd,
                    () =>
                        projectPlanDocuments
                            .forOwner(owner)
                            .saveProse(name, body, expectedRevision, currentPackageSelection()),
                    () => {
                        throw new StalePlanWriteError(expectedRevision, "missing");
                    },
                );
            }
            return await saveRetainedCheckoutProse(cwd, name, body, expectedRevision, expectedPlanId);
        },
        hasRetainedCheckoutSource(cwd) ? undefined : expectedPlanId,
    );
}

/** Edit prose by saved name after the host has admitted the retained workflow. */
async function saveRetainedCheckoutProse(
    cwd: string,
    name: string,
    body: string,
    expectedRevision: string,
    expectedPlanId?: string,
) {
    const location = storedCheckoutPlanLocation(cwd, name);
    if (isEpicArtifactPlanName(location.name)) throw new StalePlanWriteError(expectedRevision, "missing");
    const saved = await withPlanLock(cwd, location.name, () =>
        writeRetainedCheckoutBody(location.path, location.name, { body, expectedRevision, expectedPlanId }),
    );
    return saved.revision;
}

/** Recheck the durable identity and observed body under the retained document's Plan lock. */
export async function saveRetainedCheckoutBodyById(
    cwd: string,
    planId: string,
    input: CheckoutPlanBodyWrite & { expectedBodyHash: string },
): Promise<PlanBodyResource> {
    return await withPlanCatalogLock(cwd, async () => {
        const resource = await findPlanById(cwd, planId);
        const name = resource.planName || resource.name;
        return await withPlanLock(getPlanDocumentRoot(resource.path), name, async () => {
            const selected = await findPlanById(cwd, planId);
            if (selected.path !== resource.path) throw new StalePlanWriteError(resource.revision, selected.revision);
            if (isProjectPlan(selected.attrs))
                throw new Error("Epic Plan bodies are not editable in the workspace body editor.");
            return { ...selected, ...(await writeRetainedCheckoutBody(selected.path, name, input)) };
        });
    });
}

type ArchivedMetadataWriteCheck =
    { kind: "identified"; planId: string; revision?: string } | { kind: "anonymous"; revision: string };

/** Update front matter for an archived Plan without restoring it. */
export async function updateArchivedPlanFrontMatter(
    cwd: string,
    archivedPlanNameOrId: string,
    updates: Partial<PlanFrontMatter>,
    check?: ArchivedMetadataWriteCheck,
): Promise<PlanFrontMatter> {
    if (!currentPackageProject() && inspectLocalHomeStore(cwd).kind === "local")
        return await withLocalProjectAction(cwd, () =>
            updateArchivedPlanFrontMatter(cwd, archivedPlanNameOrId, updates, check),
        );

    const canonical = currentPackageProject();
    if (canonical && check?.kind === "anonymous")
        throw new Error("The reviewed anonymous Plan is no longer owned by its retained checkout.");
    if (!canonical) await prepareWorktreeRegistry(cwd);
    const plan =
        check?.kind === "identified"
            ? await readLocalArchivedPlan(cwd, check.planId, true)
            : await readLocalArchivedPlan(cwd, archivedPlanNameOrId);
    if (!plan) throw new Error(`Archived Plan not found: ${archivedPlanNameOrId}`);
    if (
        check &&
        (plan.name !== archivedPlanNameOrId ||
            (check.kind === "identified" ? plan.attrs.planId !== check.planId : plan.attrs.planId !== undefined))
    )
        throw new Error("Work Record source Plan identity changed.");

    if (canonical) {
        const planId = plan.attrs.planId;
        if (!planId) throw new Error("Archived Plan has no durable identity.");
        const target = { planId };
        return await packageWorkflowLocks([target], async () => {
            const current = await readLocalArchivedPlan(cwd, planId, true);
            if (!current || current.name !== plan.name) throw new Error("Work Record source Plan identity changed.");
            if (check?.revision !== undefined && current.revision !== check.revision)
                throw new StalePlanWriteError(check.revision, current.revision);
            return await updatePackageWorkflowMetadata(target, updates, current.revision);
        });
    }
    const revision = await getPlanRevisionForText(plan.markdown);
    if (check?.kind === "anonymous") await assertReviewedAnonymousPlanDocument(plan, revision, check.revision);
    if (check?.kind === "identified" && check.revision !== undefined && check.revision !== revision)
        throw new StalePlanWriteError(check.revision, revision);
    const prepared = await prepareControllerMetadata(plan.path, parsePlanFrontMatter(plan.markdown).attrs);
    const changes = { ...updates, updatedAt: updates.updatedAt ?? new Date().toISOString() };
    const withFm = check
        ? mergeFrontMatterText(plan.markdown, changes)
        : injectFrontMatter(plan.body, { ...prepared.attrs, ...changes });
    await writePlanMarkdownWithRevision(plan.path, withFm, revision);
    return parsePlanFrontMatter(withFm).attrs;
}

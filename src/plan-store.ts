import { ensurePlanIdentity, ensurePlanIdentityLocked } from "@runwield/plans/checkout-plan-identity";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import type { PlanBodyResource } from "@runwield/plans/checkout-plan-documents";
import {
    loadPlan,
    storedCheckoutPlanPath,
} from "@runwield/plans/checkout-plan-read";
import { withPlanCatalogLock, withPlanLock } from "@runwield/plans/checkout-locks";
import {
    saveRestoredPlan,
    saveRetainedCheckoutPlan,
    saveRetainedCheckoutBodyById,
    prepareControllerMetadata,
    prepareStoredPlan,
    writePlanMarkdownWithRevision,
} from "@runwield/plans/checkout-plan-writes";
import { inspectLocalHomeStore, readLocalHomeStore, withLocalProjectAction } from "@runwield/plans/local-plan-owner";
import type { PlanResource } from "@runwield/plans/project-plan-catalog";
import type { ChildPlanWriteOptions } from "@runwield/plans/authoring";
import { currentPackageProject } from "@runwield/plans/project-workflow-scope";
import { projectPlanDocuments } from "@runwield/plans/project-plan-documents";
import { projectPlanFiles } from "@runwield/plans/project-plan-files";
import { PlanNotFoundError, StalePlanWriteError } from "@runwield/plans/store";
import { type PlanFrontMatter, type PlanFrontMatterInput, type PlanFrontMatterWithCustomFields } from "@runwield/plans";

type CreatePulledCollaborationPlanOptions = {
    preferredName?: string;
    title?: string;
    body: string;
    attrs: Partial<PlanFrontMatter>;
};

type CreatePulledCollaborationPlanResult = {
    planName: string;
    path: string;
    attrs: PlanFrontMatter;
    body: string;
    markdown: string;
};

type UpdatePlanCollaborationMetadataOptions = { body?: string; expectedPlanId?: string; expectedRevision?: string };

type ClearPlanCollaborationMetadataOptions = { updatedAt?: string };

type OnboardExternalPlanOptions = { idGenerator?: () => string; now?: () => Date };

type OnboardExternalPlanResult = { resource: PlanResource; onboarded: boolean };

export interface PlanWriteOptions extends ChildPlanWriteOptions {
    collaborationLockBypass?: symbol;
}

import {
    canonicalizeStoredPlanName,
    PLAN_FRONT_MATTER_KEY_ORDER,
    injectFrontMatter,
    parsePlanFrontMatter,
    planDocumentMarkdown,
    mergeFrontMatterText,
    hashPlanBody,
    PLANS_DIR_NAME,
    COLLABORATION_FRONT_MATTER_KEYS,
    normalizeCollaborationFrontMatter,
} from "@runwield/plans/format";

import { slugifyPlanTitle } from "@runwield/plans/store-format";

import { saveLocalPlan, saveLocalPulledPlan } from "@runwield/plans/project-plan-authoring";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

import { commitPulledPlanPackage, savePlanPackageDocument } from "@runwield/plans/package-storage";

import {
    selectedPackage,
    loadPackageWorkflowPlan,
    packageWorkflowLocks,
    updatePackageWorkflowMetadata,
} from "@runwield/plans/lifecycle-metadata";

import { mkdir as fsMkdir, stat as fsStat } from "node:fs/promises";

/**
 * @module plan-store
 * Manages plan persistence: front matter injection, save/load/list, and
 * resumption of saved or external plans.
 *
 * Owner-private compatibility implementation, consumed through plan-store/index.ts.
 * Local/manual-SSH Plans use home packages with stable opaque IDs. Legacy checkout
 * files are explicit import/retained-execution sources or delivery copies; names are not IDs.
 * External plans (missing front matter) get sensible defaults applied.
 */

import { join } from "node:path";

import { packageDocumentText } from "@runwield/plans/file-snapshots";

import { prepareWorktreeRegistry } from "@runwield/plans/checkout-worktree-registry";

import { writePlanDocumentAndController } from "@runwield/plans/checkout-transitions";

import { pickControllerState } from "@runwield/plans/controller-state";

import { writeControllerState } from "@runwield/plans/workflow-controller";

import { assertSharedPlanWriteAllowed, COLLABORATION_LOCK_BYPASS } from "@runwield/plans/collaboration-lock";

// ─── Helpers ──────────────────────────────────────────────────────────

/**
 * Get the plans directory path for the current project.
 * @param {string} cwd - Project root
 * @returns {string}
 */
export function getPlansDir(cwd: string): string {
    return join(cwd, PLANS_DIR_NAME);
}

/**
 * Ensure the plans directory exists.
 * @param {string} cwd
 * @returns {Promise<string>} The plans directory path
 */
export async function ensurePlansDir(cwd: string): Promise<string> {
    const dir = getPlansDir(cwd);
    try {
        await fsMkdir(dir, { recursive: true });
    } catch {
        // already exists, fine
    }
    return dir;
}

/**
 * Resolve the canonical stored path for a Project Plan without reading it.
 *
 * @param {string} cwd
 * @param {string} planName
 * @returns {string}
 */
export function getStoredPlanPath(cwd: string, planName: string): string {
    return storedCheckoutPlanPath(cwd, planName);
}

function pickKnownPlanFrontMatter(attrs: PlanFrontMatterInput): PlanFrontMatterInput {
    const picked: Record<string, PlanFrontMatterInput[string]> = {};
    for (const key of PLAN_FRONT_MATTER_KEY_ORDER) {
        if (Object.hasOwn(attrs, key)) {
            picked[key] = attrs[key];
        }
    }
    return picked;
}

// ─── Save / Load / List ──────────────────────────────────────────────

/**
 * Save a plan to the plans directory with front matter.
 *
 * @param {string} cwd - Project root
 * @param {string} planName - Filename without .md (e.g., "add-dark-mode-toggle")
 * @param {string} content - Plan markdown content
 * @param {PlanFrontMatterInput} [fmOverrides] - Front matter fields, including preserved unknown metadata
 * @param {PlanWriteOptions} [options]
 * @returns {Promise<string>} The full path where the plan was saved
 */
export async function savePlan(
    cwd: string,
    planName: string,
    content: string,
    fmOverrides: PlanFrontMatterInput = {},
    options: PlanWriteOptions = {},
): Promise<string> {
    const localPath = await saveLocalPlan(cwd, planName, content, fmOverrides, options);
    if (localPath !== null) return localPath;
    await prepareWorktreeRegistry(cwd);
    return (await saveRetainedCheckoutPlan(cwd, planName, content, fmOverrides, options)).path;
}

/**
 * Create a local locked Plan from a decrypted remote collaboration payload.
 *
 * @param {string} cwd
 * @param {{ preferredName?: string, title?: string, body: string, attrs: Partial<PlanFrontMatter> }} options
 * @returns {Promise<{ planName: string, path: string, attrs: PlanFrontMatter, body: string, markdown: string }>}
 */
export async function createPulledCollaborationPlan(
    cwd: string,
    options: CreatePulledCollaborationPlanOptions,
): Promise<CreatePulledCollaborationPlanResult> {
    const planName = await choosePulledCollaborationName(cwd, options);
    return await saveNewPulledCollaborationPlan(cwd, planName, options);
}

/** Choose the import name under the caller's Project catalog lock. */
export async function choosePulledCollaborationName(
    cwd: string,
    options: Pick<CreatePulledCollaborationPlanOptions, "preferredName" | "title">,
    reservedNames: ReadonlySet<string> = new Set(),
): Promise<string> {
    const generatedName = slugifyPlanTitle(options.title || "shared-plan") || "shared-plan";
    const baseName = canonicalizeStoredPlanName(options.preferredName || generatedName).name;
    const explicitName = Boolean(options.preferredName);
    let planName = baseName;
    let suffix = 2;
    while (reservedNames.has(planName) || (await loadPlan(cwd, planName))) {
        if (explicitName) throw new Error(`Plan already exists: ${planName}`);
        planName = `${baseName}-${suffix++}`;
    }
    return planName;
}

/** Commit the new Plan and its shared lock together under the owner catalog. */
export async function saveNewPulledCollaborationPlan(
    cwd: string,
    planName: string,
    options: Pick<CreatePulledCollaborationPlanOptions, "body" | "attrs">,
): Promise<CreatePulledCollaborationPlanResult> {
    let path = await saveLocalPulledPlan(cwd, planName, options.body, options.attrs);
    if (path === null) {
        path = await saveRestoredPlan(cwd, planName, options.body, options.attrs, {
            collaborationLockBypass: COLLABORATION_LOCK_BYPASS.pull,
        });
        await updatePlanCollaborationMetadata(cwd, planName, options.attrs, COLLABORATION_LOCK_BYPASS.pull);
    }
    const loaded = await loadPlan(cwd, planName);
    if (!loaded) throw new Error(`Failed to create pulled Plan: ${planName}`);
    return { planName, path, attrs: loaded.attrs, body: loaded.body, markdown: loaded.markdown };
}

/**
 * Future collaboration commands can use this narrow helper to update collaboration metadata
 * with an explicit lock bypass. When body is provided, the body and collaborationBodyHash
 * are updated together.
 *
 * @param {string} cwd
 * @param {string} planName
 * @param {Partial<PlanFrontMatter>} updates
 * @param {symbol} collaborationLockBypass
 * @param {{ body?: string }} [options]
 * @returns {Promise<PlanFrontMatter>}
 */
export async function updatePlanCollaborationMetadata(
    cwd: string,
    planName: string,
    updates: PlanFrontMatterInput,
    collaborationLockBypass: symbol,
    options: UpdatePlanCollaborationMetadataOptions = {},
): Promise<PlanFrontMatterWithCustomFields> {
    if (!currentPackageProject() && inspectLocalHomeStore(cwd).kind === "local")
        return await checkoutPlanAccess.withWorkflow(cwd, planName, () =>
            updatePlanCollaborationMetadata(cwd, planName, updates, collaborationLockBypass, options),
        );
    const selection = currentPackageProject();
    if (selection)
        return await packageWorkflowLocks([planName], async () => {
            const plan = await selectedPackage(planName);
            if (options.expectedPlanId !== undefined && options.expectedPlanId !== plan.metadata.planId)
                throw new Error("Plan identity changed while updating collaboration metadata.");
            const view = await loadPackageWorkflowPlan({ planId: plan.metadata.planId });
            if (options.expectedRevision !== undefined && options.expectedRevision !== view.revision)
                throw new StalePlanWriteError(options.expectedRevision, view.revision);
            assertSharedPlanWriteAllowed(view.attrs, { collaborationLockBypass });
            const collaboration = normalizeCollaborationFrontMatter(updates);
            const next = Object.fromEntries(Object.entries(collaboration).filter(([, value]) => value !== undefined));
            if (typeof options.body === "string") {
                next.collaborationBodyHash = await hashPlanBody(options.body);
                if (collaborationLockBypass === COLLABORATION_LOCK_BYPASS.pull) {
                    const documents = packageDocumentText(plan.documents);
                    const update = await projectPlanFiles
                        .forOwner(selection)
                        .prepareWorkflowMetadataUpdate(plan, view.attrs, next);
                    await commitPulledPlanPackage(selection, {
                        before: { metadata: plan.metadata, documents },
                        metadata: { ...plan.metadata, ...update, revision: plan.metadata.revision + 1 },
                        documents: { ...documents, "context.md": options.body },
                    });
                    return (await loadPackageWorkflowPlan({ planId: plan.metadata.planId })).attrs;
                }
                const document = plan.documents.find((entry) => entry.name === "context.md");
                if (!document) throw new Error("Plan context is unavailable.");
                await savePlanPackageDocument(
                    selection,
                    plan.metadata.planId,
                    "context.md",
                    document.hash,
                    options.body,
                );
            }
            // Remote metadata never replaces the local lifecycle, controller, or execution binding.
            return await updatePackageWorkflowMetadata({ planId: plan.metadata.planId }, next);
        });
    cwd = (await checkoutPlanLocations.resolve(cwd, planName)).documentRoot;
    return await withPlanLock(cwd, planName, async () => {
        const plan = await prepareStoredPlan(cwd, planName);
        if (!plan) throw new Error(`Plan not found: ${planName}`);
        if (options.expectedPlanId !== undefined && options.expectedPlanId !== plan.attrs.planId)
            throw new Error("Plan identity changed while updating collaboration metadata.");
        if (options.expectedRevision !== undefined && options.expectedRevision !== plan.revision)
            throw new StalePlanWriteError(options.expectedRevision, plan.revision);
        const hasControlledBodyWrite = typeof options.body === "string";
        const nextBody = hasControlledBodyWrite ? options.body! : plan.body;
        const collaborationUpdates = normalizeCollaborationFrontMatter(updates);
        // Publishing records the uploaded snapshot even if local prose changed during the request.
        if (
            !hasControlledBodyWrite &&
            collaborationLockBypass !== COLLABORATION_LOCK_BYPASS.share &&
            collaborationLockBypass !== COLLABORATION_LOCK_BYPASS.push
        ) {
            delete collaborationUpdates.collaborationBodyHash;
        }
        const planMetadataUpdates = pickKnownPlanFrontMatter(updates);
        for (const key of [
            "collaborationState",
            "collaborationServerUrl",
            "collaborationSpaceId",
            "collaborationRevision",
            "collaborationBodyHash",
            "collaborationSyncedAt",
        ]) {
            delete (/** @type {Record<string, unknown>} */ planMetadataUpdates[key]);
        }
        const definedCollaborationUpdates = Object.fromEntries(
            Object.entries(collaborationUpdates).filter(([, value]) => value !== undefined),
        );
        const attrs = {
            ...pickKnownPlanFrontMatter(plan.attrs),
            ...planMetadataUpdates,
            ...definedCollaborationUpdates,
            bearerCapability: undefined,
            contentKey: undefined,
            reviewerUrl: undefined,
            collaborationSyncedAt: collaborationUpdates.collaborationSyncedAt ?? new Date().toISOString(),
            updatedAt: updates.updatedAt ?? new Date().toISOString(),
        };
        if (hasControlledBodyWrite) {
            attrs.collaborationBodyHash = await hashPlanBody(nextBody);
        }
        assertSharedPlanWriteAllowed(plan.attrs, { collaborationLockBypass });
        const sourceMarkdown = hasControlledBodyWrite ? injectFrontMatter(nextBody, plan.attrs) : plan.markdown;
        const markdown = mergeFrontMatterText(sourceMarkdown, attrs);
        await writePlanDocumentAndController({
            projectRoot: cwd,
            planName,
            operation: "collaboration_update",
            markdown,
            controllerUpdates: pickControllerState(attrs),
            expectedRevision: plan.revision,
            expectedControllerRevision: plan.controllerRevision,
        });
        return (await prepareControllerMetadata(plan.path, parsePlanFrontMatter(planDocumentMarkdown(markdown)).attrs))
            .attrs;
    });
}

/**
 * Clear local collaboration metadata after an intentional unshare cleanup.
 *
 * @param {string} cwd
 * @param {string} planName
 * @param {symbol} collaborationLockBypass
 * @param {{ updatedAt?: string }} [options]
 * @returns {Promise<PlanFrontMatter>}
 */
export async function clearPlanCollaborationMetadata(
    cwd: string,
    planName: string,
    collaborationLockBypass: symbol,
    options: ClearPlanCollaborationMetadataOptions = {},
): Promise<PlanFrontMatter> {
    if (!currentPackageProject() && inspectLocalHomeStore(cwd).kind === "local")
        return await checkoutPlanAccess.withWorkflow(cwd, planName, () =>
            clearPlanCollaborationMetadata(cwd, planName, collaborationLockBypass, options),
        );
    if (collaborationLockBypass !== COLLABORATION_LOCK_BYPASS.unshare) {
        throw new Error("Clearing collaboration metadata requires the unshare collaboration lock bypass.");
    }
    if (currentPackageProject())
        return await packageWorkflowLocks([planName], async () => {
            const plan = await selectedPackage(planName);
            const view = await loadPackageWorkflowPlan({ planId: plan.metadata.planId });
            assertSharedPlanWriteAllowed(view.attrs, { collaborationLockBypass });
            const updates = Object.fromEntries(
                Object.values(COLLABORATION_FRONT_MATTER_KEYS).map((key) => [key, undefined]),
            );
            return await updatePackageWorkflowMetadata({ planId: plan.metadata.planId }, updates);
        });
    cwd = (await checkoutPlanLocations.resolve(cwd, planName)).documentRoot;
    return await withPlanLock(cwd, planName, async () => {
        const plan = await prepareStoredPlan(cwd, planName);
        if (!plan) throw new Error(`Plan not found: ${planName}`);
        assertSharedPlanWriteAllowed(plan.attrs, { collaborationLockBypass });
        const attrs: PlanFrontMatterInput = {
            updatedAt: options.updatedAt ?? new Date().toISOString(),
        };
        for (const key of Object.values(COLLABORATION_FRONT_MATTER_KEYS)) {
            /** @type {Record<string, unknown>} */ attrs[key] = undefined;
        }
        const markdown = mergeFrontMatterText(plan.markdown, attrs);
        await writePlanDocumentAndController({
            projectRoot: cwd,
            planName,
            operation: "collaboration_clear",
            markdown,
            controllerUpdates: pickControllerState(attrs),
            expectedRevision: plan.revision,
            expectedControllerRevision: plan.controllerRevision,
        });
        return (await prepareControllerMetadata(plan.path, parsePlanFrontMatter(planDocumentMarkdown(markdown)).attrs))
            .attrs;
    });
}

/**
 * Adopt a plain markdown file in `docs/plans/` as a RunWield Plan.
 *
 * Users write Plans in their own editors and drop them in `docs/plans/`. Such a file
 * has no Front Matter, and every read path already tolerates that — parsing
 * yields defaults so nothing panics. What it must not stay is anonymous: without
 * durable metadata it has no identity, no status, and no place in the lifecycle.
 *
 * This is the one place that writes metadata into such a file, and it only ever
 * runs from a deliberate user action (`/load-plan`), never from a listing. The
 * body is preserved byte for byte — the user owns it. `createdAt` comes from the
 * file's own creation time rather than the clock, because the Plan existed before
 * RunWield learned about it and its age is real history.
 *
 * Idempotent: a file that already has Front Matter is returned untouched, so
 * loading a Plan twice cannot rewrite metadata the lifecycle has since set.
 *
 * @param {string} cwd
 * @param {string} planName
 * @param {{ idGenerator?: () => string, now?: () => Date }} [options]
 * @returns {Promise<{ resource: PlanResource, onboarded: boolean }>}
 */
export async function onboardExternalPlan(
    cwd: string,
    planName: string,
    options: OnboardExternalPlanOptions = {},
): Promise<OnboardExternalPlanResult> {
    if (checkoutPlanAccess.requiresWorkflow(cwd))
        return await checkoutPlanAccess.withWorkflow(cwd, planName, () => onboardExternalPlan(cwd, planName, options));
    if (currentPackageProject()) return { resource: await ensurePlanIdentity(cwd, planName), onboarded: false };
    const { name } = canonicalizeStoredPlanName(planName);
    const existing = await loadPlan(cwd, name);
    if (!existing) throw new Error(`Plan not found: ${planName}`);
    if (existing.hasFrontMatter) {
        return {
            resource: await ensurePlanIdentity(cwd, name, { idGenerator: options.idGenerator }),
            onboarded: false,
        };
    }

    const fileCreatedAt = await fsStat(existing.path)
        .then((info) => (info.birthtimeMs > 0 ? info.birthtime : info.mtime))
        .catch(() => null);
    const now = options.now ? options.now() : new Date();
    return await withPlanCatalogLock(cwd, async () => {
        const resource = await withPlanLock(cwd, name, async () => {
            const plan = await prepareStoredPlan(cwd, name);
            if (!plan) throw new Error(`Plan not found: ${planName}`);
            // Re-checked under the lock: another onboarding may have won the race, and
            // adopting twice would overwrite the identity the first one established.
            if (plan.hasFrontMatter) return null;
            const markdown = injectFrontMatter(plan.markdown, {
                affectedPaths: [],
                createdAt: (fileCreatedAt || now).toISOString(),
                updatedAt: now.toISOString(),
                status: "draft",
                origin: "external",
            });
            await writeControllerState(cwd, { planName: name }, { updatedAt: now.toISOString() });
            await writePlanMarkdownWithRevision(plan.path, markdown, plan.revision);
            return true;
        });
        // planId generation belongs to the identity writer, which already handles
        // collision retry against the whole catalog. Onboarding sets the metadata that
        // makes this file a Plan; that call gives it a durable id.
        return {
            resource: await ensurePlanIdentityLocked(cwd, name, {
                idGenerator: options.idGenerator,
                onboardExternal: true,
            }),
            onboarded: Boolean(resource),
        };
    });
}

/**
 * Save only the markdown body while preserving the exact raw front matter block.
 * @param {string} cwd
 * @param {string} planId
 * @param {string} newBody
 * @param {string} expectedBodyHash
 * @param {PlanWriteOptions} [options]
 * @returns {Promise<PlanBodyResource>}
 */
export async function savePlanBodyById(
    cwd: string,
    planId: string,
    newBody: string,
    expectedBodyHash: string,
    options: PlanWriteOptions = {},
): Promise<PlanBodyResource> {
    if (!currentPackageProject() && inspectLocalHomeStore(cwd).kind === "local")
        return await withLocalProjectAction(cwd, () =>
            savePlanBodyById(cwd, planId, newBody, expectedBodyHash, options),
        );
    if (currentPackageProject()) {
        return await readLocalHomeStore(
            cwd,
            () =>
                projectPlanDocuments.forOwner(currentPackageProject()!).saveBodyById(planId, {
                    body: newBody,
                    expectedBodyHash,
                    expectedRevision: options.expectedRevision,
                    collaborationLockBypass: options.collaborationLockBypass,
                }),
            () => {
                throw new PlanNotFoundError(planId);
            },
        );
    }
    await prepareWorktreeRegistry(cwd);
    return await saveRetainedCheckoutBodyById(cwd, planId, {
        body: newBody,
        expectedBodyHash,
        expectedRevision: options.expectedRevision,
        collaborationLockBypass: options.collaborationLockBypass,
    });
}

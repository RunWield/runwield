import { checkoutPlanAccess } from "./checkout-access.ts";
import type { ProjectIdentity } from "@runwield/projects";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { withPlanCatalogLock, withPlanLock } from "./checkout-locks.ts";
import {
    prepareStoredPlan,
    writePlanMarkdownWithRevision,
    type PlanIdentityPrecondition,
} from "./checkout-plan-writes.ts";
import { assertSharedPlanWriteAllowed } from "./collaboration-lock.ts";
import {
    canonicalizeStoredPlanName,
    getPlanRevisionForText,
    isHiddenPlanName,
    mergeFrontMatterText,
    normalizePlanId,
    parsePlanFrontMatter,
    planDocumentMarkdown,
    PLANS_DIR_NAME,
} from "./format.ts";
import { selectedPackage } from "./lifecycle-metadata.ts";
import {
    assertNoDuplicatePlanIds,
    groupExistingPlanIds,
    listPlans,
    type PlanResource,
} from "./project-plan-catalog.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";
import {
    assertControllerDocumentAvailable,
    bindControllerPlanIdentity,
    finishControllerPlanIdentity,
    listControllerDocumentWorktrees,
} from "./workflow-controller.ts";

interface EnsurePlanIdentityLockedOptions extends PlanIdentityPrecondition {
    idGenerator?: () => string;
    reservedPlanIds?: Set<string>;
    collaborationLockBypass?: symbol;
    onboardExternal?: boolean;
    retainedCheckout?: ProjectIdentity;
}

interface RetainedIdentityVersion extends PlanResource {
    controllerRevision: number;
}

/** Ensure a single saved Plan has a durable planId. */
export async function ensurePlanIdentityLocked(
    cwd: string,
    planName: string,
    options: EnsurePlanIdentityLockedOptions = {},
): Promise<PlanResource> {
    const { controllerRevision: _revision, ...resource } = await ensureRetainedIdentityVersionLocked(
        cwd,
        planName,
        options,
    );
    return resource;
}

async function ensureRetainedIdentityVersionLocked(
    cwd: string,
    planName: string,
    options: EnsurePlanIdentityLockedOptions,
): Promise<RetainedIdentityVersion> {
    const { name } = canonicalizeStoredPlanName(planName);
    const assign = async () => {
        const plan = await prepareStoredPlan(cwd, name, options);
        if (!plan) throw new Error(`Plan not found: ${planName}`);
        if (isHiddenPlanName(name)) {
            throw new Error(`Plan is archived or hidden and cannot be assigned a planId: ${name}`);
        }

        const attempts = await listControllerDocumentWorktrees(cwd);
        const registered = attempts.filter((attempt) => attempt.planName === name);
        for (const entry of registered) assertControllerDocumentAvailable(entry);
        if (registered.length > 1) {
            throw new Error(
                `Registered Plan ${name} has ambiguous document authority. Your files have not been changed.`,
            );
        }
        const registeredPlanId = normalizePlanId(registered[0]?.planId);
        let planId = normalizePlanId(plan.attrs.planId);
        if (registeredPlanId && planId && registeredPlanId !== planId) {
            throw new Error(
                `Registered Plan ${name} does not match the saved Plan ID. Your files have not been changed.`,
            );
        }
        if (
            registeredPlanId &&
            attempts.some(
                (attempt) => attempt.planName !== name && normalizePlanId(attempt.planId) === registeredPlanId,
            )
        ) {
            throw new Error(
                `Registered Plan ID ${registeredPlanId} belongs to multiple Plans. Your files have not been changed.`,
            );
        }
        const plans = await listPlans(cwd);
        const byId = groupExistingPlanIds(plans);
        assertNoDuplicatePlanIds(byId);
        if (registeredPlanId && byId.get(registeredPlanId)?.some((other) => other.name !== name)) {
            throw new Error(
                `Registered Plan ID ${registeredPlanId} belongs to another Plan. Your files have not been changed.`,
            );
        }
        const reservedPlanIds = options.reservedPlanIds || new Set(byId.keys());
        // Registry IDs are already assigned identities, not just collision reservations.
        // Reserve them even when their document is missing from the catalog.
        for (const attempt of attempts) {
            const id = normalizePlanId(attempt.planId);
            if (id) reservedPlanIds.add(id);
        }
        const idGenerator = options.idGenerator || (() => crypto.randomUUID());
        let markdown = plan.markdown;
        let attrs = { ...plan.attrs, planId };
        let controllerRevision = plan.controllerRevision;

        // A file with no Front Matter has not been onboarded, and a listing is not
        // consent to onboard it. Backfilling here would let opening a Plan Board or
        // reading the worktree registry stamp RunWield metadata into a markdown file
        // the user merely dropped in docs/plans/. Onboarding is deliberate: see
        // onboardExternalPlan(), which /load-plan calls.
        if (!plan.hasFrontMatter && !options.onboardExternal) {
            return {
                planName: name,
                name,
                relativePath: `${PLANS_DIR_NAME}/${name}.md`,
                path: plan.path,
                planId: "",
                attrs: plan.attrs,
                body: plan.body,
                markdown: plan.markdown,
                revision: plan.revision,
                controllerRevision,
            };
        }

        if (!planId) {
            planId = registeredPlanId;
            if (!planId) {
                do {
                    planId = normalizePlanId(idGenerator());
                } while (!planId || reservedPlanIds.has(planId));
            }
            assertSharedPlanWriteAllowed(plan.attrs, options);
            attrs = { ...plan.attrs, planId };
            const controller = await bindControllerPlanIdentity(cwd, { planName: name, planId });
            controllerRevision = controller?.revision ?? 0;
            markdown = planDocumentMarkdown(mergeFrontMatterText(plan.markdown, { planId }));
            await writePlanMarkdownWithRevision(plan.path, markdown, plan.revision);
        }

        await finishControllerPlanIdentity(cwd, { planName: name, planId });

        return {
            planName: name,
            name,
            relativePath: `${PLANS_DIR_NAME}/${name}.md`,
            path: plan.path,
            planId,
            attrs: attrs,
            body: parsePlanFrontMatter(markdown).body,
            markdown,
            revision: await getPlanRevisionForText(markdown),
            controllerRevision,
        };
    };
    return await withPlanLock(cwd, name, assign, options.retainedCheckout);
}

/** Assign the identity for the exact anonymous definition write and carry its committed version. */
export async function assignRetainedSubmissionIdentity(
    cwd: string,
    planName: string,
    expectedAnonymousRevision: string,
    retainedCheckout: ProjectIdentity,
) {
    return await withPlanCatalogLock(
        cwd,
        () => ensureRetainedIdentityVersionLocked(cwd, planName, { expectedAnonymousRevision, retainedCheckout }),
        retainedCheckout,
    );
}

/** Ensure a single saved Plan has a durable planId under the shared catalog and Plan locks. */
export async function ensurePlanIdentity(
    cwd: string,
    planName: string,
    options: EnsurePlanIdentityLockedOptions = {},
): Promise<PlanResource> {
    if (
        options.expectedAnonymousRevision !== undefined &&
        (currentPackageProject() || checkoutPlanAccess.requiresWorkflow(cwd))
    )
        throw new Error("The reviewed anonymous Plan is no longer owned by its retained checkout.");
    if (checkoutPlanAccess.requiresWorkflow(cwd))
        return await checkoutPlanAccess.withWorkflow(
            cwd,
            planName,
            () => ensurePlanIdentity(cwd, planName, options),
            options.expectedPlanId,
        );
    if (currentPackageProject()) {
        const target = options.expectedPlanId ? { planId: options.expectedPlanId, expectedName: planName } : planName;
        return await checkoutPlanDocuments.open(cwd).evidenceById((await selectedPackage(target)).metadata.planId);
    }
    return await withPlanCatalogLock(
        cwd,
        () => ensurePlanIdentityLocked(cwd, planName, options),
        options.retainedCheckout,
    );
}

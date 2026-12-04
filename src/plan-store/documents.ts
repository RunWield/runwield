import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { readLocalHomeStore } from "@runwield/plans/local-plan-owner";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import { currentPackageProject, currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { StalePlanWriteError } from "@runwield/plans/store";
import { projectPlanDocuments, type PlanDocumentView } from "@runwield/plans/project-plan-documents";
import { isPlanId } from "@runwield/plans/format";
import {
    assertSharedPlanWriteAllowed,
    isSharedPlanLocked,
    type CollaborationWriteOptions,
} from "@runwield/plans/collaboration-lock";
import { readManagedDocument, saveManagedDocument, saveManagedProse } from "@runwield/plans/managed-plan-documents";

export async function saveReviewedPlanDocument(planName: string, before: string, after: string): Promise<void> {
    const owner = currentPackageProject();
    if (!owner) throw new Error("Package authority requires explicit admission.");
    await projectPlanDocuments
        .forOwner(owner)
        .saveReviewedPlanDocument(planName, before, after, currentPackageSelection());
}

export async function readPlanDocuments(planId: string, name = "context.md"): Promise<PlanDocumentView> {
    if (managedPlanStoreActive()) return await readManagedDocument(planId, name);
    const owner = currentPackageProject();
    if (!owner) throw new Error("Package authority requires explicit admission.");
    return await projectPlanDocuments.forOwner(owner).readPlanDocuments(planId, name);
}

export async function savePlanDocument(
    planId: string,
    name: string,
    revision: string,
    body: string,
    options: CollaborationWriteOptions = {},
): Promise<PlanDocumentView> {
    if (managedPlanStoreActive()) return await saveManagedDocument(planId, name, revision, body);
    const owner = currentPackageProject();
    if (!owner) throw new Error("Plan document access requires Project admission.");
    return await projectPlanDocuments.forOwner(owner).savePlanDocument(planId, name, revision, body, options);
}

export async function readPlanDocumentLink(
    planId: string,
    target: string,
    context: "package" | "editor" = "package",
): Promise<PlanDocumentView | null> {
    const owner = currentPackageProject();
    if (!owner) return null;
    const link = await projectPlanDocuments.forOwner(owner).resolvePlanDocumentLink(planId, target);
    if (!link) return null;
    if (context === "editor" && link.resource === "context.md") {
        if (!isPlanId(link.planId)) throw new Error("Linked Plan is missing its durable ID.");
        const { readLocalPlanEditor } = await import("./resources.ts");
        return (await readLocalPlanEditor(owner, link.planId, { activeOnly: false })).document;
    }
    return await readPlanDocuments(link.planId, link.resource);
}

export interface PlanDocumentIdentity {
    planId: string;
    planName: string;
}
/** Read one Plan resource through its admitted source, including retained execution documents. */
export async function readPlanResource(cwd: string, identity: PlanDocumentIdentity, resource = "context.md") {
    if (managedPlanStoreActive()) return await readManagedDocument(identity.planId, resource, cwd);

    return await readLocalHomeStore(
        cwd,
        async () => {
            if (currentPackageProject()) return await readPlanDocuments(identity.planId, resource);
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

/** Replace prose against an observed revision while preserving all owner metadata. */
export async function savePlanProse(cwd: string, name: string, body: string, expectedRevision: string) {
    if (managedPlanStoreActive()) return await saveManagedProse(cwd, name, body, expectedRevision);
    const { writePlanMarkdownWithRevisionLocked } = await import("../plan-store.ts");
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const { splitPlanMarkdownBody } = await import("@runwield/plans/format");
    return await checkoutPlanAccess.withWorkflow(cwd, name, async () => {
        if (currentPackageProject()) {
            return await readLocalHomeStore(
                cwd,
                () =>
                    projectPlanDocuments
                        .forOwner(currentPackageProject()!)
                        .saveProse(name, body, expectedRevision, currentPackageSelection()),
                () => {
                    throw new StalePlanWriteError(expectedRevision, "missing");
                },
            );
        }
        const current = await checkoutPlanDocuments.open(cwd).load(name);
        if (!current || current.revision !== expectedRevision)
            throw new StalePlanWriteError(expectedRevision, current?.revision || "missing");
        assertSharedPlanWriteAllowed(current.attrs);
        const { frontMatterBlock } = splitPlanMarkdownBody(current.markdown);
        const markdown = `${frontMatterBlock}${body}`;
        return await writePlanMarkdownWithRevisionLocked(cwd, name, current.path, markdown, expectedRevision);
    });
}

/** Preserve the selected draft when planning obtains a retained writable checkout. */
export async function preparePlanRepairDraft(cwd: string, name: string) {
    const { resolveWorkflowPlanLocation } = await import("./location.ts");
    const { prepareSessionPlanningWorktree } = await import("../shared/workflow/session-planning-worktree.ts");
    const { writePlanMarkdownWithRevisionLocked } = await import("../plan-store.ts");
    const source = await resolveWorkflowPlanLocation(cwd, name, { readOnly: true });
    if (!source.planningNotStarted) return source;
    const writable = await prepareSessionPlanningWorktree(cwd, name);
    if (source.plan && !source.publishedSnapshot && writable.plan) {
        await writePlanMarkdownWithRevisionLocked(
            writable.documentRoot,
            name,
            writable.plan.path,
            source.plan.markdown,
            writable.plan.revision,
        );
        writable.plan = await checkoutPlanDocuments.open(writable.documentRoot).load(name);
    }
    return writable;
}

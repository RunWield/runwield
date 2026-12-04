import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { randomUUID } from "node:crypto";
import {
    appendGeneratedManualQaSection,
    epicArtifactDocument,
    hasManualQaSection,
    packageArtifactFiles,
    readActiveArtifactPackage,
    readVersionedCheckoutEpicArtifact,
    saveVersionedCheckoutEpicArtifact,
    writeCheckoutEpicArtifact,
} from "./artifact-files.ts";
import {
    decodePackageMarkdown,
    EPIC_MANUAL_QA_FILE_NAME,
    isEpicArtifactName,
    planArtifactReference,
    splitPlanName,
    type EpicArtifactName,
    type PlanId,
} from "./format.ts";
import { plans, type PlanFrontMatter } from "./index.ts";
import { readActiveProjectPlan } from "./active-plan-catalog.ts";
import { openImportedPlanRecovery } from "./imported-publication.ts";
import { withOrderedTransitionResources, withPlanLock } from "./checkout-locks.ts";
import { loadPlan } from "./checkout-plan-read.ts";
import { prepareManualQaSection } from "./manual-qa.ts";
import type { bindProjectPlanStore } from "./project-store-binding.ts";
import { lookupLocalPlanWorkflow, readSettledWorkflowCatalog, withPackageWorkflow } from "./project-workflow-access.ts";
import { mutateManagedPlan, readManagedActivePlanById } from "./managed-plan-client.ts";
import { readManagedDocument } from "./managed-plan-documents.ts";
import { selectManagedPlan } from "./managed-plan-review.ts";
import { managedPlanStoreActive, withManagedProjectConnection } from "./managed-project-connection.ts";
import { currentPackageProject, currentPackageSelection, preparePackageWorkflow } from "./project-workflow-scope.ts";
import { PlanNotFoundError, ProjectStorePreconditionError, StalePlanWriteError } from "./store-errors.ts";
import type { ManualQaSection, ProjectPlanArtifacts } from "./store.ts";

function requireArtifactName(name: string): EpicArtifactName {
    if (!isEpicArtifactName(name)) throw new Error(`Unknown Epic Artifact: ${name}`);
    return name;
}

async function managedPlan(cwd: string, planId: PlanId) {
    if (!plans.identity.isValid(planId)) throw new Error("Plan artifact access requires a durable Plan ID.");
    const plan = await readManagedActivePlanById(cwd, planId);
    if (!plan || plan.planId !== planId) throw new PlanNotFoundError(planId);
    return plan;
}

async function managedEpic(cwd: string, planId: PlanId) {
    const epic = await managedPlan(cwd, planId);
    if (epic.attrs.classification !== "PROJECT") throw new Error(`${epic.name} is not an Epic Plan.`);
    return epic;
}

async function readManagedArtifact(cwd: string, planId: PlanId, name: EpicArtifactName) {
    const context = await readManagedDocument(planId, "context.md", cwd, "read");
    if (!context.documents.some((document) => document.name === name)) return null;
    const document = await readManagedDocument(planId, name, cwd, "read");
    return epicArtifactDocument(planId, name, document);
}

async function saveManagedArtifact(
    cwd: string,
    planId: PlanId,
    name: EpicArtifactName,
    body: string,
    observedRevision: string,
    expectedRevision?: string,
) {
    return await withManagedProjectConnection(async () => {
        const revision = expectedRevision ?? observedRevision;
        try {
            const outcome = await mutateManagedPlan(
                cwd,
                {
                    kind: "save-epic-artifact",
                    operationId: randomUUID(),
                    planId,
                    expectedRevision: revision,
                    resource: name,
                    body,
                },
                expectedRevision === undefined ? "observed" : "explicit",
            );
            if (!outcome.revision) throw new Error("Managed Epic artifact save has no revision.");
            return epicArtifactDocument(planId, name, {
                body: decodePackageMarkdown(new TextEncoder().encode(body)),
                revision: outcome.revision,
            });
        } catch (error) {
            if (!(error instanceof ProjectStorePreconditionError)) throw error;
            const current = await readManagedActivePlanById(cwd, planId);
            throw new StalePlanWriteError(revision, current?.revision ?? "missing");
        }
    });
}

async function requireManagedFamily(cwd: string, epicId: PlanId, childId: PlanId) {
    const [epic, child] = await Promise.all([managedEpic(cwd, epicId), managedPlan(cwd, childId)]);
    if (child.attrs.parentPlan !== epic.name)
        throw new Error(`Child Plan ${child.name} is not linked to Epic ${epic.name}.`);
}

async function appendManagedQa(cwd: string, epicId: PlanId, childId: PlanId, section: ManualQaSection) {
    await requireManagedFamily(cwd, epicId, childId);
    return await withManagedProjectConnection(async () => {
        const parent = await selectManagedPlan(cwd, epicId, true);
        const child = await selectManagedPlan(cwd, childId, true);
        const result = await mutateManagedPlan(cwd, {
            kind: "append-epic-qa",
            operationId: randomUUID(),
            planId: epicId,
            expectedRevision: parent.revision,
            childPlanId: childId,
            childRevision: child.revision,
            childHeading: section.childHeading,
            checklistMarkdown: section.checklistMarkdown,
        });
        return result.qaStatus ?? "recorded";
    });
}

async function appendLocalQa(
    cwd: string,
    identity: ProjectStoreIdentity,
    epicId: PlanId,
    childId: PlanId,
    section: ManualQaSection,
) {
    const append = () => appendGeneratedManualQaSection(epicId, childId, section);
    if (currentPackageSelection()) return await append();
    const child = await readActiveArtifactPackage(identity, childId);
    if (child.metadata.references.legacyImport && !child.metadata.workflow?.legacySettlement) {
        const epic = await readActiveArtifactPackage(identity, epicId);
        const selection = await readSettledWorkflowCatalog(identity, () =>
            lookupLocalPlanWorkflow(identity, childId, true),
        );
        return await withPackageWorkflow(
            cwd,
            selection,
            async () => {
                if (currentPackageProject()) return await append();
                return await appendCheckoutQa(
                    cwd,
                    { name: epic.metadata.name, attrs: { planId: epicId } },
                    { name: child.metadata.name, attrs: { planId: childId } },
                    section,
                );
            },
            child.metadata.name,
        );
    }
    await readActiveArtifactPackage(identity, epicId);
    const { runSelected } = await preparePackageWorkflow(
        cwd,
        { identity, planId: childId, expectedRevision: child.metadata.revision },
        child.metadata.name,
    );
    return await runSelected(append);
}

/** Artifact operations use the owner scope verified by the Project binding. */
async function readProjectPlanArtifact(cwd: string, planId: PlanId, requested: EpicArtifactName) {
    const name = requireArtifactName(requested);
    if (managedPlanStoreActive()) {
        await managedEpic(cwd, planId);
        return await readManagedArtifact(cwd, planId, name);
    }
    const owner = currentPackageProject();
    if (owner) return await packageArtifactFiles(owner).read(planId, name);
    const plan = await retainedPlanById(cwd, planId);
    assertEpic(plan);
    const content = await readVersionedCheckoutEpicArtifact(cwd, plan.name, name, plan.revision);
    return content ? epicArtifactDocument(planId, name, content) : null;
}

async function saveProjectPlanArtifact(
    cwd: string,
    planId: PlanId,
    requested: EpicArtifactName,
    body: string,
    expectedRevision?: string,
) {
    const name = requireArtifactName(requested);
    if (managedPlanStoreActive()) {
        const epic = await managedEpic(cwd, planId);
        return await saveManagedArtifact(cwd, planId, name, body, epic.revision, expectedRevision);
    }
    const owner = currentPackageProject();
    if (owner) return await packageArtifactFiles(owner).save(planId, name, body, expectedRevision);
    const plan = await retainedPlanById(cwd, planId);
    const saved = await saveCheckoutArtifact(cwd, plan, name, body, expectedRevision);
    return epicArtifactDocument(planId, name, saved);
}

/** Read the same name-keyed checklist that an unsettled imported child appends to. */
async function findImportedQa(cwd: string, owner: ProjectStoreIdentity, epicId: PlanId, childId: PlanId) {
    if (projects.home.isOwner(owner) || currentPackageSelection()) return;
    const child = await readActiveArtifactPackage(owner, childId);
    const recovery = await openImportedPlanRecovery(owner, child);
    if (!recovery) return;
    const epic = await readActiveArtifactPackage(owner, epicId);
    return await withProjectRuntimeReadScope(() =>
        recovery.withOriginalCheckout(async () => {
            await recovery.assertOriginalDocumentAvailable();
            const [parent, member] = await Promise.all([
                reloadCheckoutQaPlan(cwd, { name: epic.metadata.name, attrs: { planId: epicId } }),
                reloadCheckoutQaPlan(cwd, { name: child.metadata.name, attrs: { planId: childId } }),
            ]);
            return await findCheckoutQa(cwd, parent, member);
        }),
    );
}

async function findProjectManualQaSection(cwd: string, epicId: PlanId, childId: PlanId) {
    if (managedPlanStoreActive()) {
        await requireManagedFamily(cwd, epicId, childId);
        const existing = await readManagedArtifact(cwd, epicId, EPIC_MANUAL_QA_FILE_NAME);
        return {
            exists: hasManualQaSection(existing?.body ?? null, childId),
            relativePath: planArtifactReference(epicId, EPIC_MANUAL_QA_FILE_NAME),
        };
    }
    const owner = currentPackageProject();
    if (owner) {
        const retained = await findImportedQa(cwd, owner, epicId, childId);
        if (retained === undefined) return await packageArtifactFiles(owner).findManualQaSection(epicId, childId);
        return { exists: retained, relativePath: planArtifactReference(epicId, EPIC_MANUAL_QA_FILE_NAME) };
    }
    const [epic, child] = await Promise.all([retainedPlanById(cwd, epicId), retainedPlanById(cwd, childId)]);
    return {
        exists: await findCheckoutQa(cwd, epic, child),
        relativePath: planArtifactReference(epicId, EPIC_MANUAL_QA_FILE_NAME),
    };
}

async function appendProjectManualQaSection(cwd: string, epicId: PlanId, childId: PlanId, section: ManualQaSection) {
    if (managedPlanStoreActive()) return await appendManagedQa(cwd, epicId, childId, section);
    const owner = currentPackageProject();
    if (owner) return await appendLocalQa(cwd, owner, epicId, childId, section);
    const [epic, child] = await Promise.all([retainedPlanById(cwd, epicId), retainedPlanById(cwd, childId)]);
    return await appendCheckoutQa(cwd, epic, child, section);
}

interface CheckoutPlanIdentity {
    name: string;
    attrs: Pick<PlanFrontMatter, "planId">;
    revision?: string;
}

export interface ArtifactPlanIdentity extends CheckoutPlanIdentity {
    attrs: Pick<PlanFrontMatter, "classification" | "planId" | "parentPlan">;
    revision: string;
}

function assertEpic(plan: ArtifactPlanIdentity): void {
    if (plan.attrs.classification !== "PROJECT") throw new Error(`${plan.name} is not an Epic Plan.`);
}

async function retainedPlanById(cwd: string, planId: PlanId): Promise<ArtifactPlanIdentity> {
    if (!plans.identity.isValid(planId)) throw new Error("Plan artifact access requires a durable Plan ID.");
    return await readActiveProjectPlan(cwd, planId);
}

export async function saveCheckoutArtifact(
    cwd: string,
    plan: ArtifactPlanIdentity,
    name: EpicArtifactName,
    body: string,
    expectedRevision?: string,
) {
    assertEpic(plan);
    return await withPlanLock(cwd, plan.name, async () => {
        const current = await loadPlan(cwd, plan.name);
        if (!current || current.attrs.planId !== plan.attrs.planId) throw new PlanNotFoundError(plan.name);
        assertEpic({ ...current, name: plan.name });
        return await saveVersionedCheckoutEpicArtifact(cwd, plan.name, name, current.revision, body, expectedRevision);
    });
}

function assertEpicFamily(epic: ArtifactPlanIdentity, child: ArtifactPlanIdentity): void {
    assertEpic(epic);
    const [first, ...rest] = splitPlanName(epic.name);
    const childSegments = splitPlanName(child.name);
    if (
        child.attrs.parentPlan !== epic.name ||
        rest.length !== 0 ||
        childSegments.length !== 2 ||
        childSegments[0] !== first
    )
        throw new Error(`Child Plan ${child.name} is not linked to Epic ${epic.name}.`);
}

export async function findCheckoutQa(cwd: string, epic: ArtifactPlanIdentity, child: ArtifactPlanIdentity) {
    assertEpicFamily(epic, child);
    const existing = await readVersionedCheckoutEpicArtifact(cwd, epic.name, EPIC_MANUAL_QA_FILE_NAME, epic.revision);
    return hasManualQaSection(existing?.body ?? null, child.name);
}

async function reloadCheckoutQaPlan(cwd: string, observed: CheckoutPlanIdentity): Promise<ArtifactPlanIdentity> {
    const current = await loadPlan(cwd, observed.name);
    if (
        !current ||
        current.attrs.planId !== observed.attrs.planId ||
        (!observed.attrs.planId && current.revision !== observed.revision)
    )
        throw new Error(`Plan ${observed.name} changed before QA preparation.`);
    return { ...current, name: observed.name };
}

export async function appendCheckoutQa(
    cwd: string,
    epic: CheckoutPlanIdentity,
    child: CheckoutPlanIdentity,
    section: ManualQaSection,
): Promise<"recorded" | "already_present"> {
    return await withOrderedTransitionResources(
        cwd,
        [
            { kind: "plan", id: epic.name },
            { kind: "plan", id: child.name },
        ],
        async () => {
            const parent = await reloadCheckoutQaPlan(cwd, epic);
            const currentChild = await reloadCheckoutQaPlan(cwd, child);
            assertEpicFamily(parent, currentChild);
            const existing = await readVersionedCheckoutEpicArtifact(
                cwd,
                parent.name,
                EPIC_MANUAL_QA_FILE_NAME,
                parent.revision,
            );
            const body = prepareManualQaSection(
                existing?.body ?? null,
                parent.name,
                currentChild.name,
                currentChild.name,
                section,
            );
            if (body === null) return "already_present";
            await writeCheckoutEpicArtifact(cwd, parent.name, EPIC_MANUAL_QA_FILE_NAME, body);
            return "recorded";
        },
    );
}

/** Bind artifact operations to the same Project and personal owner as the rest of the store. */
export function bindProjectPlanArtifacts(run: ReturnType<typeof bindProjectPlanStore>): ProjectPlanArtifacts {
    return {
        read: (planId, name) => run((cwd) => readProjectPlanArtifact(cwd, planId, name), "retained"),
        save: (planId, name, body, expectedRevision) =>
            run((cwd) => saveProjectPlanArtifact(cwd, planId, name, body, expectedRevision), "retained"),
        findManualQaSection: (epicId, childId) =>
            run((cwd) => findProjectManualQaSection(cwd, epicId, childId), "retained"),
        appendManualQaSection: (epicId, childId, section) =>
            run(
                async (cwd) => ({
                    status: await appendProjectManualQaSection(cwd, epicId, childId, section),
                    relativePath: planArtifactReference(epicId, EPIC_MANUAL_QA_FILE_NAME),
                }),
                "retained",
            ),
    };
}

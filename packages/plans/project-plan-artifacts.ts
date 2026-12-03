import { randomUUID } from "node:crypto";
import {
    appendGeneratedManualQaSection,
    epicArtifactDocument,
    hasManualQaSection,
    packageArtifactFiles,
    readActiveArtifactPackage,
} from "./artifact-files.ts";
import {
    decodePackageMarkdown,
    EPIC_MANUAL_QA_FILE_NAME,
    isEpicArtifactName,
    planArtifactReference,
    type EpicArtifactName,
    type PlanId,
} from "./format.ts";
import { plans } from "./index.ts";
import { mutateManagedPlan, readManagedActivePlanById } from "./managed-plan-client.ts";
import { readManagedDocument } from "./managed-plan-documents.ts";
import { selectManagedPlan } from "./managed-plan-review.ts";
import { managedPlanStoreActive, withManagedProjectConnection } from "./managed-project-connection.ts";
import { currentPackageProject, currentPackageSelection, preparePackageWorkflow } from "./project-workflow-scope.ts";
import { PlanNotFoundError, ProjectStorePreconditionError, StalePlanWriteError } from "./store-errors.ts";
import type { ManualQaSection, ManualQaSectionAppend, ManualQaSectionLookup, ProjectPlanArtifact } from "./store.ts";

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

function localOwner() {
    const owner = currentPackageProject();
    if (!owner) throw new Error("Epic artifacts require the admitted Plan.");
    return owner;
}

async function appendLocalQa(cwd: string, epicId: PlanId, childId: PlanId, section: ManualQaSection) {
    const append = () => appendGeneratedManualQaSection(epicId, childId, section);
    if (currentPackageSelection()) return await append();
    const identity = localOwner();
    const [, child] = await Promise.all([
        readActiveArtifactPackage(identity, epicId),
        readActiveArtifactPackage(identity, childId),
    ]);
    const { runSelected } = await preparePackageWorkflow(
        cwd,
        { identity, planId: childId, expectedRevision: child.metadata.revision },
        child.metadata.name,
    );
    return await runSelected(append);
}

/** Operations run within an admitted Project store scope. */
export async function readProjectPlanArtifact(
    cwd: string,
    planId: PlanId,
    requested: EpicArtifactName,
): Promise<ProjectPlanArtifact | null> {
    const name = requireArtifactName(requested);
    if (!managedPlanStoreActive()) return await packageArtifactFiles(localOwner()).read(planId, name);
    await managedEpic(cwd, planId);
    return await readManagedArtifact(cwd, planId, name);
}

export async function saveProjectPlanArtifact(
    cwd: string,
    planId: PlanId,
    requested: EpicArtifactName,
    body: string,
    expectedRevision?: string,
): Promise<ProjectPlanArtifact> {
    const name = requireArtifactName(requested);
    if (!managedPlanStoreActive())
        return await packageArtifactFiles(localOwner()).save(planId, name, body, expectedRevision);
    const epic = await managedEpic(cwd, planId);
    return await saveManagedArtifact(cwd, planId, name, body, epic.revision, expectedRevision);
}

export async function findProjectManualQaSection(
    cwd: string,
    epicId: PlanId,
    childId: PlanId,
): Promise<ManualQaSectionLookup> {
    if (!managedPlanStoreActive()) return await packageArtifactFiles(localOwner()).findManualQaSection(epicId, childId);
    await requireManagedFamily(cwd, epicId, childId);
    const existing = await readManagedArtifact(cwd, epicId, EPIC_MANUAL_QA_FILE_NAME);
    return {
        exists: hasManualQaSection(existing?.body ?? null, childId),
        relativePath: planArtifactReference(epicId, EPIC_MANUAL_QA_FILE_NAME),
    };
}

export async function appendProjectManualQaSection(
    cwd: string,
    epicId: PlanId,
    childId: PlanId,
    section: ManualQaSection,
): Promise<ManualQaSectionAppend> {
    const status = managedPlanStoreActive()
        ? await appendManagedQa(cwd, epicId, childId, section)
        : await appendLocalQa(cwd, epicId, childId, section);
    return { status, relativePath: planArtifactReference(epicId, EPIC_MANUAL_QA_FILE_NAME) };
}

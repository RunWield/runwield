import { currentPackageProject, currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import { PlanNotFoundError, type ManualQaSection, type ProjectPlanArtifacts } from "@runwield/plans/store";
import { withLocalPlanWorkflow } from "./access.ts";
import { plans, type PlanId, type PlanFrontMatter } from "@runwield/plans";
import {
    EPIC_MANUAL_QA_FILE_NAME,
    planArtifactReference,
    isEpicArtifactName,
    splitPlanName,
    type EpicArtifactName,
} from "@runwield/plans/format";
import {
    epicArtifactDocument,
    hasManualQaSection,
    prepareManualQaSection,
    readActiveArtifactPackage,
    readVersionedCheckoutEpicArtifact,
    saveVersionedCheckoutEpicArtifact,
    writeCheckoutEpicArtifact,
} from "@runwield/plans/artifact-files";
import {
    appendProjectManualQaSection,
    findProjectManualQaSection,
    readProjectPlanArtifact,
    saveProjectPlanArtifact,
} from "@runwield/plans/project-plan-artifacts";
import { findPlanById, loadPlan } from "./queries.ts";
import { withOrderedTransitionResources, withPlanLock } from "@runwield/plans/checkout-locks";
import type { bindProjectPlanStore } from "@runwield/plans/project-store-binding";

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
    const plan = await findPlanById(cwd, planId);
    if (plan.planId !== planId) throw new PlanNotFoundError(planId);
    return plan;
}

function requireArtifactName(name: string): EpicArtifactName {
    if (!isEpicArtifactName(name)) throw new Error(`Unknown Epic Artifact: ${name}`);
    return name;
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

export async function appendCheckoutQa(
    cwd: string,
    epic: CheckoutPlanIdentity,
    child: CheckoutPlanIdentity,
    section: ManualQaSection,
): Promise<"recorded" | "already_present"> {
    async function reload(observed: CheckoutPlanIdentity): Promise<ArtifactPlanIdentity> {
        const current = await loadPlan(cwd, observed.name);
        if (
            !current ||
            current.attrs.planId !== observed.attrs.planId ||
            (!observed.attrs.planId && current.revision !== observed.revision)
        )
            throw new Error(`Plan ${observed.name} changed before QA preparation.`);
        return { ...current, name: observed.name };
    }
    return await withOrderedTransitionResources(
        cwd,
        [
            { kind: "plan", id: epic.name },
            { kind: "plan", id: child.name },
        ],
        async () => {
            const parent = await reload(epic);
            const currentChild = await reload(child);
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

function usesCanonicalArtifacts() {
    return managedPlanStoreActive() || Boolean(currentPackageProject());
}

/** Retained checkout identity and imported execution routing still belong to the host workflow. */
export function checkoutPlanArtifacts(run: ReturnType<typeof bindProjectPlanStore>): ProjectPlanArtifacts {
    return {
        read: (planId, requested) =>
            run(async (cwd) => {
                if (usesCanonicalArtifacts()) return await readProjectPlanArtifact(cwd, planId, requested);
                const name = requireArtifactName(requested);
                const plan = await retainedPlanById(cwd, planId);
                assertEpic(plan);
                const content = await readVersionedCheckoutEpicArtifact(cwd, plan.name, name, plan.revision);
                return content ? epicArtifactDocument(planId, name, content) : null;
            }, "retained"),
        save: (planId, requested, body, expectedRevision) =>
            run(async (cwd) => {
                if (usesCanonicalArtifacts())
                    return await saveProjectPlanArtifact(cwd, planId, requested, body, expectedRevision);
                const name = requireArtifactName(requested);
                const saved = await saveCheckoutArtifact(
                    cwd,
                    await retainedPlanById(cwd, planId),
                    name,
                    body,
                    expectedRevision,
                );
                return epicArtifactDocument(planId, name, saved);
            }, "retained"),
        findManualQaSection: (epicId, childId) =>
            run(async (cwd) => {
                if (usesCanonicalArtifacts()) return await findProjectManualQaSection(cwd, epicId, childId);
                const [epic, child] = await Promise.all([
                    retainedPlanById(cwd, epicId),
                    retainedPlanById(cwd, childId),
                ]);
                return {
                    exists: await findCheckoutQa(cwd, epic, child),
                    relativePath: planArtifactReference(epicId, EPIC_MANUAL_QA_FILE_NAME),
                };
            }, "retained"),
        appendManualQaSection: (epicId, childId, section) =>
            run(async (cwd) => {
                const owner = currentPackageProject();
                if (managedPlanStoreActive() || currentPackageSelection())
                    return await appendProjectManualQaSection(cwd, epicId, childId, section);
                const relativePath = planArtifactReference(epicId, EPIC_MANUAL_QA_FILE_NAME);
                if (!owner) {
                    const [epic, child] = await Promise.all([
                        retainedPlanById(cwd, epicId),
                        retainedPlanById(cwd, childId),
                    ]);
                    return { status: await appendCheckoutQa(cwd, epic, child, section), relativePath };
                }
                const child = await readActiveArtifactPackage(owner, childId);
                if (!child.metadata.references.legacyImport || child.metadata.workflow?.legacySettlement)
                    return await appendProjectManualQaSection(cwd, epicId, childId, section);
                const epic = await readActiveArtifactPackage(owner, epicId);
                return await withLocalPlanWorkflow(
                    cwd,
                    child.metadata.name,
                    async () => {
                        if (currentPackageProject())
                            return await appendProjectManualQaSection(cwd, epicId, childId, section);
                        const status = await appendCheckoutQa(
                            cwd,
                            { name: epic.metadata.name, attrs: { planId: epicId } },
                            { name: child.metadata.name, attrs: { planId: childId } },
                            section,
                        );
                        return { status, relativePath };
                    },
                    childId,
                );
            }, "retained"),
    };
}

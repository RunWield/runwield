import {
    appendGeneratedManualQaSection,
    hasManualQaSection,
    packageArtifactFiles,
    readActiveArtifactPackage,
    readVersionedCheckoutEpicArtifact,
    saveVersionedCheckoutEpicArtifact,
    writeCheckoutEpicArtifact,
} from "./artifact-files.ts";
import {
    EPIC_MANUAL_QA_FILE_NAME,
    isEpicArtifactName,
    planArtifactReference,
    splitPlanName,
    type EpicArtifactName,
} from "./format.ts";
import type { PlanFrontMatter } from "./index.ts";
import { withOrderedTransitionResources, withPlanLock } from "./checkout-locks.ts";
import { loadPlan } from "./checkout-plan-read.ts";
import { prepareManualQaSection } from "./manual-qa.ts";
import type { bindProjectPlanStore } from "./project-store-binding.ts";
import { currentPackageProject, currentPackageSelection, preparePackageWorkflow } from "./project-workflow-scope.ts";
import { PlanNotFoundError } from "./store-errors.ts";
import type { ManualQaSection, ProjectPlanArtifacts } from "./store.ts";

function requireArtifactName(name: string): EpicArtifactName {
    if (!isEpicArtifactName(name)) throw new Error(`Unknown Epic Artifact: ${name}`);
    return name;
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
    const files = () => {
        const owner = currentPackageProject();
        if (!owner) throw new Error("Epic artifacts require their admitted Project.");
        return packageArtifactFiles(owner);
    };
    return {
        read: (planId, name) => run(() => files().read(planId, requireArtifactName(name)), "read"),
        save: (planId, name, body, expectedRevision) =>
            run(() => files().save(planId, requireArtifactName(name), body, expectedRevision)),
        findManualQaSection: (epicId, childId) => run(() => files().findManualQaSection(epicId, childId), "read"),
        appendManualQaSection: (epicId, childId, section) =>
            run(async (cwd) => {
                const append = () => appendGeneratedManualQaSection(epicId, childId, section);
                const owner = currentPackageProject();
                if (!owner) throw new Error("Epic artifacts require their admitted Project.");
                const current = currentPackageSelection();
                const child = await readActiveArtifactPackage(owner, childId);
                const status =
                    current?.planId === childId
                        ? await append()
                        : await (
                              await preparePackageWorkflow(cwd, {
                                  identity: owner,
                                  planId: childId,
                                  expectedRevision: child.metadata.revision,
                              })
                          ).runSelected(append);
                return {
                    status,
                    relativePath: planArtifactReference(epicId, EPIC_MANUAL_QA_FILE_NAME),
                };
            }, "workflow-read"),
    };
}

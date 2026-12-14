import { checkoutPlanDocuments } from "../checkout-plan-documents.ts";
import { withPlanCatalogLock, withPlanLock } from "../checkout-locks.ts";
import { updateArchivedPlanFrontMatter, updatePlanFrontMatter } from "../checkout-plan-writes.ts";
import { getPlanRevisionForText, type PlanFrontMatter } from "../format.ts";
import { packageWorkflowLocks } from "../lifecycle-metadata.ts";
import { withLocalProjectAction } from "../local-plan-owner.ts";
import { readLocalArchivedPlan } from "../project-plan-catalog.ts";
import { currentPackageProject } from "../project-workflow-scope.ts";
import { activeTransitionIds } from "../transition-journal.ts";
import { transitionRecovery } from "../transition-recovery.ts";
import { withLocalWorkRecordMutation } from "../work-record-store.ts";

export interface PlanRecordingSource {
    name: string;
    planId: string;
    sourceKind: "active" | "archived";
    replacedRecordId?: string;
    documentRevision?: string;
}

function withRecordingPlanLock<Result>(cwd: string, source: PlanRecordingSource, write: () => Promise<Result>) {
    if (currentPackageProject())
        return packageWorkflowLocks(
            [{ planId: source.planId, expectedName: source.sourceKind === "active" ? source.name : undefined }],
            write,
        );
    return withPlanLock(cwd, source.name, write);
}

export async function withRecordingSourceMutation<Result>(
    cwd: string,
    source: PlanRecordingSource,
    write: () => Promise<Result>,
): Promise<Result> {
    return await withLocalProjectAction(cwd, () =>
        withRecordingPlanLock(cwd, source, () => withLocalWorkRecordMutation(cwd, write)),
    );
}

/** Update a checked backlink without retiring another publication's recovery journal. */
export async function recordPlanWorkRecord(
    cwd: string,
    source: PlanRecordingSource,
    workRecord: PlanFrontMatter["workRecord"],
): Promise<void> {
    await withLocalProjectAction(cwd, () =>
        withRecordingPlanLock(cwd, source, async () => {
            const plans = checkoutPlanDocuments.open(cwd);
            const plan =
                source.sourceKind === "archived"
                    ? await plans.archived(source.planId, true)
                    : await plans.load(source.name);
            if (
                !plan ||
                plan.attrs.planId !== source.planId ||
                (source.sourceKind === "archived" && "name" in plan && plan.name !== source.name)
            )
                throw new Error("Work Record source Plan identity changed.");
            const current = plan.attrs.workRecord;
            if (current?.status === "generated" && current.recordId) {
                if (current.recordId === workRecord?.recordId) return;
                if (current.recordId !== source.replacedRecordId || !source.replacedRecordId) {
                    if (workRecord?.status === "failed") return;
                    throw new Error("Work Record source already links a different record.");
                }
            }
            if (source.documentRevision !== undefined && source.documentRevision !== plan.revision)
                throw new Error("Work Record source Plan revision changed.");
            if (source.sourceKind === "archived") {
                await updateArchivedPlanFrontMatter(
                    cwd,
                    source.name,
                    { workRecord },
                    {
                        kind: "identified",
                        planId: source.planId,
                        revision: plan.revision,
                    },
                );
                return;
            }
            const conflicts = (await transitionRecovery.list(cwd)).some(
                (record) =>
                    !activeTransitionIds().has(String(record.transitionId || "")) &&
                    (record.planName === source.name ||
                        (Array.isArray(record.resources) &&
                            record.resources.some(
                                (resource) =>
                                    resource &&
                                    typeof resource === "object" &&
                                    !Array.isArray(resource) &&
                                    resource.kind === "plan" &&
                                    resource.id === source.name,
                            ))),
            );
            if (conflicts)
                throw new Error(
                    `Plan ${source.name} has an unfinished transition; recording can retry after recovery.`,
                );
            await updatePlanFrontMatter(
                cwd,
                source.name,
                { workRecord },
                {},
                {
                    expectedRevision: plan.revision,
                    expectedControllerRevision: "controllerRevision" in plan ? plan.controllerRevision : undefined,
                    expectedPlanId: source.planId,
                },
            );
        }),
    );
}

/** Assign a reviewed archive its durable identity under the same catalog and Plan locks. */
export async function ensureArchivedPlanIdentity(cwd: string, name: string, expectedAnonymousRevision?: string) {
    return await withPlanCatalogLock(cwd, () =>
        withPlanLock(cwd, name, async () => {
            const plan = await readLocalArchivedPlan(cwd, name);
            if (!plan) throw new Error(`Archived Plan not found: ${name}`);
            if (
                expectedAnonymousRevision !== undefined &&
                (plan.name !== name ||
                    plan.attrs.planId !== undefined ||
                    (await getPlanRevisionForText(plan.markdown)) !== expectedAnonymousRevision)
            )
                throw new Error("The reviewed anonymous Plan changed. Review the current preview before recording.");
            if (plan.attrs.planId) return plan.attrs;
            return await updateArchivedPlanFrontMatter(
                cwd,
                name,
                { planId: crypto.randomUUID() },
                expectedAnonymousRevision === undefined
                    ? undefined
                    : { kind: "anonymous", revision: expectedAnonymousRevision },
            );
        }),
    );
}

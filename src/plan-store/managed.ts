import { SharedSpaceGoneError } from "@runwield/plans/plan-server";
import { isMaintainerLinkTarget, parseMaintainerPullLink } from "@runwield/plans/collaboration-pull";
import type {
    PushedPlanRevision,
    RetainedPulledPlanRevision,
    UnsharedPlan,
} from "@runwield/plans/collaboration-operation-receipts";
import {
    acknowledgeManagedMutation,
    executeRetainedManagedMutation,
    findRetainedManagedExecutionCheckpointAttempt,
    findRetainedLegacyManagedUnshare,
    findRetainedManagedPush,
    findRetainedManagedUnshare,
    type EpicArtifactRevisionSource,
    type ManagedUnshareTarget,
} from "@runwield/plans/managed-operation";
import { PlanNotFoundError, StalePlanWriteError } from "@runwield/plans/store";
import type { ArchiveProjectPlan, ProjectPlanLifecycleResult } from "@runwield/plans/lifecycle";
import { projectPlanDocumentFields } from "@runwield/plans/project-plan-files";
import type { PlanDocumentView, PreparedPlanDocumentEdit } from "@runwield/plans/project-plan-documents";
import type { PublicationAttempt } from "@runwield/workflow/publication";
import type { PlanImportOptions } from "@runwield/plans/package-storage";
import type {
    CreateProjectPlan,
    CreateProjectWorkRecord,
    ManualQaSection,
    PackageWorkflowInput,
    ProjectPlanDocument,
    ProjectWorkRecord,
    PlanAuthoringInput,
    ReviseProjectPlan,
} from "@runwield/plans/store";
import {
    managedExecutionRoot,
    managedPersonalStoreActive,
    managedProjectStoreAccess,
    managedRetainedExecutionActive,
    withCurrentManagedProjectConnection,
    withManagedProjectConnection,
} from "@runwield/plans/managed-project-connection";
import {
    currentManagedPlanSelection,
    withManagedPlanSelection,
    type ManagedPlanSelection,
} from "@runwield/plans/managed-plan-scope";
import {
    currentManagedRetainedExecution,
    type RetainedManagedExecution,
} from "@runwield/plans/managed-retained-execution";
import {
    ProjectStorePreconditionError,
    PlanPushServerMismatchError,
    PlanUnshareAlreadyDeletedError,
} from "@runwield/plans/store-errors";
import {
    ProjectStoreClient,
    ProjectStoreRequestRefusedError,
    parseCommittedPlanDocument,
    parseHistoryList,
    parseMilestoneDocuments,
    sameProjectStoreBinding,
    validateProjectStoreRequest,
    type ProjectStoreCommand,
    type ProjectStoreReply,
    type StoreTextPage,
} from "@runwield/plans/project-store-wire";
import type { PlanExecutionReservation, PlanWorkflowAttempt } from "@runwield/plans/execution";
import { workRecords } from "@runwield/plans/work-records";
import { projects, type ProjectIdentity } from "@runwield/projects";
/** Connection selection and durable requests stay inside the public Plan owner. */
import { randomUUID } from "node:crypto";
import { join, relative, isAbsolute } from "node:path";
import { mountedPersonalGlobalRoot, personalGlobalRoot } from "../shared/remote/personal-resources.ts";
import { readFile } from "node:fs/promises";
import {
    operationDigest,
    operationHash,
    projectPlanReviewApproval,
    type ReviewAnswerReference,
    type SavedChildFeaturePlan,
    type SequenceReviewResult,
    type SharedPlanReviewActionResult,
} from "@runwield/plans/operation-receipts";
import type { ManagedExecutionRecreationContext } from "./recovery.ts";
import { plans, type PlanFrontMatter, type PlanId } from "@runwield/plans";
import type { UnsharePlanConfirmation, UnsharePlanOptions, UnsharePlanResult } from "@runwield/plans/sharing";
import type { WorkflowIdentity } from "@runwield/plans/retained-checkout";
import {
    decodePackageMarkdown,
    normalizePlanServerUrl,
    planArtifactReference,
    type EpicArtifactName,
} from "@runwield/plans/format";

export function managedPlanStoreActive(): boolean {
    return managedPersonalStoreActive() && !managedRetainedExecutionActive();
}
interface ManagedClientAccess {
    owner: ProjectStoreClient;
    checkout: ProjectIdentity;
}

function clientAccess(cwd: string, admit: true): Promise<ManagedClientAccess>;
function clientAccess(cwd: string, admit: boolean): Promise<ManagedClientAccess | undefined>;
async function clientAccess(cwd: string, admit: boolean): Promise<ManagedClientAccess | undefined> {
    const access = await managedProjectStoreAccess(cwd, admit);
    if (!access) {
        if (admit) throw new Error("Managed Plan owner admission returned no binding.");
        return undefined;
    }
    return { owner: new ProjectStoreClient(access.request, access.binding), checkout: access.checkout };
}

function client(cwd: string, admit: true): Promise<ProjectStoreClient>;
function client(cwd: string, admit?: false): Promise<ProjectStoreClient | undefined>;
async function client(cwd: string, admit = false): Promise<ProjectStoreClient | undefined> {
    return (await clientAccess(cwd, admit))?.owner;
}

/** The trusted launcher admits its configured execution repository on the first deliberate write. */
export async function admitManagedPlanCheckout(cwd: string): Promise<void> {
    await client(cwd, true);
}

function managedLocator(cwd: string, path: string, toOwner = false): string {
    const inspected = projects.checkout.inspect(cwd);
    if (inspected.kind !== "existing") throw new Error("Managed locator requires admitted identity.");
    const ownerRoot = join(inspected.identity.personalOwner.identity, ".wld", "projects", inspected.identity.projectId);
    const mountedRoot = join(personalGlobalRoot(), "projects", inspected.identity.projectId);
    const source = toOwner ? mountedRoot : ownerRoot;
    const destination = toOwner ? ownerRoot : mountedRoot;
    if (toOwner && !path.startsWith(`${source}/`)) return path;
    const suffix = relative(source, path);
    if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith("../"))
        throw new Error("Plan locator leaves its admitted personal Project.");
    return join(destination, suffix);
}
export function managedDocumentRoot(cwd: string): string {
    const inspected = projects.checkout.inspect(cwd);
    if (inspected.kind !== "existing") throw new Error("Managed document requires admitted identity.");
    return join(mountedPersonalGlobalRoot() ?? personalGlobalRoot(), "projects", inspected.identity.projectId, "plans");
}
export async function readManagedPlan(cwd: string, reference: string) {
    const owner = await client(cwd);
    if (!owner) return null;
    const result = (await owner.execute({ kind: "resolve-plan", reference: managedLocator(cwd, reference, true) }))
        .result;
    if (!("plan" in result)) throw new Error("Managed owner returned another query result.");
    const plan = result.plan;
    const selected = currentManagedPlanSelection();
    if (selected?.planName === reference && plan?.attrs.planId !== selected.planId)
        throw new Error("The bound Plan identity changed.");
    return plan
        ? {
              ...plan,
              path: managedLocator(cwd, plan.path),
              kind: "loaded" as const,
              frontMatterRevision: plan.frontMatterRevision,
              hasFrontMatter: plan.hasFrontMatter ?? false,
          }
        : null;
}
export async function listManagedPlans(cwd: string, documentsOnly = false) {
    const owner = await client(cwd);
    if (!owner) return [];
    const result = (await owner.execute({ kind: documentsOnly ? "list-plan-documents" : "list-plans" })).result;
    if (!("plans" in result)) throw new Error("Managed owner returned another catalog result.");
    return result.plans.map((plan) => ({ ...plan, path: managedLocator(cwd, plan.path) }));
}
export async function selectManagedPlan(cwd: string, reference: string, byId = false): Promise<ManagedPlanSelection> {
    return await withManagedProjectConnection(async () => {
        const owner = await client(cwd, true);
        const retained = await readManagedRetainedExecution(cwd, reference);
        if (
            retained &&
            (!byId || retained.planId === reference) &&
            !retained.cleanupComplete &&
            !retained.abandonmentComplete
        )
            return {
                kind: "managed-plan",
                binding: owner.binding,
                planId: retained.planId,
                planName: retained.planName,
                retainedAttemptId: retained.attempt.id,
                revision: operationHash(JSON.stringify(retained.controller)),
            };
        const plan = byId ? await readManagedActivePlanById(cwd, reference) : await readManagedPlan(cwd, reference);
        if (!plan?.attrs.planId || !plan.revision)
            throw new Error("No canonical Plan or unfinished retained execution matches the requested reference.");
        const catalog = await listManagedPlans(cwd);
        const entry = catalog.find((item) => item.attrs.planId === plan.attrs.planId);
        if (!entry) throw new Error("Managed Plan identity changed during selection.");
        return {
            kind: "managed-plan",
            binding: owner.binding,
            planId: plan.attrs.planId,
            planName: entry.name,
            revision: plan.revision,
        };
    });
}
export async function withManagedPlan<T>(
    cwd: string,
    selection: ManagedPlanSelection,
    run: () => Promise<T>,
): Promise<T> {
    return await withManagedProjectConnection(async () => {
        const current = await selectManagedPlan(cwd, selection.planId, true);
        if (!sameProjectStoreBinding(current.binding, selection.binding) || current.revision !== selection.revision)
            throw new Error("Managed Plan admission changed; reload the current Plan.");
        const retained = current.retainedAttemptId
            ? await readManagedRetainedExecution(cwd, current.planId, current.retainedAttemptId)
            : undefined;
        return await withManagedPlanSelection(cwd, current, retained, run);
    });
}
async function executeManagedMutation<Result>(
    cwd: string,
    command: ProjectStoreCommand,
    readResult: (
        result: ProjectStoreReply["result"],
        owner: ProjectStoreClient,
        authoringResults: boolean,
    ) => Result | Promise<Result>,
    artifactRevisionSource: EpicArtifactRevisionSource = "explicit",
    disposition?: "prepare_execution",
): Promise<Result> {
    if (!("operationId" in command)) throw new Error("Managed mutation requires an operation identity.");
    // A completed document batch can settle local source files after its authenticated reply.
    const withConnection =
        command.kind === "edit-documents" ? withCurrentManagedProjectConnection : withManagedProjectConnection;
    return await withConnection(async () => {
        const { owner, checkout } = await clientAccess(cwd, true);
        return await executeRetainedManagedMutation(
            { cwd, binding: owner.binding, checkout, command, artifactRevisionSource },
            (binding, retained) => validateProjectStoreRequest({ binding, command: retained }),
            (retained) =>
                withConnection(async () => {
                    if (command.kind === "create-plan" || command.kind === "revise-plan") {
                        const { reply, authoringResults } = await owner.executeWithCapabilities(
                            retained,
                            undefined,
                            disposition,
                        );
                        return await readResult(reply.result, owner, authoringResults);
                    }
                    return await readResult(
                        (await owner.execute(retained, undefined, disposition)).result,
                        owner,
                        false,
                    );
                }),
        );
    });
}
export async function mutateManagedPlan(
    cwd: string,
    command: ProjectStoreCommand,
    artifactRevisionSource: EpicArtifactRevisionSource = "explicit",
    disposition?: "prepare_execution",
) {
    return await executeManagedMutation(
        cwd,
        command,
        (result) => {
            if (!("status" in result) || result.status !== "completed")
                throw new Error("Managed Plan operation remains recoverable under its retained identity.");
            return result;
        },
        artifactRevisionSource,
        disposition,
    );
}
export async function mutateManagedExecutionCheckpoint(
    cwd: string,
    command: Omit<Extract<ProjectStoreCommand, { kind: "execution-checkpoint" }>, "attemptId">,
    attemptId?: string,
) {
    return await withManagedProjectConnection(async () => {
        let resolved = attemptId;
        if (!resolved) {
            const { owner, checkout } = await clientAccess(cwd, true);
            resolved = await findRetainedManagedExecutionCheckpointAttempt(cwd, owner.binding, checkout, command);
            resolved ??= (await readManagedExecution(cwd, command.planId))?.attemptId;
        }
        if (!resolved) throw new Error("Execution checkpoint belongs to another attempt.");
        const { checkpoint, ...intent } = command;
        return await mutateManagedPlan(cwd, { ...intent, attemptId: resolved, checkpoint });
    });
}
export async function authorManagedPlan(cwd: string, input: PlanAuthoringInput): Promise<void> {
    const { expectedRevision, ...draft } = input;
    if (expectedRevision === undefined) {
        await mutateManagedPlan(cwd, managedPlanCreation(draft));
        return;
    }
    await withManagedProjectConnection(async () => {
        await client(cwd, true);
        const prior = await readManagedPlan(cwd, input.planName);
        const planId = prior?.attrs.planId;
        if (!planId || !expectedRevision)
            throw new StalePlanWriteError(expectedRevision || "required", prior?.revision || "missing");
        const { planName: _name, ...content } = draft;
        await mutateManagedPlan(cwd, managedPlanRevision(planId, { ...content, expectedRevision }));
    });
}

type ManagedPlanAuthoring = Extract<ProjectStoreCommand, { kind: "create-plan" | "revise-plan" }>;

function managedPlanCreation(input: CreateProjectPlan): ManagedPlanAuthoring {
    return { kind: "create-plan", operationId: randomUUID(), input };
}

function managedPlanRevision(planId: string, { expectedRevision, ...input }: ReviseProjectPlan): ManagedPlanAuthoring {
    return { kind: "revise-plan", operationId: randomUUID(), planId, expectedRevision, input };
}

async function commitManagedPlanDocument(cwd: string, command: ManagedPlanAuthoring): Promise<ProjectPlanDocument> {
    const committed = await executeManagedMutation(cwd, command, async (result, owner, authoringResults) => {
        if (
            !("status" in result) ||
            result.status !== "completed" ||
            !plans.identity.isValid(result.planId) ||
            !result.revision
        )
            throw new Error("Managed authoring did not return a committed Plan revision.");
        const { operationId, planId, revision } = result;
        if (authoringResults) {
            const text = await collectStorePages(async (offset, snapshot) => {
                const { result } = await owner.execute({
                    kind: "read-authoring-result",
                    authoringOperationId: operationId,
                    planId,
                    revision,
                    offset,
                    snapshot,
                });
                if (!("authoringPage" in result)) throw new Error("Missing Plan authoring result.");
                return result.authoringPage;
            });
            if (text !== null) return parseCommittedPlanDocument(text, planId, revision);
        }
        // A legacy creation settles after the live lookup. A legacy revision settles before it.
        return command.kind === "create-plan" ? await readManagedActivePlanDocument(cwd, planId) : planId;
    });
    return typeof committed === "string" ? await readManagedActivePlanDocument(cwd, committed) : committed;
}

export async function createManagedPlanDocument(cwd: string, input: CreateProjectPlan): Promise<ProjectPlanDocument> {
    return await commitManagedPlanDocument(cwd, managedPlanCreation(input));
}

export async function reviseManagedPlanDocument(
    cwd: string,
    planId: PlanId,
    input: ReviseProjectPlan,
): Promise<ProjectPlanDocument> {
    return await commitManagedPlanDocument(cwd, managedPlanRevision(planId, input));
}
export async function reserveManagedExecution(
    planName: string,
    { expectedRevision, ...reservation }: PlanExecutionReservation,
): Promise<string> {
    return await withManagedProjectConnection(async () => {
        const selected = currentManagedPlanSelection();
        if (!selected || selected.planName !== planName) throw new Error("Managed execution requires Plan admission.");
        const revision = expectedRevision ?? (await readManagedPlan(managedExecutionRoot(), selected.planId))?.revision;
        if (!revision) throw new Error("Managed Plan is unavailable.");
        const result = await mutateManagedPlan(managedExecutionRoot(), {
            kind: "reserve-execution",
            operationId: randomUUID(),
            planId: selected.planId,
            expectedRevision: revision,
            reservation,
        });
        if (!result.attemptId) throw new Error("Managed reservation has no retained attempt.");
        return result.attemptId;
    });
}

export async function readManagedExecution(cwd: string, planId: string, mode: "admit" | "inspect" = "admit") {
    const owner = mode === "inspect" ? await client(cwd) : await client(cwd, true);
    if (!owner) return null;
    const result = (await owner.execute({ kind: "read-execution", planId })).result;
    if (!("execution" in result)) throw new Error("Managed execution context is unavailable.");
    return result.execution;
}

/** Read attempt identities for the entire requested dashboard selection in one owner request. */
export async function inspectManagedWorkflowAttempts(
    cwd: string,
    planIds: readonly PlanId[],
): Promise<PlanWorkflowAttempt[]> {
    if (!planIds.length) return [];
    const owner = await client(cwd);
    if (!owner) return [];
    try {
        const result = (await owner.execute({ kind: "read-workflow-attempts", planIds: [...planIds] })).result;
        if (!("workflowAttempts" in result)) throw new Error("Managed Workflow attempt snapshot is unavailable.");
        return result.workflowAttempts;
    } catch (error) {
        // Older owners reject the batch command before executing it.
        if (!(error instanceof ProjectStoreRequestRefusedError) || error.status !== 400) throw error;
    }
    const active = new Set((await listManagedPlans(cwd, true)).map((item) => item.attrs.planId));
    const attempts: PlanWorkflowAttempt[] = [];
    for (const planId of planIds) {
        const retained = await readManagedRetainedExecution(cwd, planId);
        if (retained?.planId === planId && !retained.cleanupComplete && !retained.abandonmentComplete) {
            attempts.push({ planId, attemptId: retained.attempt.id, retainedCheckoutId: retained.checkoutId });
        } else if (active.has(planId)) {
            attempts.push({ planId, attemptId: (await readManagedExecution(cwd, planId, "inspect"))?.attemptId });
        }
    }
    return attempts;
}
export async function readManagedExecutionDocuments(planName: string, input: PackageWorkflowInput | undefined) {
    const selected = currentManagedPlanSelection();
    if (!selected || selected.planName !== planName || !input)
        throw new Error("Managed execution requires its reserved Plan input.");
    const result = (
        await (
            await client(managedExecutionRoot(), true)
        ).execute({ kind: "read-execution-documents", planId: selected.planId, input })
    ).result;
    if (!("documents" in result)) throw new Error("Managed execution documents are unavailable.");
    return result.documents;
}
export async function captureManagedExecution(planName: string) {
    return await withManagedProjectConnection(async () => {
        const selected = currentManagedPlanSelection();
        if (!selected || selected.planName !== planName) throw new Error("Managed execution requires Plan admission.");
        const execution = await readManagedExecution(managedExecutionRoot(), selected.planId);
        if (!execution) throw new Error("Managed execution attempt has not been reserved.");
        return { selection: await selectManagedPlan(managedExecutionRoot(), selected.planId), execution };
    });
}

export async function loadManagedWorkflowPlan(reference: string) {
    const plan = await readManagedPlan(managedExecutionRoot(), reference);
    if (!plan) throw new Error("Managed Plan is unavailable.");
    return {
        ...plan,
        kind: "loaded" as const,
        frontMatterRevision: plan.frontMatterRevision,
        hasFrontMatter: plan.hasFrontMatter ?? false,
    };
}

export async function readManagedPublication(
    cwd: string,
    reference: import("@runwield/plans/publication-copies").PackagePublicationReference,
) {
    const result = (
        await (await client(cwd, true)).execute({ kind: "read-publication", planId: reference.planId, reference })
    ).result;
    if (!("manifest" in result)) throw new Error("Managed publication input is unavailable.");
    return result.manifest;
}
export async function freezeManagedPublicationPolicy(
    planName: string,
    attemptId: string,
    policy: import("@runwield/plans/publication-copies").ExecutionPublicationPolicy,
) {
    return await withManagedProjectConnection(async () => {
        const plan = await loadManagedWorkflowPlan(planName);
        await mutateManagedPlan(managedExecutionRoot(), {
            kind: "freeze-publication-policy",
            operationId: randomUUID(),
            planId: plan.attrs.planId!,
            expectedRevision: plan.revision,
            attemptId,
            policy,
        });
    });
}
export async function sealManagedPublication(
    planName: string,
    attemptId: string,
    validatedCommit: string,
    targetBranch: string,
    preparation: boolean,
): Promise<import("@runwield/plans/publication-copies").PackagePublicationReference> {
    return await withManagedProjectConnection(async () => {
        const plan = await loadManagedWorkflowPlan(planName);
        const owner = await client(managedExecutionRoot(), true);
        const result = await mutateManagedPlan(managedExecutionRoot(), {
            kind: "seal-publication",
            operationId: randomUUID(),
            planId: plan.attrs.planId!,
            expectedRevision: plan.revision,
            attemptId,
            validatedCommit,
            targetBranch,
            preparation,
        });
        const inspected = projects.checkout.inspect(managedExecutionRoot());
        if (inspected.kind !== "existing" || !result.snapshotId || !result.snapshotDigest)
            throw new Error("Managed publication was not sealed.");
        return {
            kind: "package",
            projectId: owner.binding.projectId,
            repositoryId: owner.binding.repositoryId,
            personalOwner: inspected.identity.personalOwner.identity,
            planId: plan.attrs.planId!,
            attemptId,
            inputId: result.snapshotId,
            digest: result.snapshotDigest,
        };
    });
}

export async function settleManagedPublication(
    root: string,
    reference: import("@runwield/plans/publication-copies").PackagePublicationReference,
) {
    return await withManagedProjectConnection(async () => {
        const plan = await readManagedPlan(root, reference.planId);
        if (!plan) throw new Error("Publication Plan is unavailable.");
        await mutateManagedPlan(root, {
            kind: "settle-publication",
            operationId: randomUUID(),
            planId: reference.planId,
            expectedRevision: plan.revision,
            reference,
        });
    });
}

export async function settleManagedInPlace(planName: string): Promise<void> {
    return await withManagedProjectConnection(async () => {
        const plan = await loadManagedWorkflowPlan(planName);
        const execution = await readManagedExecution(managedExecutionRoot(), plan.attrs.planId!);
        if (!execution) throw new Error("In-place completion requires its reserved execution.");
        await mutateManagedPlan(managedExecutionRoot(), {
            kind: "settle-in-place",
            operationId: randomUUID(),
            planId: plan.attrs.planId!,
            expectedRevision: plan.revision,
            attemptId: execution.attemptId,
        });
    });
}

export async function saveManagedValidationCheckpoint(
    cwd: string,
    name: string,
    checkpoint: import("@runwield/plans").PlanFrontMatter["validationCheckpoint"],
    expectedRevision: string,
) {
    return await withManagedProjectConnection(async () => {
        const plan = await readManagedPlan(cwd, name);
        if (!plan?.attrs.planId) throw new Error("Managed Plan is unavailable.");
        const execution = await readManagedExecution(cwd, plan.attrs.planId);
        if (!execution) throw new Error("Validation checkpoint requires a reserved attempt.");
        await mutateManagedPlan(cwd, {
            kind: "execution-checkpoint",
            operationId: randomUUID(),
            planId: plan.attrs.planId,
            expectedRevision,
            attemptId: execution.attemptId,
            checkpoint: { event: "validation_checkpoint_saved", details: { validationCheckpoint: checkpoint } },
        });
        return (await loadManagedWorkflowPlan(name)).attrs;
    });
}
export async function saveManagedDefinition(
    cwd: string,
    name: string,
    changes: import("@runwield/plans/format").PlanDefinitionChanges,
    expectedRevision: string,
    planId?: string,
) {
    return await withManagedProjectConnection(async () => {
        const plan = planId ? await readManagedActivePlanById(cwd, planId) : await readManagedPlan(cwd, name);
        if (!plan?.attrs.planId) throw new Error("Managed Plan is unavailable.");
        await mutateManagedPlan(cwd, {
            kind: "save-definition",
            operationId: randomUUID(),
            planId: plan.attrs.planId,
            changes,
            expectedRevision,
        });
        return planId
            ? (await readManagedActivePlanById(cwd, planId))!.attrs
            : (await loadManagedWorkflowPlan(name)).attrs;
    });
}

export async function assertManagedPublicationOwner(
    claim: import("@runwield/plans/publication-copies").PublicationOwnerClaim,
) {
    await (
        await client(managedExecutionRoot(), true)
    ).execute({
        kind: "check-publication-owner",
        planId: claim.planId,
        claim: {
            planName: claim.planName,
            planId: claim.planId,
            attemptId: claim.attemptId,
            packageInput: claim.packageInput,
            validatedCommit: claim.validatedCommit,
            publishedCommit: claim.publishedCommit,
            targetBranch: claim.targetBranch,
        },
    });
}

export async function readManagedDocument(
    planId: string,
    resource: string,
    cwd = managedExecutionRoot(),
    access: "read" | "admit" = "admit",
): Promise<PlanDocumentView> {
    if (!cwd) throw new Error("Managed Plan owner is unavailable.");
    const owner = access === "read" ? await client(cwd) : await client(cwd, true);
    if (!owner) throw new Error("Managed Plan owner is unavailable.");
    const result = (await owner.execute({ kind: "read-documents", planId, resource })).result;
    if (!("documentView" in result)) throw new Error("Managed Plan document is unavailable.");
    return result.documentView;
}
export async function saveManagedDocumentBatch(cwd: string, edits: PreparedPlanDocumentEdit[]) {
    const first = edits[0];
    if (!first) throw new Error("Document batch is empty.");
    await mutateManagedPlan(cwd, {
        kind: "edit-documents",
        operationId: randomUUID(),
        planId: first.planId,
        expectedRevision: first.expectedRevision,
        edits,
    });
}
export async function saveManagedDocument(
    planId: string,
    resource: string,
    expectedRevision: string,
    body: string,
): Promise<PlanDocumentView> {
    return await withManagedProjectConnection(async () => {
        await mutateManagedPlan(managedExecutionRoot(), {
            kind: "save-document",
            operationId: randomUUID(),
            planId,
            resource,
            expectedRevision,
            body,
        });
        return await readManagedDocument(planId, resource);
    });
}
export async function saveManagedProse(
    cwd: string,
    name: string,
    body: string,
    expectedRevision: string,
): Promise<string> {
    return await withManagedProjectConnection(async () => {
        const plan = await readManagedPlan(cwd, name);
        if (!plan?.attrs.planId) throw new Error("Managed Plan is unavailable.");
        const result = await mutateManagedPlan(cwd, {
            kind: "save-prose",
            operationId: randomUUID(),
            planId: plan.attrs.planId,
            expectedRevision,
            body,
        });
        if (!result.revision) throw new Error("Managed prose write has no retained revision.");
        return result.revision;
    });
}

export async function readManagedRecordingContext(
    planName: string,
    automatic: boolean,
    pendingPublication = false,
): Promise<import("@runwield/plans/work-records").PlanRecordingContext | undefined> {
    return await withManagedProjectConnection(async () => {
        const cwd = managedExecutionRoot();
        const plan = await readManagedPlan(cwd, planName);
        if (!plan?.attrs.planId) throw new Error("Recording Plan is unavailable.");
        const result = (
            await (
                await client(cwd, true)
            ).execute({ kind: "read-recording-context", planId: plan.attrs.planId, automatic, pendingPublication })
        ).result;
        if (!("recording" in result)) throw new Error("Recording context is unavailable.");
        return result.recording ?? undefined;
    });
}
function mountedRecordingSource(
    cwd: string,
    source: import("@runwield/plans/work-records").WorkRecordSource,
): import("@runwield/plans/work-records").WorkRecordSource {
    return {
        ...source,
        path: managedLocator(cwd, source.path),
        children: source.children?.map((child) => mountedRecordingSource(cwd, child)),
    };
}
export async function readManagedDeliverySources(
    cwd: string,
    reference: import("@runwield/plans/publication-copies").PackagePublicationReference,
    confirmed: boolean,
): Promise<import("@runwield/plans/work-records").PublishedDeliverySources> {
    const result = (
        await (
            await client(cwd, true)
        ).execute({ kind: "read-delivery-sources", planId: reference.planId, reference, confirmed })
    ).result;
    if (!("sources" in result)) throw new Error("Recording sources are unavailable.");
    return {
        delivered: mountedRecordingSource(cwd, result.sources.delivered),
        workRecordOwner: result.sources.workRecordOwner
            ? mountedRecordingSource(cwd, result.sources.workRecordOwner)
            : undefined,
    };
}
export async function generateManagedPreparedRecord(
    cwd: string,
    source: import("@runwield/plans/work-records").WorkRecordSource,
    attemptId: string,
    options: import("../shared/work-records/generation.ts").WorkRecordGenerationOptions,
    reference: import("@runwield/plans/publication-copies").PackagePublicationReference,
): ReturnType<typeof import("../shared/work-records/package-recording.ts").generatePreparedPackageRecord> {
    return await withManagedProjectConnection(async () => {
        cwd = managedExecutionRoot();
        const plan = await readManagedPlan(cwd, source.planId);
        if (!plan) throw new Error("Recording Plan is unavailable.");
        const reserved = await mutateManagedPlan(cwd, {
            kind: "reserve-recording",
            reference,
            operationId: randomUUID(),
            planId: source.planId,
            expectedRevision: plan.revision,
            attemptId,
        });
        if (!reserved.recordId) throw new Error("Recorder identity was not retained.");
        const { generateRecorderSections } = await import("../shared/work-records/generation.ts");
        const context = await readManagedRecordingContext(
            reference.planId,
            Boolean(source.pendingPublication),
            Boolean(source.pendingPublication),
        );
        const sections =
            context?.preparedRecord?.sections ??
            (await generateRecorderSections(cwd, source, options, reserved.recordId));
        const checkpointed = await readManagedPlan(cwd, source.planId);
        if (!checkpointed) throw new Error("Recording Plan is unavailable after the Recorder turn.");
        const saved = await mutateManagedPlan(cwd, {
            kind: "prepare-record",
            reference,
            operationId: randomUUID(),
            planId: source.planId,
            expectedRevision: checkpointed.revision,
            attemptId,
            sections,
        });
        if (!saved.recordId) throw new Error("Canonical Work Record was not retained.");
        const after = await readManagedPlan(cwd, source.planId);
        const path = after?.attrs.workRecord?.path;
        if (!path) throw new Error("Canonical Work Record has no retained locator.");
        return {
            source,
            status: "generated",
            recordId: saved.recordId,
            path: managedLocator(cwd, path),
            supersessionProposals: sections.supersessionProposals,
        };
    });
}

export async function verifyManagedRecording(
    cwd: string,
    reference: import("@runwield/plans/publication-copies").PackagePublicationReference,
) {
    const result = (
        await (
            await client(cwd, true)
        ).execute({ kind: "verify-recording-delivery", planId: reference.planId, reference })
    ).result;
    if (!("manifest" in result)) throw new Error("Recording delivery proof is unavailable.");
    return result.manifest;
}

export async function createManagedProjectWorkRecord(
    cwd: string,
    input: CreateProjectWorkRecord,
): Promise<ProjectWorkRecord> {
    return await executeManagedMutation(
        cwd,
        { kind: "create-project-work-record", operationId: randomUUID(), input },
        (result) => {
            if (!("createdRecord" in result)) throw new Error("Managed owner returned another Work Record result.");
            const { markdown, relativePath } = result.createdRecord;
            return workRecords.documents.toProjectDocument(workRecords.documents.parse(markdown, { relativePath }));
        },
    );
}

export async function listManagedWorkRecords(
    cwd: string,
): Promise<import("@runwield/plans/work-records").WorkRecordResource[]> {
    const owner = await client(cwd);
    if (!owner) return [];
    const result = (await owner.execute({ kind: "record-catalog" })).result;
    if (!("recordResources" in result)) throw new Error("Managed owner returned another record result.");
    return result.recordResources.map((record) => ({ ...record, path: managedLocator(cwd, record.path) }));
}
export async function searchManagedWorkRecords(
    cwd: string,
    query: string,
    options: import("../shared/work-records/search.ts").WorkRecordSearchOptions,
): Promise<import("@runwield/plans/work-records").WorkRecordSearchResult> {
    const accessMode = options.includeAll ? "all" : options.accessMode || "current";
    const owner = await client(cwd);
    if (!owner) return { query, accessMode, records: [], staleRecordIds: [], bootstrapped: false, rebuild: null };
    const result = (await owner.execute({ kind: "record-query", query, limit: options.limit || 20, accessMode }))
        .result;
    if (!("recordSearch" in result)) throw new Error("Managed owner returned another record result.");
    return {
        ...result.recordSearch,
        records: result.recordSearch.records.map((record) => ({ ...record, path: managedLocator(cwd, record.path) })),
    };
}

export async function captureManagedReview(
    cwd: string,
    name: string,
    expectedRevision: string,
): Promise<PackageWorkflowInput> {
    return await withManagedProjectConnection(async () => {
        const selection = await selectManagedPlan(cwd, name);
        const result = (
            await (
                await client(cwd, true)
            ).execute({ kind: "capture-review", planId: selection.planId, expectedRevision })
        ).result;
        if (!("reviewInput" in result)) throw new Error("Managed owner returned another review result.");
        return result.reviewInput;
    });
}
export async function applyManagedReview(
    options: import("./review.ts").SharedPlanReviewActionOptions,
    disposition?: "prepare_execution",
): Promise<SharedPlanReviewActionResult> {
    return await withManagedProjectConnection(async () => {
        if (!options.packageInput) throw new Error("Review requires its retained input.");
        if (!options.trustedClassification) throw new Error("Review classification is required.");
        const planId =
            options.reviewEvidence?.planId ??
            options.originalAttrs.planId ??
            (await selectManagedPlan(options.cwd, options.planName)).planId;
        if (options.expectedSessionId && options.reviewEvidence?.runwieldSessionId !== options.expectedSessionId)
            return { approved: false, feedback: "Review Session changed.", cancellationReason: "stale_plan_review" };
        const committed = await mutateManagedPlan(
            options.cwd,
            {
                kind: "review-decision",
                operationId: options.operationId ?? randomUUID(),
                planId,
                expectedRevision: options.planRevision,
                input: options.packageInput,
                decision: options.decision,
                sourceStatus: options.originalAttrs.status,
                sourceMarkdown: options.planWithFrontMatter,
                controllerRevision: options.expectedControllerRevision ?? null,
                classification: options.trustedClassification,
                workKind: options.trustedWorkKind ?? null,
                ...(options.reviewEvidence && { sourceWorktree: options.reviewEvidence.worktree }),
            },
            "explicit",
            disposition,
        ).catch((error) => {
            if (error instanceof ProjectStorePreconditionError) return null;
            throw error;
        });
        if (!committed)
            return {
                approved: false,
                feedback: "Plan review evidence changed. Reopen the review.",
                cancellationReason: "stale_plan_review",
            };
        const id = plans.identity.parse(planId) ?? undefined;
        if (committed.reviewResult) {
            const { approved, conversationTurn, feedback, approvalAction, planAttrs } = committed.reviewResult;
            return {
                approved,
                conversationTurn,
                feedback,
                approvalAction,
                planId: id,
                revision: committed.revision,
                ...(approved && planAttrs && { planAttrs: projectPlanReviewApproval(planAttrs) }),
            };
        }
        // Legacy peers returned a revision-only receipt. Use the original reviewed evidence for its handoff.
        const approved = !options.decision.conversationTurn && options.decision.approved === true;
        const { executionAgent, collaborationRecommendation } = options.decision;
        const policy =
            (executionAgent === "engineer" || executionAgent === "frontend-engineer") &&
            (collaborationRecommendation === "autonomous" || collaborationRecommendation === "pair")
                ? { executionAgent, collaborationRecommendation }
                : {};
        const approval =
            approved &&
            projectPlanReviewApproval({
                ...options.originalAttrs,
                status: "approved",
                classification: options.trustedClassification,
                workKind: options.trustedWorkKind ?? options.originalAttrs.workKind,
                ...(options.trustedClassification === "PROJECT"
                    ? { executionAgent: undefined, collaborationRecommendation: undefined, frontend: undefined }
                    : policy),
            });
        return {
            approved,
            conversationTurn: options.decision.conversationTurn,
            feedback: options.decision.feedback,
            approvalAction: options.decision.approvalAction,
            planId: id,
            revision: committed.revision,
            ...(approval && { planAttrs: approval }),
        };
    });
}

/** Use the current connection's read-only access, including when the host has just reconnected. */
export async function hasManagedReviewAnswer(
    cwd: string,
    { planId, operationId, documentRevision, decisionDigest }: ReviewAnswerReference,
): Promise<boolean> {
    return await withManagedProjectConnection(async () => {
        const owner = await client(cwd);
        if (!owner) return false;
        try {
            const { result } = await owner.execute({
                kind: "lookup-review-decision",
                planId,
                reviewOperationId: operationId,
                documentRevision,
                decisionDigest,
            });
            return "reviewCommitted" in result && result.reviewCommitted;
        } catch (error) {
            // Older owners reject commands they do not recognize.
            if (error instanceof ProjectStoreRequestRefusedError && error.status === 400) return false;
            throw error;
        }
    });
}

export async function readManagedPlanResource(cwd: string, planId: string) {
    const owner = await client(cwd);
    if (!owner) throw new Error("Plan owner is unavailable.");
    const result = (await owner.execute({ kind: "plan-resource", planId })).result;
    if (!("planResource" in result)) throw new Error("Managed owner returned another resource result.");
    return { ...result.planResource, path: managedLocator(cwd, result.planResource.path) };
}

export async function readManagedActivePlanById(cwd: string, planId: string) {
    const resource = await readManagedPlanResource(cwd, planId);
    return resource.attrs.archivedAt ? null : resource;
}

export async function readManagedActivePlanDocument(cwd: string, planId: PlanId): Promise<ProjectPlanDocument> {
    const resource = await readManagedActivePlanById(cwd, planId);
    if (!resource) throw new PlanNotFoundError(planId);
    return { ...projectPlanDocumentFields(resource), planId };
}
export function managedCommittedLifecycleResult(
    planId: PlanId,
    receipt: Awaited<ReturnType<typeof mutateManagedPlan>>,
): ProjectPlanLifecycleResult {
    // Older owners bind the Plan ID in the command and reply with the committed revision.
    if (!receipt.revision || (receipt.planId !== undefined && receipt.planId !== planId))
        throw new Error("Managed lifecycle operation did not return its committed Plan revision.");
    return { planId, revision: receipt.revision };
}
export async function readManagedReviewPresentation(planId: string) {
    const owner = await client(managedExecutionRoot());
    if (!owner) throw new Error("Plan owner is unavailable.");
    const result = (await owner.execute({ kind: "review-presentation", planId })).result;
    if (!("presentation" in result)) throw new Error("Managed owner returned another review result.");
    return result.presentation;
}

export async function recordManagedHumanReview(
    cwd: string,
    name: string,
    metadata: import("@runwield/plans/lifecycle").PlanHumanReviewMetadata,
): Promise<void> {
    return await withManagedProjectConnection(async () => {
        const selected = await selectManagedPlan(cwd, name);
        await mutateManagedPlan(cwd, {
            kind: "record-human-review",
            operationId: randomUUID(),
            planId: selected.planId,
            expectedRevision: selected.revision,
            metadata,
        });
    });
}
export async function saveManagedEpicReview(
    cwd: string,
    name: string,
    review: import("@runwield/plans").PlanFrontMatter["epicIntegrationReview"],
    expectedRevision: string,
) {
    return await withManagedProjectConnection(async () => {
        const selected = await selectManagedPlan(cwd, name);
        await mutateManagedPlan(cwd, {
            kind: "save-epic-review",
            operationId: randomUUID(),
            planId: selected.planId,
            expectedRevision,
            review,
        });
        const plan = await readManagedPlan(cwd, selected.planId);
        if (!plan) throw new Error("Reviewed Epic is unavailable.");
        return plan.attrs;
    });
}

export async function readManagedResourceCatalog(
    cwd: string,
): ReturnType<typeof import("../plan-store.ts").readPlanResourceCatalog> {
    const owner = await client(cwd);
    if (!owner) return { resources: [], diagnostics: [] };
    const result = (await owner.execute({ kind: "plan-resource-catalog" })).result;
    if (!("resourceCatalog" in result)) throw new Error("Managed owner returned another catalog result.");
    return {
        resources: result.resourceCatalog.resources.map((resource) => ({
            ...resource,
            path: managedLocator(cwd, resource.path),
        })),
        diagnostics: result.resourceCatalog.diagnostics.map((diagnostic) => ({
            ...diagnostic,
            path: managedLocator(cwd, diagnostic.path),
        })),
    };
}

export async function listManagedArchives(
    cwd: string,
): ReturnType<typeof import("../plan-store.ts").listArchivedPlans> {
    const owner = await client(cwd);
    if (!owner) return [];
    const result = (await owner.execute({ kind: "archive-catalog" })).result;
    if (!("archives" in result)) throw new Error("Managed owner returned another archive result.");
    return result.archives.map((entry) => ({ ...entry, path: managedLocator(cwd, entry.path) }));
}
export async function readManagedArchive(
    cwd: string,
    reference: string,
    byId = false,
): ReturnType<typeof import("../plan-store.ts").loadArchivedPlan> {
    if (byId) {
        const resource = await readManagedPlanResource(cwd, reference);
        return resource.attrs.archivedAt !== undefined ? resource : null;
    }
    const owner = await client(cwd);
    if (!owner) return null;
    const result = (await owner.execute({ kind: "read-archive", reference })).result;
    if (!("archived" in result)) throw new Error("Managed owner returned another archive result.");
    return result.archived ? { ...result.archived, path: managedLocator(cwd, result.archived.path) } : null;
}
export async function archiveManagedProjectPlan(
    cwd: string,
    planId: PlanId,
    options: ArchiveProjectPlan,
    now = "",
): Promise<ProjectPlanLifecycleResult> {
    return managedCommittedLifecycleResult(
        planId,
        await mutateManagedPlan(cwd, {
            kind: "archive-plan",
            operationId: randomUUID(),
            planId,
            expectedRevision: options.expectedRevision,
            reason: options.reason || "",
            force: options.force === true,
            now,
        }),
    );
}

export async function restoreManagedProjectPlan(
    cwd: string,
    planId: PlanId,
    expectedRevision: string,
): Promise<ProjectPlanLifecycleResult> {
    return managedCommittedLifecycleResult(
        planId,
        await mutateManagedPlan(cwd, {
            kind: "restore-plan",
            operationId: randomUUID(),
            planId,
            expectedRevision,
        }),
    );
}

export async function archiveManagedPlan(
    cwd: string,
    name: string,
    options: import("./archiving.ts").ArchivePlanOptions,
): ReturnType<typeof import("../plan-store.ts").archivePlan> {
    return await withManagedProjectConnection(async () => {
        const selected = options.expectedPlanId === undefined ? await selectManagedPlan(cwd, name) : undefined;
        const planId = plans.identity.parse(options.expectedPlanId ?? selected?.planId);
        if (!planId) throw new Error("Archive source is unavailable.");
        const before = await readManagedActivePlanById(cwd, planId);
        if (!before) throw new Error("Archive source is unavailable.");
        const expectedRevision = options.expectedRevision ?? selected?.revision ?? before.revision;
        if (before.revision !== expectedRevision) throw new StalePlanWriteError(expectedRevision, before.revision);
        await archiveManagedProjectPlan(cwd, planId, { ...options, expectedRevision }, options.now);
        return {
            name: selected?.planName ?? name,
            fromPath: before.path,
            toPath: before.path,
            relativePath: planArtifactReference(planId),
            attrs: before.attrs,
            artifacts: [],
        };
    });
}
export async function renameManagedPlan(
    cwd: string,
    reference: string,
    name: string,
    expectedRevision: string,
): Promise<void> {
    return await withManagedProjectConnection(async () => {
        const selected = await selectManagedPlan(cwd, reference);
        await mutateManagedPlan(cwd, {
            kind: "rename-plan",
            operationId: randomUUID(),
            planId: selected.planId,
            expectedRevision,
            name,
        });
    });
}
export async function restoreManagedPlan(
    cwd: string,
    reference: string,
    expectedRevision?: string,
    byId = expectedRevision !== undefined,
): ReturnType<typeof import("../plan-store.ts").restoreArchivedPlan> {
    return await withManagedProjectConnection(async () => {
        const source = await readManagedArchive(cwd, reference, byId);
        const planId = plans.identity.parse(source?.attrs.planId);
        if (!source || !planId) throw new Error("Archived Plan is unavailable.");
        const committed = await restoreManagedProjectPlan(cwd, planId, expectedRevision ?? source.revision);
        const restored = await readManagedActivePlanById(cwd, committed.planId);
        if (!restored) throw new PlanNotFoundError(committed.planId);
        if (restored.revision !== committed.revision)
            throw new StalePlanWriteError(committed.revision, restored.revision);
        return {
            name: restored.name,
            fromPath: source.path,
            toPath: restored.path,
            relativePath: planArtifactReference(planId),
            attrs: restored.attrs,
            artifacts: [],
        };
    });
}

export async function readManagedRetainedExecution(
    cwd: string,
    reference: string,
    attemptId?: string,
): Promise<RetainedManagedExecution | undefined> {
    const owner = await client(cwd);
    if (!owner) return undefined;
    const result = (await owner.execute({ kind: "read-retained-execution", reference, attemptId: attemptId || null }))
        .result;
    if (!("retainedExecution" in result)) throw new Error("Managed owner returned another retained execution result.");
    return result.retainedExecution ?? undefined;
}

export async function writeManagedRetainedController(
    cwd: string,
    identity: WorkflowIdentity,
    updates: import("@runwield/plans/controller-state").WorkflowControllerState,
    options: import("@runwield/plans/controller-state").ControllerWriteOptions,
): Promise<import("@runwield/plans/controller-state").ControllerRecord> {
    return await withManagedProjectConnection(async () => {
        const selected = currentManagedRetainedExecution();
        if (
            !selected ||
            selected.planName !== identity.planName ||
            (identity.planId && selected.planId !== identity.planId)
        )
            throw new Error("Retained controller names another Plan.");
        const current = await readManagedRetainedExecution(cwd, selected.planId, selected.attempt.id);
        if (!current) throw new Error("Retained controller is unavailable.");
        await mutateManagedPlan(cwd, {
            kind: "checkpoint-retained-execution",
            operationId: randomUUID(),
            planId: selected.planId,
            attemptId: selected.attempt.id,
            expectedRevision: operationHash(JSON.stringify(current.controller)),
            updates,
            options,
        });
        const saved = await readManagedRetainedExecution(cwd, selected.planId, selected.attempt.id);
        if (!saved) throw new Error("Retained controller disappeared after checkpoint.");
        return saved.controller;
    });
}

/** No-op for ordinary local execution; managed retained cleanup settles with its personal owner before registry pruning. */
export async function settleRetainedExecutionCleanup(cwd: string, attempt: PublicationAttempt): Promise<void> {
    const selected = currentManagedRetainedExecution();
    if (!selected) return;
    return await withManagedProjectConnection(async () => {
        if (selected.planId !== attempt.planId || selected.attempt.id !== attempt.attemptId)
            throw new Error("Cleanup names another retained execution.");
        const current = await readManagedRetainedExecution(cwd, selected.planId, selected.attempt.id);
        if (!current) throw new Error("Retained execution is unavailable before cleanup settlement.");
        await mutateManagedPlan(cwd, {
            kind: "settle-retained-cleanup",
            operationId: randomUUID(),
            planId: selected.planId,
            attemptId: selected.attempt.id,
            expectedRevision: operationHash(JSON.stringify(current.controller)),
        });
    });
}

export async function generateManagedRetainedRecord(
    args: import("../shared/work-records/auto-generation.ts").AutoGenerateWorkRecordArgs,
    automatic: boolean,
): Promise<import("../shared/work-records/auto-generation.ts").WorkRecordAutoGenerationResult | undefined> {
    if (!managedPersonalStoreActive()) return undefined;
    return await withManagedProjectConnection(async () => {
        const owner = await client(args.cwd, true);
        const response = (
            await owner.execute({
                kind: "read-retained-recording",
                reference: args.planName,
                pendingPublication: Boolean(args.pendingPublication),
            })
        ).result;
        if (!("retainedRecording" in response)) throw new Error("Owner returned another recording context.");
        const context = response.retainedRecording;
        if (!context) return undefined;
        if (automatic && context.proof.retainedPublicationPolicy?.autoGenerateRecords === false)
            return { status: "disabled", planName: args.planName, message: "Work Record generation is disabled." };
        if (!context.source)
            return {
                status: "skipped",
                planName: args.planName,
                reason: "parent_not_terminal",
                message: "Parent recording source is not ready.",
            };
        const command = {
            kind: "prepare-retained-record" as const,
            operationId: randomUUID(),
            planId: context.execution.planId,
            attemptId: context.execution.attempt.id,
            expectedRevision: operationHash(JSON.stringify(context.execution.controller)),
            pendingPublication: Boolean(args.pendingPublication),
        };
        try {
            const reserved = await mutateManagedPlan(args.cwd, { ...command, sections: null });
            if (!("recordId" in reserved) || !reserved.recordId)
                throw new Error("Retained recording identity is unavailable.");
            const { generateRecorderSections } = await import("../shared/work-records/generation.ts");
            const sections =
                context.preparation?.sections ||
                (await generateRecorderSections(args.cwd, context.source, args, reserved.recordId));
            await mutateManagedPlan(args.cwd, { ...command, operationId: randomUUID(), sections });
            const record = (await listManagedWorkRecords(args.cwd)).find(
                (entry) => entry.attrs.recordId === reserved.recordId,
            );
            if (!record) throw new Error("Retained canonical record is unavailable.");
            if (args.pendingPublication && context.proof.retainedPublicationPolicy?.workRecords) {
                const { mkdir, lstat, writeFile } = await import("node:fs/promises");
                const { basename, dirname } = await import("node:path");
                const copyPath = `docs/work-records/${basename(record.path)}`;
                let cursor = context.execution.attempt.path;
                for (const segment of copyPath.split("/")) {
                    cursor = join(cursor, segment);
                    const entry = await lstat(cursor).catch((error) => {
                        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
                        throw error;
                    });
                    if (entry?.isSymbolicLink()) throw new Error("Retained delivery copy contains a symbolic link.");
                }
                const existing = await readFile(cursor, "utf8").catch((error) => {
                    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
                    throw error;
                });
                if (existing !== undefined && existing !== record.markdown)
                    throw new Error("Retained record copy collides with editor content.");
                await mkdir(dirname(cursor), { recursive: true });
                await writeFile(cursor, record.markdown);
                const { recordPlanWorkRecord } = await import("./recording.ts");
                await recordPlanWorkRecord(
                    context.execution.attempt.path,
                    {
                        name: context.source.name,
                        planId: context.source.planId,
                        sourceKind: "active",
                        recordingAttemptId: context.execution.attempt.id,
                    },
                    {
                        status: "generated",
                        recordId: record.attrs.recordId,
                        path: copyPath,
                        lastAttemptAt: record.attrs.createdAt,
                    },
                );
            }
            return {
                status: "generated",
                planName: args.planName,
                recordId: record.attrs.recordId,
                path: record.path,
                message: "Work Record retained by its personal owner.",
            };
        } catch (error) {
            return {
                status: "failed",
                planName: args.planName,
                error: error instanceof Error ? error.message : String(error),
                message: "Retained recording remains recoverable.",
            };
        }
    });
}

export async function settleRetainedExecutionRecording(cwd: string, attempt: PublicationAttempt): Promise<boolean> {
    const selected = currentManagedRetainedExecution();
    if (!selected) return false;
    return await withManagedProjectConnection(async () => {
        if (selected.planId !== attempt.planId || selected.attempt.id !== attempt.attemptId)
            throw new Error("Recording settlement names another retained execution.");
        const current = await readManagedRetainedExecution(cwd, selected.planId, selected.attempt.id);
        if (!current) throw new Error("Retained execution is unavailable before recording settlement.");
        await mutateManagedPlan(cwd, {
            kind: "settle-retained-record",
            operationId: randomUUID(),
            planId: selected.planId,
            attemptId: selected.attempt.id,
            expectedRevision: operationHash(JSON.stringify(current.controller)),
        });
        return true;
    });
}

export async function authorManagedChildren(
    cwd: string,
    parentName: string,
    children: import("@runwield/plans/authoring").ChildFeaturePlanDescriptor[],
    options: import("../plan-store.ts").PlanWriteOptions,
    finalize: boolean,
): Promise<SavedChildFeaturePlan[]> {
    return await withManagedProjectConnection(async () => {
        const selected = await selectManagedPlan(cwd, parentName);
        const { onChildPlanWritten, collaborationLockBypass, ...preconditions } = options;
        if (collaborationLockBypass)
            throw new Error("Collaboration authorization must be handled by the personal owner.");
        const receipt = await mutateManagedPlan(cwd, {
            kind: "author-children",
            operationId: randomUUID(),
            planId: selected.planId,
            expectedRevision: selected.revision,
            children,
            options: preconditions,
            finalize,
        });
        const owner = await client(cwd, true);
        if (!("operationId" in receipt)) throw new Error("Child authoring receipt is unavailable.");
        const result = (
            await owner.execute({
                kind: "read-children-result",
                planId: selected.planId,
                operationId: receipt.operationId,
            })
        ).result;
        if (!("children" in result)) throw new Error("Owner returned another child authoring result.");
        const written = result.children.map((child) => ({ ...child, path: managedLocator(cwd, child.path) }));
        for (const child of written) await onChildPlanWritten?.(child);
        return written;
    });
}

export async function snapshotManagedSequence(cwd: string, name: string, planId?: string) {
    return await withManagedProjectConnection(async () => {
        const selected = await selectManagedPlan(cwd, planId ?? name, planId !== undefined);
        const owner = await client(cwd, true);
        const result = (await owner.execute({ kind: "sequence-snapshot", planId: selected.planId })).result;
        if (!("sequenceDocuments" in result)) throw new Error("Owner returned another Sequence snapshot.");
        return result.sequenceDocuments.map((document) => ({
            ...document,
            planPath: managedLocator(cwd, document.planPath),
        }));
    });
}
export async function prepareManagedSequence(
    cwd: string,
    name: string,
    inputs?: import("@runwield/plans/lifecycle").SequenceChildInput[],
) {
    return await withManagedProjectConnection(async () => {
        const current = currentManagedPlanSelection();
        const selected =
            current?.planName === name
                ? await selectManagedPlan(cwd, current.planId, true)
                : await selectManagedPlan(cwd, name);
        await mutateManagedPlan(cwd, {
            kind: "prepare-sequence",
            planId: selected.planId,
            operationId: randomUUID(),
            expectedRevision: selected.revision,
            inputs: inputs ?? null,
        });
        return await snapshotManagedSequence(cwd, selected.planName, selected.planId);
    });
}
type SequenceReviewOptions = import("./sequence-review.ts").ApplySequenceReviewOptions;

async function commitManagedSequenceDecision(options: SequenceReviewOptions) {
    const parent = options.documents[0];
    if (!parent) throw new Error("Sequence review has no parent.");
    const receipt = await mutateManagedPlan(options.cwd, {
        kind: "sequence-decision",
        planId: parent.planId,
        operationId: options.operationId ?? randomUUID(),
        expectedRevision: parent.revision,
        documents: options.documents,
        decision: options.decision,
    });
    return { planId: parent.planId, operationId: receipt.operationId };
}

/** Public review returns the owner-projected decision and keeps the private receipt identity. */
export async function applyManagedSequenceReview(options: SequenceReviewOptions) {
    return await withManagedProjectConnection(async () => {
        const reference = await commitManagedSequenceDecision(options);
        const owner = await client(options.cwd, true);
        const { result } = await owner.execute({ kind: "read-sequence-result", ...reference, projection: "review" });
        if (!("sequenceReview" in result)) throw new Error("Owner returned another Sequence review result.");
        return { ...result.sequenceReview, managedSequenceOperationId: reference.operationId };
    });
}

/** Fetch the exact saved dispatch data only when a workflow needs to continue. */
export async function readManagedSequenceHandoff(cwd: string, planId: string, operationId: string) {
    const owner = await client(cwd, true);
    const { result } = await owner.execute({ kind: "read-sequence-result", planId, operationId });
    if (!("sequenceResult" in result)) throw new Error("Owner returned another Sequence result.");
    return result.sequenceResult;
}

export async function applyManagedSequenceDecision(options: SequenceReviewOptions): Promise<SequenceReviewResult> {
    return await withManagedProjectConnection(async () => {
        const { planId, operationId } = await commitManagedSequenceDecision(options);
        const result = await readManagedSequenceHandoff(options.cwd, planId, operationId);
        if (options.hostedSession && options.toolCallId && result.workflowOutcome) {
            if (result.workflowOutcome.outcome === "approved_execute") {
                const { approval, planName } = result.workflowOutcome;
                const { readApprovedExecutionEvidence, SAVED_APPROVAL_CHANGED } =
                    await import("../shared/workflow/plan-actions.ts");
                if (!approval || !planName || !(await readApprovedExecutionEvidence(options.cwd, planName, approval))) {
                    const { emitSystemStatus } = await import("@runwield/session-runtime/host");
                    emitSystemStatus(options.hostedSession, SAVED_APPROVAL_CHANGED, { header: "RunWield" });
                    return result;
                }
                options.hostedSession.setWorkflowPlanName(planName);
            }
            const { workflowEvents } = await import("@runwield/workflow/events");
            try {
                workflowEvents(options.hostedSession).publish({
                    toolCallId: options.toolCallId,
                    kind: "plan_written",
                    payload: result.workflowOutcome,
                });
            } catch (error) {
                return {
                    ...result,
                    cancellationReason: "sequence_handoff_failed",
                    feedback: `The Sequence decision was saved, but its workflow handoff could not be published. Reopen the saved Sequence to retry. ${error instanceof Error ? error.message : String(error)}`,
                };
            }
        }
        return result;
    });
}

export async function projectManagedEpic(
    cwd: string,
    parentName: string,
    childName: string,
    projection: "notes" | "deviations",
    notes: import("@runwield/tools").ReviewIntegrationNote[] = [],
): Promise<string | null> {
    return await withManagedProjectConnection(async () => {
        const parent = await selectManagedPlan(cwd, parentName);
        const child = await selectManagedPlan(cwd, childName);
        const outcome = await mutateManagedPlan(cwd, {
            kind: "epic-projection",
            operationId: randomUUID(),
            planId: parent.planId,
            expectedRevision: parent.revision,
            childPlanId: child.planId,
            childRevision: child.revision,
            projection,
            notes,
        });
        return "revision" in outcome && outcome.revision !== parent.revision ? `docs/plans/${parentName}.md` : null;
    });
}
export async function recordManagedDeviation(
    cwd: string,
    name: string,
    proposal: import("@runwield/plans/format").PlanDeviationProposal,
    expectedRevision: string,
) {
    return await withManagedProjectConnection(async () => {
        const before = await readManagedPlan(cwd, name);
        if (!before?.attrs.planId) throw new Error("Deviation Plan is unavailable.");
        const { appendPlanDeviation } = await import("@runwield/plans/format");
        const result = appendPlanDeviation(before.attrs.planDeviations, proposal);
        await mutateManagedPlan(cwd, {
            kind: "record-deviation",
            operationId: randomUUID(),
            planId: before.attrs.planId,
            expectedRevision,
            proposal,
        });
        return result;
    });
}

export async function shareManagedPlan(cwd: string, options: import("@runwield/plans/sharing").PlanShareIntent) {
    return await withManagedProjectConnection(async () => {
        const { owner, checkout } = await clientAccess(cwd, true);
        const { assertOwnedPlanShareResult, resolveActivePlanName } = await import("./collaboration/sharing.ts");
        const { assertShareServerMatches } = await import("./collaboration/share.ts");
        const selectedServer = options.planId === undefined ? undefined : options.planServer;
        const planId =
            options.planId ??
            plans.identity.parse(
                (await readManagedPlan(cwd, await resolveActivePlanName(cwd, options.target)))?.attrs.planId,
            );
        if (!planId) throw new Error("Plan sharing requires a durable Plan ID.");
        const command: ProjectStoreCommand = {
            kind: "collaboration",
            operationId: randomUUID(),
            planId,
            intent: { action: "share", options },
        };
        const result = await executeRetainedManagedMutation(
            {
                cwd,
                binding: owner.binding,
                checkout,
                command,
                artifactRevisionSource: "explicit",
                share: {
                    planId,
                    reference: options.target,
                    async inspectLegacy(operationId) {
                        const { result } = await owner.execute({ kind: "inspect-share-identity", operationId });
                        if (!("sharePlanId" in result)) throw new Error("Owner returned another share identity.");
                        return { planId: result.sharePlanId, effectStarted: result.shareEffectStarted };
                    },
                    async readCurrentPlan() {
                        return (await listManagedPlans(cwd)).find((entry) => entry.attrs.planId === planId);
                    },
                },
            },
            (binding, retained) => validateProjectStoreRequest({ binding, command: retained }),
            async (retained) => {
                if (retained.kind !== "collaboration" || retained.intent.action !== "share")
                    throw new Error("Collaboration action changed.");
                const prior = retained.intent.options;
                const priorServer = prior.planId === undefined ? undefined : prior.planServer;
                if (selectedServer !== undefined && priorServer !== undefined)
                    assertShareServerMatches(priorServer, selectedServer);
                const shareAssertion =
                    selectedServer !== undefined && priorServer === undefined
                        ? { planId, serverUrl: selectedServer }
                        : undefined;
                const { result: receipt } = await owner.execute(retained, undefined, shareAssertion);
                if (!("operationId" in receipt) || !("status" in receipt) || receipt.status !== "completed")
                    throw new Error("Collaboration operation receipt is unavailable.");
                const { result } = await owner.execute({
                    kind: "read-collaboration-result",
                    operationId: receipt.operationId,
                });
                if (
                    !("collaborationResult" in result) ||
                    (result.collaborationResult.action !== "share" &&
                        result.collaborationResult.action !== "share-gone") ||
                    result.collaborationResult.value.planId !== planId
                )
                    throw new Error("The Plan owner returned a different share.");
                if (result.collaborationResult.action === "share")
                    assertOwnedPlanShareResult(result.collaborationResult.value, planId, selectedServer);
                return result.collaborationResult;
            },
        );
        if (result.action === "share-gone") throw new SharedSpaceGoneError();
        return result.value;
    });
}
export async function pushManagedPlan(
    cwd: string,
    intent: import("@runwield/plans/collaboration-push").PlanPushIntent,
): Promise<PushedPlanRevision> {
    return await withManagedProjectConnection(async () => {
        const { owner, checkout } = await clientAccess(cwd, true);
        const { assertOwnedPlanPushResult } = await import("./collaboration/push.ts");
        const target = intent.target;
        let catalog: ReturnType<typeof listManagedPlans> | undefined;
        const readCatalog = () => (catalog ??= listManagedPlans(cwd));
        const matchingPlans = async (reference: string) =>
            (await readCatalog()).filter(({ name, attrs }) => name === reference || attrs.planId === reference);
        const inspectLegacy = async (operationId: string) => {
            const { result } = await owner.execute({ kind: "inspect-push-identity", operationId });
            if (!("pushPlanId" in result)) throw new Error("Owner returned another push identity.");
            return { planId: result.pushPlanId, effectStarted: result.pushEffectStarted };
        };
        let planId = intent.planId;
        let expectedOperationId: string | undefined;
        if (target !== undefined) {
            // A Plan name can be reused while its original push is awaiting acknowledgment.
            const retained = await findRetainedManagedPush(cwd, owner.binding, checkout, target, inspectLegacy);
            if (retained) {
                planId = retained.planId;
                expectedOperationId = retained.operationId;
            } else {
                const matches = await matchingPlans(target);
                if (matches.length > 1)
                    throw new Error(`Multiple Plans matched ${target}; use a unique Plan name or planId.`);
                if (matches.length === 0) throw new Error(`Active Plan not found: ${target}`);
                planId = plans.identity.parse(matches[0].attrs.planId);
            }
        }
        if (!planId) throw new Error("Plan push requires a durable Plan ID.");
        const command: ProjectStoreCommand = {
            kind: "collaboration",
            operationId: randomUUID(),
            planId,
            intent: { action: "push", options: intent },
        };
        const readCurrentPlan = async () => (await readCatalog()).find(({ attrs }) => attrs.planId === planId);
        return await executeRetainedManagedMutation(
            {
                cwd,
                binding: owner.binding,
                checkout,
                command,
                artifactRevisionSource: "explicit",
                push: {
                    planId,
                    reference: target,
                    expectedOperationId,
                    inspectLegacy,
                    readCurrentPlan,
                    async readPlanIdByReference(reference) {
                        const matches = await matchingPlans(reference);
                        return matches.length === 1 ? plans.identity.parse(matches[0].attrs.planId) : undefined;
                    },
                },
            },
            (binding, retained) => validateProjectStoreRequest({ binding, command: retained }),
            async (retained) => {
                if (retained.kind !== "collaboration" || retained.intent.action !== "push")
                    throw new Error("Collaboration action changed.");
                const originalServer = retained.intent.options.planServer;
                if (
                    expectedOperationId &&
                    retained.intent.options.target !== undefined &&
                    Boolean(intent.projectSecrets) !== Boolean(retained.intent.options.projectSecrets)
                )
                    throw new Error("Retained push uses different secret-store settings.");
                if (
                    intent.planServer !== undefined &&
                    originalServer !== undefined &&
                    normalizePlanServerUrl(intent.planServer) !== normalizePlanServerUrl(originalServer)
                )
                    throw new PlanPushServerMismatchError();
                const serverUrl = originalServer === undefined ? intent.planServer : undefined;
                const assertion =
                    retained.planId === undefined || serverUrl !== undefined
                        ? { pushAssertion: { planId, ...(serverUrl !== undefined && { serverUrl }) } }
                        : undefined;
                const { result: receipt } = await owner.execute(retained, undefined, assertion);
                if (
                    !("operationId" in receipt) ||
                    receipt.operationId !== retained.operationId ||
                    !("status" in receipt) ||
                    receipt.status !== "completed" ||
                    !receipt.pushResultDigest
                )
                    throw new Error("Collaboration operation receipt is unavailable.");
                const { result } = await owner.execute({
                    kind: "read-collaboration-result",
                    operationId: receipt.operationId,
                });
                if (
                    !("collaborationResult" in result) ||
                    result.collaborationResult.action !== "push" ||
                    operationDigest(JSON.stringify(result.collaborationResult)) !== receipt.pushResultDigest
                )
                    throw new Error("The Plan owner returned a different push.");
                const value = result.collaborationResult.value;
                assertOwnedPlanPushResult(value, planId);
                const expectedServer = intent.planServer ?? originalServer;
                if (expectedServer !== undefined && normalizePlanServerUrl(expectedServer) !== value.serverUrl)
                    throw new PlanPushServerMismatchError();
                return value;
            },
        );
    });
}
export async function pullManagedPlan(
    cwd: string,
    intent: import("@runwield/plans/collaboration-pull").PlanPullIntent,
    expectedPlanId?: PlanId,
): Promise<import("./collaboration/pull.ts").OwnedPlanPullResult> {
    return await withManagedProjectConnection(async () => {
        const { assertOwnedPlanPullResult } = await import("./collaboration/pull.ts");
        const { owner, checkout } = await clientAccess(cwd, true);
        const command: ProjectStoreCommand = {
            kind: "collaboration",
            intent: { action: "pull", options: intent },
            ...(expectedPlanId ? { planId: expectedPlanId } : {}),
            operationId: randomUUID(),
        };
        const readResult = async (operationId: string) => {
            const { result } = await owner.execute({ kind: "read-collaboration-result", operationId });
            if (!("collaborationResult" in result) || result.collaborationResult.action !== "pull")
                throw new Error("Collaboration action changed.");
            return result.collaborationResult.value;
        };
        const completed = new Map<string, RetainedPulledPlanRevision>();
        const legacySourceUrl = async () => {
            if (isMaintainerLinkTarget(intent.target)) return parseMaintainerPullLink(intent.target).serverUrl;
            const plan =
                expectedPlanId === undefined
                    ? await readManagedPlan(cwd, intent.target)
                    : (await listManagedPlans(cwd)).find(({ attrs }) => attrs.planId === expectedPlanId);
            return plan?.attrs.collaborationServerUrl;
        };
        return await executeRetainedManagedMutation(
            {
                cwd,
                binding: owner.binding,
                checkout,
                command,
                artifactRevisionSource: "explicit",
                pull: {
                    readSourceServer: legacySourceUrl,
                    async readCompletedServer(operationId) {
                        const value = await readResult(operationId);
                        completed.set(operationId, value);
                        return value.serverUrl;
                    },
                },
            },
            (binding, retained) => validateProjectStoreRequest({ binding, command: retained }),
            async (retained) => {
                if (retained.kind !== "collaboration" || retained.intent.action !== "pull")
                    throw new Error("Collaboration action changed.");
                const options = retained.intent.options;
                let value = completed.get(retained.operationId);
                if (!value) {
                    if (intent.planServer === undefined && options.planServer !== undefined) {
                        // Old owners treated this hint as a destination. Recheck the binding before a wire replay.
                        const serverUrl = await legacySourceUrl();
                        if (
                            !serverUrl ||
                            normalizePlanServerUrl(options.planServer) !== normalizePlanServerUrl(serverUrl)
                        )
                            throw new Error("Pull belongs to a different Plan Server.");
                    }
                    const { result: receipt } = await owner.execute(retained);
                    if (!("operationId" in receipt) || !("status" in receipt) || receipt.status !== "completed")
                        throw new Error("Collaboration operation receipt is unavailable.");
                    value = await readResult(receipt.operationId);
                }
                const planId = assertOwnedPlanPullResult(options, value, expectedPlanId);
                return {
                    ...value,
                    planId,
                    ...(value.planPath ? { planPath: managedLocator(cwd, value.planPath) } : {}),
                };
            },
        );
    });
}
interface ApprovedUnshare {
    confirmation: string;
    details: UnsharePlanConfirmation;
}

type ManagedUnsharePreferences = Pick<
    import("./collaboration/unshare.ts").UnsharePlanOptions,
    "force" | "planServer" | "projectSecrets" | "confirmation"
>;

type ManagedUnshareResult =
    (UnsharedPlan & { action: "removed"; planId: PlanId }) | { action: "cancelled"; planId: PlanId };

async function runManagedUnshare(
    cwd: string,
    target: ManagedUnshareTarget,
    confirm: UnsharePlanOptions["confirm"] | undefined,
    preferences: ManagedUnsharePreferences = {},
): Promise<ManagedUnshareResult> {
    return await withManagedProjectConnection(async () => {
        const { assertRetainedUnshareResult } = await import("./collaboration/operation-state.ts");
        const { owner, checkout } = await clientAccess(cwd, true);
        const legacy = await findRetainedLegacyManagedUnshare(cwd, owner.binding, checkout, target, async (command) => {
            const { result } = await owner.execute({
                kind: "recover-legacy-unshare",
                operationId: command.operationId,
                options: command.intent.options,
                ...target,
            });
            if (!("legacyUnshare" in result)) throw new Error("Owner returned another unshare result.");
            const recovery = result.legacyUnshare;
            if (recovery.status !== "completed") return recovery;
            const value = recovery.value;
            const planId = plans.identity.parse(value.planId);
            if (!planId || ![planId, value.planName].includes(command.intent.options.target))
                throw new Error("The Plan owner returned a different unshare.");
            assertRetainedUnshareResult(value, planId);
            const savedServer = command.intent.options.planServer;
            if (savedServer !== undefined && normalizePlanServerUrl(savedServer) !== value.serverUrl)
                throw new Error("The retained unshare belongs to a different Plan Server.");
            return recovery;
        });
        if (legacy) {
            if (legacy.result.status === "uncertain")
                throw new Error("An earlier approved unshare is pending for this Plan reference.");
            if (legacy.result.status === "completed") {
                const result = legacy.result.value;
                if (
                    preferences.planServer !== undefined &&
                    normalizePlanServerUrl(preferences.planServer) !== result.serverUrl
                )
                    throw new Error("The retained unshare belongs to a different Plan Server.");
                const planId = plans.identity.parse(result.planId);
                if (!planId) throw new Error("The Plan owner returned a different unshare.");
                await legacy.acknowledge();
                return { ...result, action: "removed", planId };
            }
            await legacy.acknowledge();
            if (preferences.force || preferences.confirmation !== undefined || !confirm)
                throw new Error(
                    "The earlier unshare approval was retired. Run unshare again to approve the current Shared Space.",
                );
        }
        const pending = await findRetainedManagedUnshare(cwd, owner.binding, checkout, target);
        let planId = pending?.planId ?? target.planId;
        if (planId === undefined) {
            const plansAtReference = (await listManagedPlans(cwd)).filter(
                ({ name, attrs }) => name === target.reference || attrs.planId === target.reference,
            );
            if (plansAtReference.length > 1)
                throw new Error(`Multiple Plans matched ${target.reference}; use a unique Plan name or planId.`);
            planId = plans.identity.parse(plansAtReference[0]?.attrs.planId);
        }
        if (planId === undefined) throw new Error(`Active Plan not found: ${target.reference}`);
        const boundPlanId = planId;
        const retainedPreferences = pending?.intent.options;
        const projectSecrets = retainedPreferences ? retainedPreferences.projectSecrets : preferences.projectSecrets;
        const planServer = preferences.planServer ?? retainedPreferences?.planServer;
        const sourcePreferences = {
            ...(projectSecrets !== undefined && { projectSecrets }),
            ...(planServer !== undefined && { planServer }),
        };
        const approve = async ({ confirmation, details }: ApprovedUnshare) => {
            if (preferences.confirmation !== undefined) {
                if (preferences.confirmation !== confirmation)
                    throw new ProjectStorePreconditionError("Shared Space changed after unshare confirmation.");
                return true;
            }
            if (preferences.force) return true;
            if (!confirm) throw new Error("Unshare requires the execution terminal's explicit confirmation.");
            return (await confirm(Object.freeze({ ...details }))) === true;
        };
        const run = async (command: ProjectStoreCommand & { operationId: string }, shown: UnsharePlanConfirmation) =>
            await executeRetainedManagedMutation(
                { cwd, binding: owner.binding, checkout, command, artifactRevisionSource: "explicit" },
                (binding, retained) => validateProjectStoreRequest({ binding, command: retained }),
                async (retained) => {
                    if (
                        retained.kind !== "collaboration" ||
                        retained.intent.action !== "unshare" ||
                        retained.planId !== boundPlanId
                    )
                        throw new Error("Collaboration action changed.");
                    if (retained.operationId !== command.operationId)
                        throw new Error("A different unshare is pending for this Plan.");
                    const { result: receipt } = await owner.execute(retained);
                    if (
                        !("operationId" in receipt) ||
                        receipt.operationId !== retained.operationId ||
                        !("status" in receipt) ||
                        receipt.status !== "completed"
                    )
                        throw new Error("Collaboration operation receipt is unavailable.");
                    const { result } = await owner.execute({
                        kind: "read-collaboration-result",
                        operationId: receipt.operationId,
                    });
                    if (
                        !("collaborationResult" in result) ||
                        result.collaborationResult.action !== "unshare" ||
                        operationDigest(JSON.stringify(result.collaborationResult)) !== receipt.unshareResultDigest
                    )
                        throw new Error("The Plan owner returned a different unshare.");
                    const value = result.collaborationResult.value;
                    assertRetainedUnshareResult(value, boundPlanId);
                    if (
                        value.planName !== shown.planName ||
                        value.serverUrl !== shown.serverUrl ||
                        value.spaceId !== shown.spaceId ||
                        value.revision !== shown.revision ||
                        value.alreadyDeleted !== shown.alreadyDeleted
                    )
                        throw new Error("The Plan owner returned a different unshare.");
                    return { ...value, action: "removed", planId: boundPlanId } as const;
                },
            );
        const preview = async (): Promise<ApprovedUnshare> => {
            const { result } = await owner.execute({
                kind: "unshare-preview",
                options: { planId: boundPlanId, ...sourcePreferences },
            });
            if (!("unsharePreview" in result) || !result.unsharePreview.details)
                throw new Error("Owner returned another unshare preview.");
            return { confirmation: result.unsharePreview.confirmation, details: result.unsharePreview.details };
        };
        const commandFor = ({ confirmation, details }: ApprovedUnshare) => ({
            kind: "collaboration" as const,
            operationId: randomUUID(),
            planId: boundPlanId,
            intent: {
                action: "unshare" as const,
                options: { planId: boundPlanId, confirmation, approved: details, ...sourcePreferences },
            },
        });
        const first = pending
            ? { confirmation: pending.intent.options.confirmation, details: pending.intent.options.approved }
            : await preview();
        if (pending && planServer !== undefined && normalizePlanServerUrl(planServer) !== first.details.serverUrl)
            throw new Error(
                "Plan Server override does not match the local Shared Plan collaborationServerUrl; refusing to unshare a different server.",
            );
        if (!pending && !(await approve(first))) return { action: "cancelled", planId: boundPlanId };
        try {
            return await run(pending ?? commandFor(first), first.details);
        } catch (error) {
            if (!(error instanceof PlanUnshareAlreadyDeletedError) || first.details.alreadyDeleted) throw error;
            const cleanup = await preview();
            if (
                !cleanup.details.alreadyDeleted ||
                cleanup.details.planName !== first.details.planName ||
                cleanup.details.serverUrl !== first.details.serverUrl ||
                cleanup.details.spaceId !== first.details.spaceId
            )
                throw error;
            if (!(await approve(cleanup))) return { action: "cancelled", planId: boundPlanId };
            return await run(commandFor(cleanup), cleanup.details);
        }
    });
}

export async function unshareManagedPlanById(
    cwd: string,
    planId: PlanId,
    { confirm }: UnsharePlanOptions,
): Promise<UnsharePlanResult> {
    const result = await runManagedUnshare(cwd, { planId }, confirm);
    if (result.action === "cancelled") return result;
    const { deletedSecretCount: _count, localMetadataCleared: _cleared, ...removed } = result;
    return removed;
}

export async function unshareManagedPlan(
    { cwd = managedExecutionRoot(), target, ...preferences }: import("./collaboration/unshare.ts").UnsharePlanOptions,
    confirm?: (message: string) => boolean | Promise<boolean>,
): Promise<UnsharedPlan> {
    const { unshareConfirmationMessage } = await import("./collaboration/unshare.ts");
    const result = await runManagedUnshare(
        cwd,
        { reference: target },
        confirm ? (details) => confirm(unshareConfirmationMessage(details)) : undefined,
        preferences,
    );
    if (result.action === "cancelled")
        throw new Error("Unshare cancelled; remote Shared Space and local collaboration metadata were not changed.");
    const { action: _action, ...value } = result;
    return value;
}

export async function reopenManagedPlanReview(
    cwd: string,
    name: string,
    attemptId: string,
    expectedRevision?: string,
): Promise<void> {
    return await withManagedProjectConnection(async () => {
        const selected = await selectManagedPlan(cwd, name);
        await mutateManagedPlan(cwd, {
            kind: "reopen-review",
            operationId: randomUUID(),
            planId: selected.planId,
            expectedRevision: expectedRevision ?? selected.revision,
            attemptId,
        });
    });
}

export async function recoverManagedExecution(
    cwd: string,
    name: string,
    action: Exclude<import("@runwield/plans/project-store-wire").ProjectStoreRecoveryAction["action"], "recreate">,
    expectedRevision?: string,
    attemptId?: string,
    controllerRevision?: number,
) {
    return await withManagedProjectConnection(async () => {
        const selected = await selectManagedPlan(cwd, name);
        const execution = await readManagedExecution(cwd, selected.planId);
        if (attemptId && execution?.attemptId !== attemptId) throw new Error("Recovery attempt changed.");
        await mutateManagedPlan(cwd, {
            kind: "recover-execution",
            operationId: randomUUID(),
            planId: selected.planId,
            expectedRevision: expectedRevision ?? selected.revision,
            attemptId: execution?.attemptId ?? null,
            action,
            controllerRevision: controllerRevision ?? null,
        });
        const current = await readManagedPlan(cwd, selected.planId);
        if (!current) throw new Error("Recovered Plan is unavailable.");
        return current.attrs;
    });
}

export async function recreateManagedExecution(
    cwd: string,
    replacementAttemptId: string,
    { planId, originalAttemptId, expectedRevision, operationId }: ManagedExecutionRecreationContext,
): Promise<PlanFrontMatter> {
    return await withManagedProjectConnection(async () => {
        await mutateManagedPlan(cwd, {
            kind: "recover-execution",
            operationId,
            planId,
            expectedRevision,
            attemptId: originalAttemptId,
            replacementAttemptId,
            action: "recreate",
            controllerRevision: null,
        });
        const current = await readManagedPlan(cwd, planId);
        if (current?.attrs.planId !== planId) throw new Error("Recovered Plan is unavailable.");
        return current.attrs;
    });
}

export async function readManagedRelatedController(cwd: string, member: WorkflowIdentity) {
    const selected = currentManagedRetainedExecution();
    if (!selected) throw new Error("Related controller has no original execution admission.");
    const result = (
        await (
            await client(cwd, true)
        ).execute({
            kind: "read-retained-family-controller",
            executionPlanId: selected.planId,
            attemptId: selected.attempt.id,
            member,
        })
    ).result;
    if (!("familyController" in result)) throw new Error("Owner returned another family result.");
    return result.familyController;
}
export async function writeManagedRelatedController(
    cwd: string,
    member: WorkflowIdentity,
    updates: import("@runwield/plans/controller-state").WorkflowControllerState,
    options: import("@runwield/plans/controller-state").ControllerWriteOptions,
) {
    return await withManagedProjectConnection(async () => {
        const selected = currentManagedRetainedExecution();
        if (!selected) throw new Error("Related controller has no original execution admission.");
        await mutateManagedPlan(cwd, {
            kind: "checkpoint-retained-family-controller",
            operationId: randomUUID(),
            executionPlanId: selected.planId,
            attemptId: selected.attempt.id,
            member,
            updates,
            options,
        });
        const saved = await readManagedRelatedController(cwd, member);
        if (!saved) throw new Error("Retained family controller is unavailable after checkpoint.");
        return saved;
    });
}

export async function saveManagedEpicArtifact(
    cwd: string,
    planId: PlanId,
    resource: EpicArtifactName,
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
                    resource,
                    body,
                },
                expectedRevision === undefined ? "observed" : "explicit",
            );
            if (!outcome.revision) throw new Error("Managed Epic artifact save has no revision.");
            return { body: decodePackageMarkdown(new TextEncoder().encode(body)), revision: outcome.revision };
        } catch (error) {
            if (!(error instanceof ProjectStorePreconditionError)) throw error;
            const current = await readManagedActivePlanById(cwd, planId);
            throw new StalePlanWriteError(revision, current?.revision ?? "missing");
        }
    });
}

export async function appendManagedEpicQa(
    cwd: string,
    epicPlanId: PlanId,
    childPlanId: PlanId,
    section: ManualQaSection,
) {
    return await withManagedProjectConnection(async () => {
        const parent = await selectManagedPlan(cwd, epicPlanId, true);
        const child = await selectManagedPlan(cwd, childPlanId, true);
        const result = await mutateManagedPlan(cwd, {
            kind: "append-epic-qa",
            operationId: randomUUID(),
            planId: epicPlanId,
            expectedRevision: parent.revision,
            childPlanId,
            childRevision: child.revision,
            childHeading: section.childHeading,
            checklistMarkdown: section.checklistMarkdown,
        });
        return result.qaStatus ?? "recorded";
    });
}

export async function importManagedPlans(cwd: string, selection: string, options: PlanImportOptions = {}) {
    return await withManagedProjectConnection(async () => {
        const completed = await mutateManagedPlan(cwd, {
            kind: "import-plans",
            operationId: randomUUID(),
            selection,
            ...options,
        });
        const result = (
            await (await client(cwd, true)).execute({ kind: "read-import-result", operationId: completed.operationId })
        ).result;
        if (!("importResult" in result)) throw new Error("Managed import result is unavailable.");
        const { owner, checkout } = await clientAccess(cwd, true);
        await acknowledgeManagedMutation(
            cwd,
            owner.binding,
            checkout,
            { kind: "import-plans", selection, ...options },
            completed.operationId,
        );
        return result.importResult;
    });
}

export async function inspectManagedOwner(
    cwd: string,
    repair: boolean,
): Promise<import("@runwield/plans/maintenance").DoctorIssue[]> {
    const owner = repair ? await client(cwd, true) : await client(cwd);
    if (!owner) return [];
    if (repair) {
        // Repair is idempotent and must run again for a later independent fault.
        const result = (await owner.execute({ kind: "repair-owner", operationId: randomUUID() })).result;
        if (!("status" in result) || result.status !== "completed")
            throw new Error("Managed owner repair remains pending.");
    }
    const result = (await owner.execute({ kind: "inspect-owner" })).result;
    if (!("ownerDiagnostics" in result)) throw new Error("Managed owner diagnostics are unavailable.");
    return result.ownerDiagnostics;
}

export async function settleRetainedExecutionAbandonment(cwd: string, name: string): Promise<void> {
    const selected = currentManagedRetainedExecution();
    if (!selected) return;
    return await withManagedProjectConnection(async () => {
        if (selected.planName !== name) throw new Error("Abandonment names another retained execution.");
        let current = await readManagedRetainedExecution(cwd, selected.planId, selected.attempt.id);
        if (!current) throw new Error("Retained execution is unavailable before abandonment.");
        if (current.controller.recovery) {
            await writeManagedRetainedController(
                cwd,
                { planId: selected.planId, planName: name },
                {},
                { recovery: null },
            );
            current = await readManagedRetainedExecution(cwd, selected.planId, selected.attempt.id);
            if (!current) throw new Error("Retained abandonment controller is unavailable.");
        }
        await mutateManagedPlan(cwd, {
            kind: "settle-retained-abandonment",
            operationId: randomUUID(),
            planId: selected.planId,
            attemptId: selected.attempt.id,
            expectedRevision: operationHash(JSON.stringify(current.controller)),
        });
    });
}

async function readHistoryPages(cwd: string, target: { planId: PlanId } | { reference: string }, version?: string) {
    const owner = await client(cwd);
    if (!owner) throw new Error("Plan history requires an admitted Plan.");
    return await readPagedStoreText(owner, (offset, snapshot) =>
        version === undefined
            ? { kind: "list-history", ...target, offset, snapshot }
            : { kind: "show-history", ...target, version, offset, snapshot },
    );
}
type PagedCommand = Extract<ProjectStoreCommand, { kind: "list-history" | "show-history" | "preview-retention" }>;
async function readPagedStoreText(
    owner: ProjectStoreClient,
    request: (offset: number, snapshot: string) => PagedCommand,
) {
    const text = await collectStorePages(async (offset, snapshot) => {
        const { result } = await owner.execute(request(offset, snapshot));
        if ("historyPage" in result) return result.historyPage;
        if ("retentionPage" in result) return result.retentionPage;
        throw new Error("Missing Project store page.");
    });
    if (text === null) throw new Error("Missing Project store page.");
    return text;
}

async function collectStorePages(
    readPage: (offset: number, snapshot: string) => Promise<StoreTextPage | null>,
): Promise<string | null> {
    const chunks: string[] = [];
    let offset = 0,
        snapshot = "";
    while (true) {
        const page = await readPage(offset, snapshot);
        if (page === null) {
            if (offset === 0) return null;
            throw new Error("Missing Project store page.");
        }
        chunks.push(page.text);
        if (page.complete) {
            const text = chunks.join("");
            if (operationHash(text) !== page.snapshot) throw new Error("Incomplete Project store response.");
            return text;
        }
        offset += page.text.length;
        snapshot = page.snapshot;
    }
}

export async function resolveManagedHistoryPlan(cwd: string, reference: string) {
    return parseHistoryList(await readHistoryPages(cwd, { reference })).planId;
}

export async function readManagedPlanHistory(cwd: string, planId: PlanId) {
    return parseHistoryList(await readHistoryPages(cwd, { planId }), planId);
}

export async function readManagedPlanMilestone(cwd: string, planId: PlanId, version: string) {
    return parseMilestoneDocuments(await readHistoryPages(cwd, { planId }, version));
}

export async function restoreManagedPlanMilestone(
    cwd: string,
    planId: PlanId,
    version: string,
    expectedRevision: string,
) {
    const result = await mutateManagedPlan(cwd, {
        kind: "restore-history",
        planId,
        version,
        expectedRevision,
        operationId: randomUUID(),
    });
    if (!result.revision) throw new Error("Managed history restore has no committed revision.");
    return result.revision;
}

type PreviewRetentionCommand = { kind: "preview-retention" };
type ConfirmRetentionCommand = Extract<ProjectStoreCommand, { kind: "confirm-retention" | "settle-prune-copies" }>;
export function requestManagedRetention(
    cwd: string,
    command: PreviewRetentionCommand,
): Promise<import("./retention.ts").RetentionPreview>;
export function requestManagedRetention(
    cwd: string,
    command: ConfirmRetentionCommand,
): Promise<import("@runwield/plans/maintenance").PruneResult>;
export async function requestManagedRetention(cwd: string, command: PreviewRetentionCommand | ConfirmRetentionCommand) {
    const owner = command.kind === "preview-retention" ? await client(cwd) : await client(cwd, true);
    if (!owner) {
        const policy = (await import("./retention.ts")).retentionPolicies(cwd);
        return {
            plans: {
                policy: policy.plans,
                units: [],
                due: [],
                ineligible: [],
                sparedByKeepLast: [],
                withinRetention: [],
            },
            records: { policy: policy.records, due: [] },
        };
    }
    if (command.kind === "preview-retention") {
        const preview: import("./retention.ts").RetentionPreview = JSON.parse(
            await readPagedStoreText(owner, (offset, snapshot) => ({ kind: "preview-retention", offset, snapshot })),
        );
        if (!Array.isArray(preview.plans?.due) || !Array.isArray(preview.records?.due))
            throw new Error("Invalid prune preview.");
        return preview;
    }
    const { result } = await owner.execute(command);
    if ("pruneResult" in result) return result.pruneResult;
    throw new Error("Missing retention result from the Project owner.");
}

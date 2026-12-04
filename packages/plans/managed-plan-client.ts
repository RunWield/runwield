import { randomUUID } from "node:crypto";
import { isAbsolute, join, relative } from "node:path";
import type { PlanId } from "@runwield/plan-storage-format";
import { projects, type ProjectIdentity } from "@runwield/projects";
import { mountedPersonalGlobalRoot, personalGlobalRoot } from "@runwield/resources/personal";
import type { WorkflowIdentity } from "./checkout-controller.ts";
import type { ControllerRecord, ControllerWriteOptions, WorkflowControllerState } from "./controller-state.ts";
import { currentManagedRetainedExecution, type RetainedManagedExecution } from "./managed-retained-execution.ts";
import type { IndividualReviewSource } from "./live-review.ts";
import type { PackageWorkflowInput, ProjectPlanDocument } from "./store.ts";
import { PlanAccessMismatchError, PlanNotFoundError } from "./store-errors.ts";
import { currentManagedPlanSelection } from "./managed-plan-scope.ts";
import {
    executeRetainedManagedMutation,
    findRetainedManagedExecutionCheckpointAttempt,
    type EpicArtifactRevisionSource,
} from "./managed-operation.ts";
import {
    managedProjectStoreAccess,
    withCurrentManagedProjectConnection,
    withManagedProjectConnection,
} from "./managed-project-connection.ts";
import { operationHash } from "./operation-receipts.ts";
import { projectPlanDocumentFields } from "./project-plan-files.ts";
import {
    ProjectStoreClient,
    validateProjectStoreRequest,
    type ProjectStoreCommand,
    type ProjectStoreReply,
    type StoreTextPage,
} from "./project-store-wire.ts";

interface ManagedClientAccess {
    owner: ProjectStoreClient;
    checkout: ProjectIdentity;
}

export function managedPlanClientAccess(cwd: string, admit: true): Promise<ManagedClientAccess>;
export function managedPlanClientAccess(cwd: string, admit: boolean): Promise<ManagedClientAccess | undefined>;
export async function managedPlanClientAccess(cwd: string, admit: boolean): Promise<ManagedClientAccess | undefined> {
    const access = await managedProjectStoreAccess(cwd, admit);
    if (!access) {
        if (admit) throw new Error("Managed Plan owner admission returned no binding.");
        return undefined;
    }
    return { owner: new ProjectStoreClient(access.request, access.binding), checkout: access.checkout };
}

export function managedPlanClient(cwd: string, admit: true): Promise<ProjectStoreClient>;
export function managedPlanClient(cwd: string, admit?: false): Promise<ProjectStoreClient | undefined>;
export async function managedPlanClient(cwd: string, admit = false): Promise<ProjectStoreClient | undefined> {
    return (await managedPlanClientAccess(cwd, admit))?.owner;
}

/** Locate the admitted Project’s Plan documents on the execution host. */
export function managedDocumentRoot(cwd: string): string {
    const inspected = projects.checkout.inspect(cwd);
    if (inspected.kind !== "existing") throw new Error("Managed document requires admitted identity.");
    return join(mountedPersonalGlobalRoot() ?? personalGlobalRoot(), "projects", inspected.identity.projectId, "plans");
}

export function managedLocator(cwd: string, path: string, toOwner = false): string {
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

export async function readManagedPlan(cwd: string, reference: string) {
    const owner = await managedPlanClient(cwd);
    if (!owner) return null;
    const result = (await owner.execute({ kind: "resolve-plan", reference: managedLocator(cwd, reference, true) }))
        .result;
    if (!("plan" in result)) throw new Error("Managed owner returned another query result.");
    const plan = result.plan;
    const selected = currentManagedPlanSelection();
    if (selected?.planName === reference && plan?.attrs.planId !== selected.planId) {
        const detail = "The bound Plan identity changed.";
        if (!plan?.attrs.planId) throw new Error(detail);
        throw new PlanAccessMismatchError(detail);
    }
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

export async function readManagedExecution(cwd: string, planId: string, mode: "admit" | "inspect" = "admit") {
    const owner = mode === "inspect" ? await managedPlanClient(cwd) : await managedPlanClient(cwd, true);
    if (!owner) return null;
    const result = (await owner.execute({ kind: "read-execution", planId })).result;
    if (!("execution" in result)) throw new Error("Managed execution context is unavailable.");
    return result.execution;
}

export async function readManagedRetainedExecution(
    cwd: string,
    reference: string,
    attemptId?: string,
): Promise<RetainedManagedExecution | undefined> {
    const owner = await managedPlanClient(cwd);
    if (!owner) return undefined;
    const result = (await owner.execute({ kind: "read-retained-execution", reference, attemptId: attemptId || null }))
        .result;
    if (!("retainedExecution" in result)) throw new Error("Managed owner returned another retained execution result.");
    return result.retainedExecution ?? undefined;
}

export async function writeManagedRetainedController(
    cwd: string,
    identity: WorkflowIdentity,
    updates: WorkflowControllerState,
    options: ControllerWriteOptions,
): Promise<ControllerRecord> {
    return await withManagedProjectConnection(async () => {
        const selected = currentManagedRetainedExecution();
        if (
            !selected ||
            selected.planName !== identity.planName ||
            (identity.planId && selected.planId !== identity.planId)
        )
            throw new PlanAccessMismatchError("Retained controller names another Plan.");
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

export async function readManagedRelatedController(cwd: string, member: WorkflowIdentity) {
    const selected = currentManagedRetainedExecution();
    if (!selected) throw new Error("Related controller has no original execution admission.");
    const result = (
        await (
            await managedPlanClient(cwd, true)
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
    updates: WorkflowControllerState,
    options: ControllerWriteOptions,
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

/** Retain the reviewed input after the host resolves the selected Plan. */
export async function captureManagedReviewInput(
    cwd: string,
    planId: string,
    expectedRevision: string,
): Promise<PackageWorkflowInput> {
    const owner = await managedPlanClient(cwd, true);
    const { result } = await owner.execute({ kind: "capture-review", planId, expectedRevision });
    if (!("reviewInput" in result)) throw new Error("Managed owner returned another review result.");
    return result.reviewInput;
}

export async function managedReviewSourceStillMatches(review: IndividualReviewSource): Promise<boolean> {
    const { packageInput, reviewEvidence } = review;
    if (!packageInput || !reviewEvidence) return false;
    return await withManagedProjectConnection(async () => {
        const owner = await managedPlanClient(review.cwd, true);
        const { result } = await owner.execute({
            kind: "check-review-source",
            planId: reviewEvidence.planId,
            expectedRevision: review.planRevision,
            sourceStatus: review.originalAttrs.status ?? "draft",
            sourceMarkdown: review.planWithFrontMatter,
            controllerRevision: review.expectedControllerRevision ?? null,
            sourceWorktree: reviewEvidence.worktree,
            input: packageInput,
        });
        return "reviewSourceMatches" in result && result.reviewSourceMatches;
    });
}

export async function readManagedPlanResource(cwd: string, planId: string) {
    const owner = await managedPlanClient(cwd);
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

export async function executeManagedMutation<Result>(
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
        const { owner, checkout } = await managedPlanClientAccess(cwd, true);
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
            const { owner, checkout } = await managedPlanClientAccess(cwd, true);
            if (command.checkpoint.event === "publication_candidate_staged")
                throw new Error("Publication candidate staging requires its exact active attempt.");
            resolved = await findRetainedManagedExecutionCheckpointAttempt(cwd, owner.binding, checkout, {
                ...command,
                checkpoint: command.checkpoint,
            });
            resolved ??= (await readManagedExecution(cwd, command.planId))?.attemptId;
        }
        if (!resolved) throw new Error("Execution checkpoint belongs to another attempt.");
        const { checkpoint, ...intent } = command;
        return await mutateManagedPlan(cwd, { ...intent, attemptId: resolved, checkpoint });
    });
}

export async function collectStorePages(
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

type PagedCommand = Extract<ProjectStoreCommand, { kind: "list-history" | "show-history" | "preview-retention" }>;
export async function readPagedStoreText(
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

export async function readManagedRetentionPreviewText(cwd: string): Promise<string | null> {
    const owner = await managedPlanClient(cwd);
    if (!owner) return null;
    return await readPagedStoreText(owner, (offset, snapshot) => ({ kind: "preview-retention", offset, snapshot }));
}

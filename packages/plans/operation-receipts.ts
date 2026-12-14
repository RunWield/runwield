/** Owner-private receipt recovery. The package catalog lock protects both intent and effect. */
import type { ManualQaSectionAppend, ProjectPlanDocument } from "./store.ts";
import type { ProjectStoreIdentity } from "@runwield/projects";
import { normalizePlanId, type PlanId } from "@runwield/plan-storage-format";
import { toolRegistry } from "@runwield/tools";
import type { WorkflowControllerState, WorkflowWorktreeContext } from "./controller-state.ts";
import type { PlanFrontMatter } from "./document.ts";
import { parsePlanFrontMatter } from "./format.ts";
import type { ReviewDecision } from "./native-review-display.ts";
import type {
    PlanApprovalAction,
    PlanReviewApproval,
    ReviewAnswerReference,
    PlanReviewDecisionInput,
    PlanWorktreeExpectation,
    ProjectPlanLifecycleResult,
    ProjectPlanReviewEventResult,
} from "./lifecycle.ts";
import type { ProjectId } from "@runwield/projects";
import type { SharedPlanReviewEvidence } from "./live-review.ts";
import { localPackageLayout, normalizePackageName } from "./package-files.ts";
import { packageResources } from "./package-data.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, unlinkSync, lstatSync } from "node:fs";
import { dirname, join, relative, isAbsolute, sep, posix, win32 } from "node:path";
import { writeJsonAtomically, writeTextAtomically, syncParentDirectory } from "@runwield/resources/fs";
import { canonicalJson } from "@runwield/resources/canonical-json";

export class OperationRequestConflictError extends Error {}

/** Identifies the personal Project and repository recorded in existing operation receipts. */
export interface ProjectStoreBinding {
    projectId: ProjectId;
    repositoryId: string;
    ownerId: string;
}

/** Bind review answer evidence to the admitted store owner. */
export function planReviewReceiptBinding(owner: ProjectStoreIdentity): ProjectStoreBinding {
    return {
        projectId: owner.projectId,
        repositoryId: owner.repositoryId,
        ownerId: operationHash(owner.personalOwner.identity),
    };
}

export interface OperationOutcome {
    operationId: string;
    status: "completed" | "unstarted" | "pending" | "unavailable";
    revision?: string;
    recordId?: string;
    planId?: string;
    snapshotId?: string;
    snapshotDigest?: string;
    attemptId?: string;
    qaStatus?: ManualQaSectionAppend["status"];
}
interface Receipt {
    version: 1;
    operationId: string;
    digest: string;
    planId: string;
    registrationPending?: true;
    authoringDocumentDigest?: string;
    lifecycleDocumentDigest?: string;
    reviewAnswerDigest?: string;
    reviewResultDigest?: string;
    nativeSequenceSubmission?: ReviewAnswerReference;
    outcome: OperationOutcome;
}
interface OperationEffect {
    targetPlanId?: string;
    receipt: Receipt;
    path: string;
    beforeHash: string | null;
    after: string;
    afterHash: string;
}

interface AbsoluteOperationEffect extends OperationEffect {
    version: 1;
    identityPath?: string;
}

interface RelativeOperationEffect extends OperationEffect {
    version: 2;
    projectId: ProjectId;
    ownerId: string;
}

type Effect = AbsoluteOperationEffect | RelativeOperationEffect;

interface OperationScope {
    directory: string;
    receipt: Receipt;
    settlementRequired: boolean;
    lifecycleCommitRequired: boolean;
    authoring: boolean;
    authoringDocumentDigest?: string;
}
const operations = new AsyncLocalStorage<OperationScope>();
export function operationDigest(value: string): string {
    return operationHash(canonicalJson(value));
}
export const operationHash = (text: string) => createHash("sha256").update(text).digest("hex");
/** Canonical location for the admitted Project's package operation evidence. */
export function planOperationReceiptDirectory(owner: ProjectStoreIdentity): string {
    return localPackageLayout(owner).internal;
}

const receiptPath = (directory: string, id: string) => join(directory, "operations", `${id}.json`);
const effectPath = (directory: string) => join(directory, "operation-effect.json");
const maxReceiptBytes = 8192;

function assertSafePath(root: string, path: string): void {
    const rel = relative(root, path);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
        throw new Error("Operation evidence leaves its owner.");
    for (let current = path; current !== root; current = dirname(current)) {
        if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink())
            throw new Error("Operation evidence uses a symlink.");
    }
}
function readReceipt(directory: string, id: string): Receipt | null {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid operation identity.");
    const path = receiptPath(directory, id);
    assertSafePath(directory, path);
    if (!existsSync(path)) return null;
    if (!lstatSync(path).isFile() || lstatSync(path).size > maxReceiptBytes)
        throw new Error("Invalid operation receipt size.");
    const receipt: Receipt = JSON.parse(readFileSync(path, "utf8"));
    if (!validReceipt(receipt, id)) throw new Error("Operation receipt is contradictory.");
    return receipt;
}

function isDigest(value: string | undefined): boolean {
    return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function validReceipt(receipt: Receipt | null, id: string): boolean {
    if (
        receipt?.version !== 1 ||
        receipt.operationId !== id ||
        typeof receipt.planId !== "string" ||
        receipt.outcome?.operationId !== id ||
        !isDigest(receipt.digest)
    )
        return false;
    const { outcome } = receipt;
    const hasSnapshot =
        outcome.snapshotId !== undefined || outcome.snapshotDigest !== undefined || outcome.attemptId !== undefined;
    return (
        ["unstarted", "completed", "pending"].includes(outcome.status) &&
        (receipt.registrationPending === undefined ||
            (receipt.registrationPending === true && outcome.status === "unstarted")) &&
        (receipt.authoringDocumentDigest === undefined ||
            (outcome.status === "completed" &&
                outcome.planId === receipt.planId &&
                isDigest(receipt.authoringDocumentDigest))) &&
        (receipt.reviewAnswerDigest === undefined || isDigest(receipt.reviewAnswerDigest)) &&
        (receipt.reviewResultDigest === undefined || isDigest(receipt.reviewResultDigest)) &&
        (receipt.lifecycleDocumentDigest === undefined || isDigest(receipt.lifecycleDocumentDigest)) &&
        ((outcome.status !== "completed" && outcome.revision === undefined) || isDigest(outcome.revision)) &&
        (outcome.planId === undefined || typeof outcome.planId === "string") &&
        (outcome.recordId === undefined || typeof outcome.recordId === "string") &&
        (outcome.qaStatus === undefined || ["recorded", "already_present"].includes(outcome.qaStatus)) &&
        (!hasSnapshot ||
            (typeof outcome.snapshotId === "string" &&
                /^[a-f0-9-]{36}$/.test(outcome.snapshotId) &&
                isDigest(outcome.snapshotDigest) &&
                typeof outcome.attemptId === "string" &&
                outcome.attemptId.length > 0))
    );
}

function planResourceAddress(plans: string, address: string) {
    const segments = address.split("/");
    const resource = segments.pop();
    const name = normalizePackageName(segments.join("/"));
    if (!resource || (resource !== "plan.wld.json" && !packageResources.some((name) => name === resource)))
        throw new Error("Operation effect does not name a Plan package resource.");
    const path = join(plans, name, resource);
    const metadata = join(plans, name, "plan.wld.json");
    assertSafePath(plans, path);
    assertSafePath(plans, metadata);
    return { name, path, metadata };
}

function projectRelativeAddress(absolute: string, root: string): string | undefined {
    const paths = posix.isAbsolute(root) ? posix : win32;
    if (!paths.isAbsolute(absolute) || paths.normalize(absolute) !== absolute) return undefined;
    const address = paths.relative(root, absolute);
    if (!address || address === ".." || address.startsWith(`..${paths.sep}`) || paths.isAbsolute(address))
        return undefined;
    return address.split(paths.sep).join("/");
}

function legacyResourceAddress(owner: ProjectStoreIdentity, plans: string, absolute: string): string {
    const home = owner.personalOwner.identity;
    const paths = posix.isAbsolute(home) ? posix : win32;
    const originalPlans = paths.join(home, ".wld", "projects", owner.projectId, "plans");
    const address = projectRelativeAddress(absolute, plans) ?? projectRelativeAddress(absolute, originalPlans);
    if (!address) throw new Error("Operation effect leaves its personal Project.");
    return address;
}

function readEffectResource(path: string): string | null {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return null;
    if (!info.isFile()) throw new Error("Operation effect does not name a regular file.");
    return readFileSync(path, "utf8");
}

function assertEffectPlan(text: string | null, planId: string, name: string): void {
    const metadata: { planId: string; name: string } | null = text === null ? null : JSON.parse(text);
    if (metadata?.planId !== planId || metadata.name !== name)
        throw new Error("Operation effect belongs to a different Plan.");
}

/** Resolve retained effect evidence before admitting another package writer. Never invoke its command again. */
export function recoverOperationEffect(owner: ProjectStoreIdentity): void {
    const { home, root, internal, plans } = localPackageLayout(owner);
    assertSafePath(home, root);
    assertSafePath(root, internal);
    const path = effectPath(internal);
    assertSafePath(internal, path);
    if (!existsSync(path)) return;
    if (!lstatSync(path).isFile() || lstatSync(path).size > 16 * 1024 * 1024)
        throw new Error("Invalid operation effect size.");
    const effect: Effect = JSON.parse(readFileSync(path, "utf8"));
    if ((effect.version !== 1 && effect.version !== 2) || operationHash(effect.after) !== effect.afterHash)
        throw new Error("Operation effect evidence is corrupt.");
    if (
        effect.version === 2 &&
        (effect.projectId !== owner.projectId || effect.ownerId !== operationHash(owner.personalOwner.identity))
    )
        throw new Error("Operation effect belongs to another personal Project.");
    const candidate = effect.receipt;
    if (typeof candidate?.operationId !== "string") throw new Error("Operation effect receipt is contradictory.");
    const retained = readRegisteredOperationReceipt(
        internal,
        candidate.operationId,
        candidate.planId,
        candidate.digest,
    );
    if (!retained || candidate.planId !== retained.planId || candidate.digest !== retained.digest)
        throw new Error("Operation identity evidence is unavailable.");
    const candidateJson = `${JSON.stringify(candidate, null, 2)}\n`;
    if (
        !validReceipt(candidate, retained.operationId) ||
        !["completed", "pending"].includes(candidate.outcome.status) ||
        !isDigest(candidate.outcome.revision) ||
        Buffer.byteLength(candidateJson) > maxReceiptBytes
    )
        throw new Error("Operation effect receipt is contradictory.");
    const completed = retained.outcome.status === "completed";
    if (completed && canonicalJson(JSON.stringify(retained)) !== canonicalJson(candidateJson))
        throw new Error("Operation effect conflicts with the completed receipt.");

    assertSafePath(root, plans);
    const address = effect.version === 1 ? legacyResourceAddress(owner, plans, effect.path) : effect.path;
    const resource = planResourceAddress(plans, address);
    if (
        effect.version === 1 &&
        effect.identityPath !== undefined &&
        planResourceAddress(plans, legacyResourceAddress(owner, plans, effect.identityPath)).path !== resource.metadata
    )
        throw new Error("Operation effect metadata belongs to a different Plan location.");
    const targetPlanId = effect.targetPlanId ?? retained.planId;
    const current = readEffectResource(resource.path);
    const observed = current === null ? null : operationHash(current);
    if (observed !== effect.afterHash && (completed || observed !== effect.beforeHash))
        throw new Error("Operation effect conflicts with the owner document; recovery remains pending.");
    const writesMetadata = resource.path === resource.metadata;
    assertEffectPlan(writesMetadata ? current : readEffectResource(resource.metadata), targetPlanId, resource.name);
    if (writesMetadata) assertEffectPlan(effect.after, targetPlanId, resource.name);
    // Older effects retain the original document hash. Verify that evidence before recovering them.
    if (candidate.lifecycleDocumentDigest) verifyLegacyLifecycleDocument(internal, candidate);
    if (!completed) {
        if (observed !== effect.afterHash) writeTextAtomically(resource.path, effect.after);
        writeTextAtomically(receiptPath(internal, retained.operationId), candidateJson);
    }
    unlinkSync(path);
    syncParentDirectory(path);
}

/** A named command's final canonical commit retains its exact result before replacing the resource. */
export function commitOperationEffect(
    owner: ProjectStoreIdentity,
    path: string,
    before: string | null,
    after: string,
    revision: string,
    snapshot?: { inputId: string; digest: string; attemptId: string },
    recordId?: string,
): boolean {
    const scope = operations.getStore();
    if (!scope) return false;
    const receipt = readReceipt(scope.directory, scope.receipt.operationId);
    if (
        !receipt ||
        receipt.registrationPending ||
        receipt.digest !== scope.receipt.digest ||
        (receipt.outcome.status !== "unstarted" && !(scope.settlementRequired && receipt.outcome.status === "pending"))
    )
        throw new Error("Operation cannot commit another effect.");
    const { home, root, internal, plans } = localPackageLayout(owner);
    if (scope.directory !== internal) throw new Error("Operation scope belongs to another personal Project.");
    assertSafePath(home, root);
    assertSafePath(root, plans);
    const address = projectRelativeAddress(path, plans);
    if (!address) throw new Error("Operation effect leaves its personal Project.");
    const resource = planResourceAddress(plans, address);
    const identity: { planId: string; name: string } = JSON.parse(
        resource.metadata === resource.path ? after : readFileSync(resource.metadata, "utf8"),
    );
    if (!identity.planId || identity.name !== resource.name) throw new Error("Operation effect has no Plan identity.");
    if (scope.lifecycleCommitRequired && identity.planId !== receipt.planId)
        throw new Error("Lifecycle effect belongs to a different Plan.");
    const completed: Receipt = {
        ...receipt,
        outcome: {
            operationId: receipt.operationId,
            status: scope.settlementRequired ? "pending" : "completed",
            revision,
            ...(scope.lifecycleCommitRequired ? { planId: receipt.planId } : {}),
            ...(recordId ? { recordId } : {}),
            ...(snapshot
                ? { snapshotId: snapshot.inputId, snapshotDigest: snapshot.digest, attemptId: snapshot.attemptId }
                : {}),
        },
    };
    const effect: RelativeOperationEffect = {
        version: 2,
        projectId: owner.projectId,
        ownerId: operationHash(owner.personalOwner.identity),
        targetPlanId: identity.planId,
        receipt: completed,
        path: address,
        beforeHash: before === null ? null : operationHash(before),
        after,
        afterHash: operationHash(after),
    };
    if (new TextEncoder().encode(JSON.stringify(effect)).length > 16 * 1024 * 1024)
        throw new Error("Operation evidence exceeds its bound.");
    writeJsonAtomically(effectPath(scope.directory), effect);
    writeTextAtomically(resource.path, after);
    writeJsonAtomically(receiptPath(scope.directory, receipt.operationId), completed);
    unlinkSync(effectPath(scope.directory));
    syncParentDirectory(effectPath(scope.directory));
    return true;
}

interface OperationRegistration {
    digest: string;
    /** Historical binding written only when an approved Sequence result has been accepted. */
    sequenceApprovalPlanId?: string;
}

function operationRegistrationPath(directory: string, operationId: string): string {
    const path = join(directory, "operation-identities", `${operationId}.json`);
    assertSafePath(directory, path);
    return path;
}

function readOperationRegistration(directory: string, operationId: string): OperationRegistration {
    const registration: OperationRegistration = JSON.parse(
        readFileSync(operationRegistrationPath(directory, operationId), "utf8"),
    );
    if (
        !isDigest(registration?.digest) ||
        (registration.sequenceApprovalPlanId !== undefined &&
            (typeof registration.sequenceApprovalPlanId !== "string" ||
                normalizePlanId(registration.sequenceApprovalPlanId) !== registration.sequenceApprovalPlanId))
    )
        throw new Error("Operation registration is unavailable.");
    return registration;
}

function readRegisteredOperationReceipt(
    directory: string,
    id: string,
    planId?: string,
    digest?: string,
): Receipt | null {
    const receipt = readReceipt(directory, id);
    if (
        !receipt ||
        receipt.registrationPending ||
        (planId && receipt.planId !== planId) ||
        (digest && receipt.digest !== digest)
    )
        return null;
    const reservation = readOperationRegistration(directory, id);
    return reservation.digest === receipt.digest &&
        (reservation.sequenceApprovalPlanId === undefined || reservation.sequenceApprovalPlanId === receipt.planId)
        ? receipt
        : null;
}

export function inspectOperationReceipt(
    directory: string,
    id: string,
    planId?: string,
    digest?: string,
): OperationOutcome {
    try {
        const receipt = readRegisteredOperationReceipt(directory, id, planId, digest);
        if (receipt) {
            if (existsSync(effectPath(directory))) return { operationId: id, status: "pending" };
            return receipt.outcome;
        }
    } catch {
        // Missing and contradictory evidence are both unavailable to observers.
    }
    return { operationId: id, status: "unavailable" };
}

export async function runReceiptedOperation(
    directory: string,
    operationId: string,
    digest: string,
    planId: string,
    action: (recovering: boolean) => Promise<OperationResult>,
    settlementRequired = false,
    result?: "lifecycle-commit" | ReviewAnswerReceipt,
): Promise<OperationOutcome> {
    return await runOperation(directory, operationId, digest, planId, action, settlementRequired, result);
}

/** Authoring chooses a Plan identity only for new creation, under the owner's catalog lock. */
export async function runReceiptedPlanAuthoring(
    directory: string,
    operationId: string,
    digest: string,
    existingPlanId: string | undefined,
    action: (planId: string) => Promise<void>,
): Promise<OperationOutcome> {
    return await runOperation(directory, operationId, digest, { existingPlanId }, async (_recovering, planId) => {
        await action(planId);
        return {};
    });
}

type OperationResult = Omit<OperationOutcome, "operationId" | "status">;
interface AuthoringIdentity {
    existingPlanId?: string;
}

async function runOperation(
    directory: string,
    operationId: string,
    digest: string,
    target: string | AuthoringIdentity,
    action: (recovering: boolean, planId: string) => Promise<OperationResult>,
    settlementRequired = false,
    result?: "lifecycle-commit" | ReviewAnswerReceipt,
): Promise<OperationOutcome> {
    const authoring = typeof target !== "string";
    const planId = authoring ? target.existingPlanId : target;
    const reservation = operationRegistrationPath(directory, operationId);
    const prior = readReceipt(directory, operationId);
    if (prior && (prior.digest !== digest || (planId !== undefined && prior.planId !== planId)))
        throw new OperationRequestConflictError("Operation ID was already bound to a different request.");
    const reserved = existsSync(reservation);
    if (reserved) {
        const retained = readOperationRegistration(directory, operationId);
        if (retained.digest !== digest)
            throw new OperationRequestConflictError("Operation ID was already bound to a different request.");
        if (!prior) throw new Error("Reserved operation evidence is unavailable.");
    } else if (prior && !prior.registrationPending && (!authoring || prior.outcome.status !== "unstarted"))
        throw new Error("Operation reservation evidence is unavailable.");
    if (prior?.outcome.status === "completed") {
        if (result === "lifecycle-commit") {
            if (prior.outcome.planId !== undefined && prior.outcome.planId !== prior.planId)
                throw new Error("Lifecycle receipt belongs to a different Plan.");
            return { operationId, status: "completed", planId: prior.planId, revision: prior.outcome.revision };
        }
        return prior.outcome;
    }
    if (prior && prior.outcome.status !== "unstarted" && !settlementRequired) return prior.outcome;
    const reviewAnswerDigest =
        prior?.reviewAnswerDigest ??
        (!prior &&
            result &&
            result !== "lifecycle-commit" &&
            managedReviewAnswerDigest(result.binding, result.reference));
    const recovering = Boolean(prior && !prior.registrationPending);
    const receipt: Receipt =
        prior && !prior.registrationPending
            ? prior
            : {
                  version: 1,
                  operationId,
                  digest,
                  planId: prior?.planId ?? planId ?? randomUUID(),
                  ...(reviewAnswerDigest && { reviewAnswerDigest }),
                  ...(result &&
                      result !== "lifecycle-commit" &&
                      result.nativeSequenceHandoff && {
                          nativeSequenceSubmission: result.reference,
                      }),
                  outcome: { operationId, status: settlementRequired ? "pending" : "unstarted" },
              };
    const path = receiptPath(directory, operationId);
    // Keep proof that execution has yet to start until both records are durable.
    if (!prior)
        writeJsonAtomically(path, {
            ...receipt,
            registrationPending: true,
            outcome: { operationId, status: "unstarted" },
        } satisfies Receipt);
    if (!reserved) writeJsonAtomically(reservation, { digest });
    if (!recovering) writeJsonAtomically(path, receipt);
    const lifecycleCommitRequired = result === "lifecycle-commit";
    const observed = await operations.run(
        { directory, receipt, settlementRequired, lifecycleCommitRequired, authoring },
        () => action(recovering, receipt.planId),
    );
    const outcome = inspectOperationReceipt(directory, operationId);
    if (authoring) {
        if (outcome.status !== "completed") throw new Error("Authoring operation did not commit its Plan document.");
        return outcome;
    }
    if (
        settlementRequired &&
        outcome.status === "pending" &&
        observed.revision &&
        existsSync(operationReceiptResultPath(directory, operationId, "sequence-review-results"))
    ) {
        settleSequenceOperationResult(directory, operationId);
        return inspectOperationReceipt(directory, operationId);
    }
    if (outcome.status === "unstarted" || (settlementRequired && outcome.status === "pending")) {
        if (lifecycleCommitRequired) throw new Error("Lifecycle operation did not commit its Plan revision.");
        writeJsonAtomically(receiptPath(directory, operationId), {
            ...readReceipt(directory, operationId)!,
            outcome: {
                ...observed,
                ...outcome,
                operationId,
                status: "completed",
                revision: outcome.revision || observed.revision,
            },
        } satisfies Receipt);
    }
    return inspectOperationReceipt(directory, operationId);
}

export interface BatchOperationIntent {
    operationId: string;
    digest: string;
    planId: string;
    authoringDocumentDigest?: string;
}
export function captureBatchOperation(): BatchOperationIntent | undefined {
    const scope = operations.getStore();
    if (!scope) return undefined;
    const { operationId, digest, planId } = scope.receipt;
    const { authoringDocumentDigest } = scope;
    if (scope.authoring && !authoringDocumentDigest)
        throw new Error("Authoring operation has no staged Plan document.");
    return { operationId, digest, planId, ...(authoringDocumentDigest && { authoringDocumentDigest }) };
}
/** The authoring journal carries this receipt until its complete generation is visible. */
export function settleBatchOperation(directory: string, intent: BatchOperationIntent, revision: string): void {
    const retained = readReceipt(directory, intent.operationId);
    if (
        !retained ||
        retained.registrationPending ||
        retained.digest !== intent.digest ||
        retained.planId !== intent.planId
    )
        throw new Error("Authoring operation identity is unavailable.");
    const { authoringDocumentDigest } = intent;
    if (authoringDocumentDigest !== undefined)
        readCommittedAuthoringDocument(directory, intent.operationId, intent.planId, revision, authoringDocumentDigest);
    if (retained.outcome.status === "completed") {
        if (retained.outcome.revision !== revision || retained.authoringDocumentDigest !== authoringDocumentDigest)
            throw new Error("Authoring operation result changed.");
        return;
    }
    completeOperationReceipt(
        directory,
        authoringDocumentDigest ? { ...retained, authoringDocumentDigest } : retained,
        revision,
    );
}

function completeOperationReceipt(directory: string, receipt: Receipt, revision?: string): void {
    const { operationId, planId } = receipt;
    writeJsonAtomically(receiptPath(directory, operationId), {
        ...receipt,
        outcome: { operationId, status: "completed", revision, planId },
    } satisfies Receipt);
}

type OperationReceiptResult =
    | "child-authoring-results"
    | "plan-authoring-documents"
    | "collaboration-results"
    | "collaboration-effects"
    | "collaboration-pull-imports"
    | "collaboration-unshare-cleanups"
    | "sequence-review-results"
    | "plan-review-results"
    | "plan-lifecycle-documents";

export function operationReceiptResultPath(
    directory: string,
    operationId: string,
    kind: OperationReceiptResult,
): string {
    const path = join(directory, kind, `${operationId}.json`);
    assertSafePath(directory, path);
    return path;
}

/** Sidecar results use the checked path of the active operation. */
export function currentOperationReceiptResultPath(kind: OperationReceiptResult): string | undefined {
    const scope = operations.getStore();
    if (!scope) return undefined;
    return operationReceiptResultPath(scope.directory, scope.receipt.operationId, kind);
}

/** Stage the public projection before the owner can publish the authored package generation. */
export function retainPlanAuthoringDocument(document: ProjectPlanDocument): void {
    const scope = operations.getStore();
    if (!scope?.authoring) return;
    const { directory, receipt } = scope;
    if (document.planId !== receipt.planId) throw new Error("Authoring document belongs to another Plan.");
    const path = operationReceiptResultPath(directory, receipt.operationId, "plan-authoring-documents");
    const text = JSON.stringify(document);
    writeTextAtomically(path, text);
    scope.authoringDocumentDigest = operationHash(text);
}

/** Read only a document certified by the completed receipt for the requested generation. */
export function readPlanAuthoringDocument(
    directory: string,
    operationId: string,
    planId: string,
    revision: string,
): ProjectPlanDocument | undefined {
    const receipt = readRegisteredOperationReceipt(directory, operationId, planId);
    if (
        !receipt ||
        receipt.outcome.status !== "completed" ||
        receipt.outcome.planId !== planId ||
        receipt.outcome.revision !== revision
    )
        throw new Error("Authoring operation has no matching completed receipt.");
    const { authoringDocumentDigest } = receipt;
    if (!authoringDocumentDigest) {
        const path = operationReceiptResultPath(directory, operationId, "plan-authoring-documents");
        if (lstatSync(path, { throwIfNoEntry: false }))
            throw new Error("Committed authoring document has no receipt digest.");
        return undefined;
    }
    return readCommittedAuthoringDocument(directory, operationId, planId, revision, authoringDocumentDigest);
}

function readCommittedAuthoringDocument(
    directory: string,
    operationId: string,
    planId: string,
    revision: string,
    expectedDigest: string,
): ProjectPlanDocument {
    const path = operationReceiptResultPath(directory, operationId, "plan-authoring-documents");
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile())
        throw new Error("Committed authoring document is unavailable.");
    const text = readFileSync(path, "utf8");
    if (operationHash(text) !== expectedDigest) throw new Error("Committed authoring document evidence changed.");
    const document: ProjectPlanDocument = JSON.parse(text);
    if (document.planId !== planId || document.revision !== revision)
        throw new Error("Committed authoring document does not match its receipt.");
    return document;
}

type SavedChildPlanMetadata = Partial<PlanFrontMatter> & {
    classification: "PLANNED_CHANGE";
    status: "draft";
    parentPlan: string;
    order?: number;
    affectedPaths: string[];
};

/** The saved outcome of materializing one draft child Plan. */
export interface SavedChildFeaturePlan {
    /** Canonical nested plan name, e.g. `epic/01-child`. */
    name: string;
    /** Absolute markdown path written. */
    path: string;
    /** Human-readable child plan title. */
    title: string;
    /** Whether the derived file existed before this write. */
    action: "created" | "updated";
    /** Names of the Plans this child depends on. */
    dependencies: string[];
    /** Front matter values owned by child materialization. */
    metadata: SavedChildPlanMetadata;
}

/** Keep the authoring result beside its receipt before the batch can publish any child. */
export function retainChildAuthoringResult(children: SavedChildFeaturePlan[]): void {
    const path = currentOperationReceiptResultPath("child-authoring-results");
    if (!path) return;
    writeJsonAtomically(path, children);
}
/** Read the saved children from a completed authoring receipt for the given parent. */
export function readChildAuthoringResult(
    directory: string,
    operationId: string,
    planId: string,
): SavedChildFeaturePlan[] {
    const receipt = inspectOperationReceipt(directory, operationId, planId);
    if (receipt.status !== "completed") throw new Error("Child authoring has not committed.");
    const path = operationReceiptResultPath(directory, operationId, "child-authoring-results");
    return JSON.parse(readFileSync(path, "utf8"));
}

interface ReviewAnswerDecision extends PlanReviewDecisionInput {
    approved?: boolean;
    conversationTurn?: boolean;
}

/** Canonicalize the decision as accepted by both individual and Sequence review. */
export function planReviewAnswerDigest(decision: ReviewAnswerDecision): string {
    const conversationTurn = decision.conversationTurn === true;
    return operationDigest(
        JSON.stringify({ ...decision, approved: !conversationTurn && decision.approved === true, conversationTurn }),
    );
}

export function individualReviewDocumentRevision(
    revision: string,
    controllerRevision?: number,
    worktree?: PlanWorktreeExpectation,
): string {
    return operationDigest(JSON.stringify([revision, controllerRevision, worktree]));
}

interface SequenceReviewRevision {
    planId: string;
    revision: string;
    reviewRevision?: string;
}

export function sequenceReviewDocumentRevision(documents: readonly SequenceReviewRevision[]): string {
    return operationDigest(
        JSON.stringify(documents.map(({ planId, revision, reviewRevision }) => [planId, reviewRevision ?? revision])),
    );
}

/** Parse the stable reference used by both stored and live review answers. */
export function parseReviewAnswerReference(
    reference: ReviewAnswerReference | undefined,
): ReviewAnswerReference | undefined {
    if (!reference || typeof reference !== "object") return;
    const { planId, operationId, documentRevision, decisionDigest } = reference;
    if (
        typeof planId === "string" &&
        normalizePlanId(planId) === planId &&
        typeof operationId === "string" &&
        /^[a-f0-9-]{36}$/.test(operationId) &&
        isDigest(documentRevision) &&
        isDigest(decisionDigest)
    )
        return { planId, operationId, documentRevision, decisionDigest };
}

function managedReviewAnswerDigest(binding: ProjectStoreBinding, reference: ReviewAnswerReference): string {
    return operationDigest(JSON.stringify({ binding, reference }));
}

/** Owner-side proof derived from the authenticated mutation before writing its receipt. */
export interface ReviewAnswerReceipt {
    binding: ProjectStoreBinding;
    reference: ReviewAnswerReference;
    nativeSequenceHandoff?: true;
}

/** Resolve an interrupted operation only when its registration belongs to this displayed answer. */
export function pendingReviewAnswerIntent(
    directory: string,
    binding: ProjectStoreBinding,
    reference: ReviewAnswerReference,
): BatchOperationIntent | undefined {
    const { planId, operationId, documentRevision, decisionDigest } = reference;
    const receipt = readRegisteredOperationReceipt(directory, operationId, planId);
    if (
        !receipt ||
        receipt.reviewAnswerDigest !==
            managedReviewAnswerDigest(binding, {
                planId,
                operationId,
                documentRevision,
                decisionDigest,
            })
    )
        return undefined;
    if (receipt.outcome.status === "completed" && !existsSync(effectPath(directory))) return undefined;
    return { planId, operationId, digest: receipt.digest };
}

/** Find the registered native Run intent named by an accepted owner journal. */
export function pendingNativeSequenceApprovalIntent(
    directory: string,
    planId: string,
    operationId: string,
): BatchOperationIntent | undefined {
    const receipt = readRegisteredOperationReceipt(directory, operationId, planId);
    if (
        receipt?.outcome.status === "pending" &&
        receipt.nativeSequenceSubmission?.planId === planId &&
        receipt.nativeSequenceSubmission.operationId === operationId
    )
        return { planId, operationId, digest: receipt.digest };
}

/** The original workflow handoff verified against its owner's completed review receipt. */
export type AcceptedReviewAnswer =
    | { kind: "individual"; result: SharedPlanReviewActionResult }
    | { kind: "sequence"; result: SequenceReviewResult; nativeSequenceSubmission?: ReviewAnswerReference };

/** Observe a completed answer without admitting a new write or recovering an interrupted one. */
export function readCommittedReviewAnswer(
    directory: string,
    binding: ProjectStoreBinding,
    { planId, operationId, documentRevision, decisionDigest }: ReviewAnswerReference,
): AcceptedReviewAnswer | undefined {
    const reference = { planId, operationId, documentRevision, decisionDigest };
    try {
        const receipt = readRegisteredOperationReceipt(directory, operationId, planId);
        if (
            receipt?.outcome.status !== "completed" ||
            (receipt.outcome.planId !== undefined && receipt.outcome.planId !== planId) ||
            receipt.reviewAnswerDigest !== managedReviewAnswerDigest(binding, reference) ||
            !receipt.reviewResultDigest
        )
            return undefined;
        const effect = effectPath(directory);
        assertSafePath(directory, effect);
        if (existsSync(effect)) {
            const stat = lstatSync(effect);
            if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return undefined;
            const pending: Effect = JSON.parse(readFileSync(effect, "utf8"));
            if (
                pending.version !== 1 ||
                !/^[a-f0-9-]{36}$/.test(pending.receipt.operationId) ||
                pending.receipt.operationId === operationId
            )
                return undefined;
        }
        const answer = readVerifiedReviewResult(directory, receipt);
        if (answer?.kind !== "sequence") return answer;
        const native = parseBoundSequenceSubmission(receipt.nativeSequenceSubmission, planId, operationId);
        if (native && !sameReviewAnswer(native, reference)) return undefined;
        return native ? { ...answer, nativeSequenceSubmission: native } : answer;
    } catch {
        return undefined;
    }
}

type ReviewOperationIdentity = Pick<ReviewAnswerReference, "operationId" | "planId">;

/** Bind the admitted review input to the same Plan and operation across retries. */
export function reviewDecisionDigest(
    { operationId, planId }: ReviewOperationIdentity,
    decision: ReviewDecision,
    disposition?: "prepare_execution",
): string {
    const conversationTurn = decision.conversationTurn === true;
    return operationDigest(
        JSON.stringify({
            operationId,
            planId,
            disposition,
            decision: { ...decision, approved: !conversationTurn && decision.approved === true, conversationTurn },
        }),
    );
}

/** Workflow replay also needs proof of the retained dispatch fields. */
export type ReviewReplayPurpose = "decision" | "workflow";

/** Replay only an exact committed operation whose saved decision can still be verified. */
export function readCommittedReviewOperation(
    directory: string,
    reference: ReviewOperationIdentity,
    decision: ReviewDecision,
    purpose: ReviewReplayPurpose,
): AcceptedReviewAnswer | undefined {
    const { operationId, planId } = reference;
    const receipt = completedReviewReceipt(directory, operationId, planId, reviewDecisionDigest(reference, decision));
    if (!receipt) return;
    try {
        const answer = receipt.reviewResultDigest
            ? readVerifiedReviewResult(directory, receipt)
            : readLegacyReviewResult(directory, receipt, decision, purpose);
        if (answer) return answer;
    } catch (cause) {
        throw new Error("The saved Plan review result is temporarily unavailable.", { cause });
    }
    throw new Error("The saved Plan review result is temporarily unavailable.");
}

function completedReviewReceipt(
    directory: string,
    operationId: string,
    planId: string,
    digest?: string,
): Receipt | undefined {
    try {
        const receipt = readRegisteredOperationReceipt(directory, operationId, planId, digest);
        if (
            receipt?.outcome.status === "completed" &&
            (receipt.outcome.planId === undefined || receipt.outcome.planId === planId) &&
            !existsSync(effectPath(directory))
        )
            return receipt;
    } catch {
        return undefined;
    }
}

function readVerifiedReviewResult(directory: string, receipt: Receipt): AcceptedReviewAnswer | undefined {
    const path = operationReceiptResultPath(directory, receipt.operationId, "sequence-review-results");
    if (existsSync(path)) {
        const result = verifyCompletedSequenceApproval(receipt, readSequenceResultEvidence(path));
        return result && { kind: "sequence", result: projectSequenceOperationResult(result) };
    }
    const result = readVerifiedIndividualReviewResult(directory, receipt);
    return result && { kind: "individual", result };
}

/** Recover only the fields proven by the original input and the legacy committed checkpoint. */
function readLegacyReviewResult(
    directory: string,
    receipt: Receipt,
    decision: ReviewDecision,
    purpose: ReviewReplayPurpose,
): AcceptedReviewAnswer | undefined {
    const conversationTurn = decision.conversationTurn === true;
    const approved = !conversationTurn && decision.approved === true;
    const { approvalAction, documents } = decision;
    const revision = receipt.outcome.revision;
    if (!revision) return;
    const outcome = {
        approved,
        ...(conversationTurn && { conversationTurn: true }),
        ...(approvalAction !== undefined && { approvalAction }),
        revision,
    };
    // Without an immutable result or display, per-tab feedback cannot prove the rendered Plan names.
    if (documents?.some(({ feedback }) => feedback)) return;
    const feedback = documents ? decision.feedback || "" : decision.feedback;
    const expected = { ...outcome, ...(feedback !== undefined && { feedback }) };
    const matchesDecision = (result: SharedPlanReviewActionResult | SequenceReviewResult) =>
        result.approved === approved &&
        result.conversationTurn === outcome.conversationTurn &&
        result.approvalAction === approvalAction &&
        result.feedback === feedback;

    if (documents) {
        const path = operationReceiptResultPath(directory, receipt.operationId, "sequence-review-results");
        const saved = verifyCompletedSequenceApproval(receipt, readSequenceResultEvidence(path));
        if (!saved || !matchesDecision(saved)) return;
        // Only Approve for Later can continue a workflow without the original handoff fields.
        if (purpose === "workflow" && (!approved || approvalAction !== "later")) return;
        return { kind: "sequence", result: expected };
    }

    const evidence = readVerifiedIndividualReviewEvidence(directory, receipt);
    if (!evidence || !matchesDecision(evidence.result)) return;
    const result = { ...expected, planId: normalizePlanId(receipt.planId) };
    if (!approved) return { kind: "individual", result };

    const proof = evidence.retained;
    if (
        !proof ||
        proof.controllerState?.retainedReviewApprovalId !== receipt.operationId ||
        typeof proof.markdown !== "string" ||
        operationHash(proof.markdown) !== revision
    )
        return;
    const { attrs } = parsePlanFrontMatter(proof.markdown);
    if (attrs.planId !== receipt.planId) return;
    const planAttrs = projectPlanReviewApproval({ ...attrs, status: "approved" });
    if (!planAttrs) return;
    return { kind: "individual", result: { ...result, planAttrs } };
}

/** Confirm delivery for older clients that only need a yes or no. */
export function hasCommittedManagedReviewAnswer(
    directory: string,
    binding: ProjectStoreBinding,
    reference: ReviewAnswerReference,
) {
    return readCommittedReviewAnswer(directory, binding, reference) !== undefined;
}

function isAcceptedReviewResult(result: SharedPlanReviewActionResult | SequenceReviewResult): boolean {
    return typeof result.approved === "boolean" && !result.cancellationReason && !result.recoveryRequired;
}

/** The owner result for an individual review, including details needed for local recovery. */
export interface SharedPlanReviewActionResult {
    approved: boolean;
    conversationTurn?: boolean;
    feedback?: string;
    approvalAction?: PlanApprovalAction;
    planId?: PlanId;
    planAttrs?: PlanReviewApproval;
    revision?: string;
    recoveryRequired?: { message: string; entryIds: string[] };
    cancellationReason?: "stale_plan_review";
}

/** Proof of the document and controller generations a retained checkout review may finish writing. */
export interface RetainedReviewCommit {
    path: string;
    planId: string;
    planName: string;
    beforeRevision: string;
    afterRevision: string;
    markdown: string;
    controllerRevision: number;
    beforeController?: {
        state: WorkflowControllerState;
        recovery?: WorkflowWorktreeContext;
    };
    controllerState: WorkflowControllerState;
    controllerRecovery?: WorkflowWorktreeContext;
    worktreeId?: string;
    reviewEvidence?: SharedPlanReviewEvidence;
}

/** Keep the saved approval fields needed to choose the next workflow action. */
export function projectPlanReviewApproval(
    attrs: Pick<PlanFrontMatter, keyof PlanReviewApproval>,
): PlanReviewApproval | undefined {
    const { status, classification, type, workKind, executionAgent, collaborationRecommendation, frontend } = attrs;
    if (status !== "approved" || (classification !== "PROJECT" && classification !== "PLANNED_CHANGE"))
        return undefined;
    const normalizedWorkKind =
        typeof workKind === "string" && toolRegistry.get("triage_report").normalizeWorkKind(workKind);
    return {
        status,
        classification,
        ...((type === "epic" || type === "sequence") && { type }),
        ...(normalizedWorkKind && { workKind: normalizedWorkKind }),
        ...((executionAgent === "engineer" || executionAgent === "frontend-engineer") && { executionAgent }),
        ...((collaborationRecommendation === "autonomous" || collaborationRecommendation === "pair") && {
            collaborationRecommendation,
        }),
        ...(typeof frontend === "boolean" && { frontend }),
    };
}

interface PlanReviewOperationResult {
    result: SharedPlanReviewActionResult;
    retained?: RetainedReviewCommit;
}

/** Bind the owner-written result bytes to the same receipt before its completion. */
function retainReviewResult<Result>(path: string, result: Result): void {
    const scope = operations.getStore();
    if (!scope) return;
    const { directory, receipt: intended } = scope;
    const receipt = readRegisteredOperationReceipt(directory, intended.operationId, intended.planId, intended.digest);
    if (!receipt || receipt.reviewAnswerDigest !== intended.reviewAnswerDigest)
        throw new Error("Review result belongs to a different operation.");
    const text = JSON.stringify(result, null, 2) + "\n";
    const reviewResultDigest = operationHash(text);
    if (receipt.outcome.status === "completed") {
        if (receipt.reviewResultDigest !== reviewResultDigest) throw new Error("Committed review result changed.");
        return;
    }
    writeTextAtomically(path, text);
    writeJsonAtomically(receiptPath(directory, intended.operationId), { ...receipt, reviewResultDigest });
}

/** Stage the compact result and any checkout proof beside the active operation receipt. */
export function retainPlanReviewOperationResult(
    result: SharedPlanReviewActionResult,
    retained?: RetainedReviewCommit,
): void {
    const path = currentOperationReceiptResultPath("plan-review-results");
    if (path)
        retainReviewResult(path, {
            result: projectStoredPlanReviewResult(result),
            ...(retained && { retained }),
        } satisfies PlanReviewOperationResult);
}

/** Read checkout proof for the active operation so a retry can finish the same write. */
export function readPendingRetainedReview(): PlanReviewOperationResult | undefined {
    const scope = operations.getStore();
    const path = currentOperationReceiptResultPath("plan-review-results");
    if (!scope || !path || !existsSync(path)) return;
    const { operationId, planId, digest } = scope.receipt;
    const receipt = readRegisteredOperationReceipt(scope.directory, operationId, planId, digest);
    const evidence = receipt && readVerifiedIndividualReviewEvidence(scope.directory, receipt);
    if (!evidence) throw new Error("The staged Plan review result is temporarily unavailable.");
    if (evidence.retained) return { ...evidence, result: projectStoredPlanReviewResult(evidence.result) };
}

/** Check whether an operation staged proof of a retained checkout write. */
export function hasRetainedReviewCommit(directory: string, operationId: string): boolean {
    const path = operationReceiptResultPath(directory, operationId, "plan-review-results");
    if (!existsSync(path)) return false;
    const operation: PlanReviewOperationResult = JSON.parse(readFileSync(path, "utf8"));
    return Boolean(operation.retained);
}

/** Read the exact controller proof retained by a completed checkout operation. */
export function readCommittedRetainedReviewProof(directory: string, operationId: string, planId: string) {
    const receipt = completedReviewReceipt(directory, operationId, planId);
    return receipt && readVerifiedIndividualReviewEvidence(directory, receipt)?.retained;
}

/** Replay a completed decision using the revision from its original receipt. */
export function readPlanReviewOperationResult(
    directory: string,
    operationId: string,
    planId: string,
): SharedPlanReviewActionResult | undefined {
    const receipt = completedReviewReceipt(directory, operationId, planId);
    return receipt && readVerifiedIndividualReviewResult(directory, receipt);
}

function readVerifiedIndividualReviewEvidence(
    directory: string,
    receipt: Receipt,
): PlanReviewOperationResult | undefined {
    const path = operationReceiptResultPath(directory, receipt.operationId, "plan-review-results");
    if (!existsSync(path)) return;
    const serialized = readFileSync(path, "utf8");
    if (receipt.reviewResultDigest && operationHash(serialized) !== receipt.reviewResultDigest) return;
    const { result, retained }: PlanReviewOperationResult = JSON.parse(serialized);
    const revision = receipt.outcome.revision ?? retained?.afterRevision;
    if (
        !result ||
        !isAcceptedReviewResult(result) ||
        (result.planId !== undefined && result.planId !== receipt.planId) ||
        (revision !== undefined && result.revision !== undefined && result.revision !== revision) ||
        (retained && (retained.planId !== receipt.planId || retained.afterRevision !== revision))
    )
        return;
    return { result, retained };
}

function readVerifiedIndividualReviewResult(
    directory: string,
    receipt: Receipt,
): SharedPlanReviewActionResult | undefined {
    const evidence = readVerifiedIndividualReviewEvidence(directory, receipt);
    if (!evidence) return;
    if (!receipt.reviewResultDigest) return;
    return {
        ...projectStoredPlanReviewResult(evidence.result),
        planId: normalizePlanId(receipt.planId),
        revision: receipt.outcome.revision,
    };
}

function projectStoredPlanReviewResult(result: SharedPlanReviewActionResult): SharedPlanReviewActionResult {
    const { approved, conversationTurn, feedback, approvalAction, planAttrs, revision } = result;
    const approval = approved && planAttrs && projectPlanReviewApproval(planAttrs);
    return {
        approved,
        ...(conversationTurn !== undefined && { conversationTurn }),
        ...(feedback !== undefined && { feedback }),
        ...(approvalAction !== undefined && { approvalAction }),
        ...(revision !== undefined && { revision }),
        ...(approval && { planAttrs: approval }),
    };
}

function verifyLegacyLifecycleDocument(directory: string, receipt: Receipt): void {
    const path = operationReceiptResultPath(directory, receipt.operationId, "plan-lifecycle-documents");
    const serialized = readFileSync(path, "utf8");
    if (operationHash(serialized) !== receipt.lifecycleDocumentDigest)
        throw new Error("Committed lifecycle document evidence changed.");
    const document: Pick<ProjectPlanDocument, "planId" | "revision"> = JSON.parse(serialized);
    if (document.planId !== receipt.planId || document.revision !== receipt.outcome.revision)
        throw new Error("Committed lifecycle document does not match its receipt.");
}

/** The handoff recorded by a Sequence decision, including the fields retained by earlier writers. */
interface SequenceWorkflowOutcome {
    outcome: "approved_execute" | "saved" | "conversation" | "feedback";
    planName?: string;
    approval?: ProjectPlanLifecycleResult;
    triageMeta?: Partial<PlanFrontMatter>;
    feedback?: string;
    images?: { base64: string; mimeType: string }[];
}

/** An exact saved member generation captured by Sequence approval. */
export interface SequenceApprovalMember extends ProjectPlanLifecycleResult {
    planName: string;
    meaning?: string;
    meaningVersion?: "reviewed-markdown";
}

export interface SequenceReviewResult {
    approvalMembers?: SequenceApprovalMember[];
    approvalOperationId?: string;
    conversationTurn?: boolean;
    approved: boolean;
    feedback?: string;
    revision?: string;
    approvalAction?: PlanApprovalAction;
    cancellationReason?: "stale_plan_review" | "sequence_handoff_failed";
    recoveryRequired?: { message: string; entryIds: string[] };
    workflowOutcome?: SequenceWorkflowOutcome;
}

interface SequenceOperationResult extends BatchOperationIntent {
    result: SequenceReviewResult & { planAttrs?: PlanFrontMatter };
}

export function retainSequenceOperationResult(result: SequenceReviewResult): void {
    const operation = captureBatchOperation();
    const path = currentOperationReceiptResultPath("sequence-review-results");
    if (!operation || !path) return;
    retainReviewResult(path, { ...operation, result } satisfies SequenceOperationResult);
}

function retainedSequenceOperationResult(directory: string, operationId: string): SequenceOperationResult {
    const path = operationReceiptResultPath(directory, operationId, "sequence-review-results");
    return JSON.parse(readFileSync(path, "utf8"));
}

function legacySequenceOutcome(retained: SequenceOperationResult, proof: LegacySequenceApprovalProof | undefined) {
    const outcome = retained.result.workflowOutcome;
    if (
        proof &&
        retained.planId === proof.parentPlanId &&
        retained.result.revision === proof.parentRevision &&
        retained.result.approvalAction === "run" &&
        outcome?.outcome === "approved_execute" &&
        outcome.planName === proof.childPlanName &&
        outcome.triageMeta?.planId === proof.child.planId
    )
        return outcome;
}

/** Verify the staged checkout result against the operation and exact journaled revision. */
export function verifyRetainedSequenceOperationResult(
    directory: string,
    intent: BatchOperationIntent,
    revision: string,
    apply: boolean,
    expectedResultDigest?: string,
    legacy?: LegacySequenceApprovalProof,
): SequenceReviewResult {
    const { operationId, planId, digest } = intent;
    const receipt = readRegisteredOperationReceipt(directory, operationId, planId, digest);
    if (!receipt || (receipt.outcome.status !== "pending" && receipt.outcome.status !== "completed"))
        throw new Error("Retained Sequence operation identity is unavailable.");
    if (
        receipt.outcome.status === "completed" &&
        (receipt.outcome.revision !== revision || (receipt.outcome.planId && receipt.outcome.planId !== planId))
    )
        throw new Error("Completed Sequence operation result changed.");

    const path = operationReceiptResultPath(directory, operationId, "sequence-review-results");
    const text = readFileSync(path, "utf8");
    const retained: SequenceOperationResult = JSON.parse(text);
    const storedDigest = operationHash(text);
    if (
        retained.operationId !== operationId ||
        retained.planId !== planId ||
        retained.digest !== digest ||
        retained.result.revision !== revision ||
        (expectedResultDigest !== undefined && storedDigest !== expectedResultDigest)
    )
        throw new Error("Retained Sequence operation result changed.");

    const legacyOutcome = legacySequenceOutcome(retained, legacy);
    const rewroteLegacyResult =
        legacy &&
        legacyOutcome?.approval?.planId === legacy.child.planId &&
        legacyOutcome.approval.revision === legacy.child.revision &&
        operationHash(
            `${JSON.stringify(
                {
                    ...retained,
                    result: { ...retained.result, workflowOutcome: { ...legacyOutcome, approval: undefined } },
                },
                null,
                2,
            )}\n`,
        ) === receipt.reviewResultDigest;
    if (receipt.reviewResultDigest && receipt.reviewResultDigest !== storedDigest && !rewroteLegacyResult)
        throw new Error("Retained Sequence operation result changed.");

    const verifiedResult = Boolean(expectedResultDigest || receipt.reviewResultDigest);
    if (
        retained.result.approvalOperationId !== undefined &&
        (!verifiedResult || retained.result.approvalOperationId !== operationId)
    )
        throw new Error("Retained Sequence approval evidence is unavailable.");

    if (apply) {
        let resultDigest = storedDigest;
        if (legacy && legacyOutcome && !legacyOutcome.approval) {
            legacyOutcome.approval = legacy.child;
            const enriched = `${JSON.stringify(retained, null, 2)}\n`;
            writeTextAtomically(path, enriched);
            resultDigest = operationHash(enriched);
        }
        const digestChanged = verifiedResult && resultDigest !== receipt.reviewResultDigest;
        if (
            receipt.outcome.status === "pending" &&
            retained.result.approved &&
            retained.result.approvalOperationId === operationId
        ) {
            verifiedSequenceRunApproval(planId, revision, retained.result);
            const submission = parseBoundSequenceSubmission(receipt.nativeSequenceSubmission, planId, operationId);
            const registration = readOperationRegistration(directory, operationId);
            if (!registration.sequenceApprovalPlanId)
                writeJsonAtomically(operationRegistrationPath(directory, operationId), {
                    ...registration,
                    sequenceApprovalPlanId: planId,
                } satisfies OperationRegistration);
            writeSequenceApprovalAuthority(directory, planId, {
                operationId,
                ...(submission && retained.result.approvalAction === "run" && { pendingSubmission: submission }),
            });
        }
        if (
            verifiedResult &&
            receipt.outcome.status === "pending" &&
            !retained.result.approved &&
            !retained.result.conversationTurn
        ) {
            const previous = observeSequenceApprovalAuthority(directory, planId);
            if (previous) settleNativeSequenceHandoff(directory, planId, previous.operationId, "superseded");
        }
        if (receipt.outcome.status === "pending" || digestChanged)
            completeOperationReceipt(
                directory,
                digestChanged ? { ...receipt, reviewResultDigest: resultDigest } : receipt,
                revision,
            );
    }
    const { planAttrs: _legacyAttrs, ...result } = retained.result;
    return result;
}

export function readSequenceOperationResult(
    directory: string,
    operationId: string,
    planId: string,
): SequenceReviewResult {
    const receipt = completedReviewReceipt(directory, operationId, planId);
    if (!receipt) throw new Error("Sequence review has not committed.");
    const path = operationReceiptResultPath(directory, operationId, "sequence-review-results");
    const result = verifyCompletedSequenceApproval(receipt, readSequenceResultEvidence(path));
    if (!result) throw new Error("The saved Sequence review result is temporarily unavailable.");
    return projectSequenceOperationResult(result);
}

function projectSequenceOperationResult(result: SequenceOperationResult["result"]): SequenceReviewResult {
    const { planAttrs: _legacyAttrs, ...publicResult } = result;
    return publicResult;
}

/** Return the committed reviewer decision without dispatch metadata or image bytes. */
export function readSequenceReviewOperationResult(
    directory: string,
    operationId: string,
    planId: PlanId,
): ProjectPlanReviewEventResult {
    const { approved, conversationTurn, feedback, approvalAction, cancellationReason, recoveryRequired, revision } =
        readSequenceOperationResult(directory, operationId, planId);
    return {
        approved,
        ...(!cancellationReason && !recoveryRequired && { planId, revision }),
        ...(conversationTurn && { conversationTurn }),
        ...(feedback !== undefined && { feedback }),
        ...(approvalAction && { approvalAction }),
        ...(cancellationReason && { cancellationReason }),
        ...(recoveryRequired && { recoveryRequired: { message: recoveryRequired.message } }),
    };
}

interface LegacySequenceApprovalProof {
    parentPlanId: string;
    parentRevision: string;
    childPlanName: string;
    child: ProjectPlanLifecycleResult;
}

/** Settle after the native Sequence transition confirms the complete decision. */
export function settleSequenceOperationResult(
    directory: string,
    operationId: string,
    legacy?: LegacySequenceApprovalProof,
): void {
    if (!hasSequenceOperationReceipt(directory, operationId)) return;
    const retained = retainedSequenceOperationResult(directory, operationId);
    if (retained.operationId !== operationId) throw new Error("Sequence operation result changed ownership.");
    const revision = retained.result.revision;
    if (!revision) throw new Error("Sequence operation result has no revision.");
    verifyRetainedSequenceOperationResult(directory, retained, revision, true, undefined, legacy);
}

/** A missing or invalid operation has no Sequence result to recover. */
function hasSequenceOperationReceipt(directory: string, operationId: string): boolean {
    if (!/^[a-f0-9-]{36}$/.test(operationId)) return false;
    const receipt = readReceipt(directory, operationId);
    return Boolean(receipt && !receipt.registrationPending);
}

interface SequenceApprovalAuthority {
    operationId: string;
    pendingSubmission?: ReviewAnswerReference;
    nativeHandoff?: "started" | "superseded";
}

function sequenceApprovalAuthorityPath(directory: string, planId: string): string {
    const path = join(directory, "sequence-approvals", `${operationHash(planId)}.json`);
    assertSafePath(directory, path);
    return path;
}

const SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE = "The saved Sequence approval authority is temporarily unavailable.";

interface VerifiedSequenceApprovalAuthority extends SequenceApprovalAuthority {
    run?: VerifiedSequenceRunApproval;
}

interface VerifiedSequenceRunApproval {
    approval: ProjectPlanLifecycleResult;
    childName: string;
    members: [SequenceApprovalMember, SequenceApprovalMember, ...SequenceApprovalMember[]];
}

function verifiedSequenceRunApproval(
    planId: string,
    revision: string | undefined,
    result: SequenceReviewResult,
): VerifiedSequenceRunApproval | undefined {
    if (result.approvalAction !== "run") return;
    const { approvalMembers, workflowOutcome } = result;
    const [parent, child, ...siblings] = Array.isArray(approvalMembers) ? approvalMembers : [];
    const approval = workflowOutcome?.approval;
    if (
        !result.approved ||
        result.conversationTurn ||
        !parent ||
        !child ||
        parent.planId !== planId ||
        parent.revision !== revision ||
        workflowOutcome?.outcome !== "approved_execute" ||
        workflowOutcome.planName !== child.planName ||
        (workflowOutcome.triageMeta && workflowOutcome.triageMeta.planId !== child.planId) ||
        !approval ||
        approval.planId !== child.planId ||
        approval.revision !== child.revision
    )
        throw new Error(SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE);

    const members: VerifiedSequenceRunApproval["members"] = [parent, child, ...siblings];
    const ids = new Set<string>();
    const names = new Set<string>();
    for (const member of members) {
        if (
            !member ||
            typeof member.planId !== "string" ||
            normalizePlanId(member.planId) !== member.planId ||
            typeof member.planName !== "string" ||
            normalizePackageName(member.planName) !== member.planName ||
            !isDigest(member.revision) ||
            ids.has(member.planId) ||
            names.has(member.planName)
        )
            throw new Error(SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE);
        ids.add(member.planId);
        names.add(member.planName);
    }

    // Receipts predating an explicit current-approval pointer prove only the saved member revisions.
    if (!result.approvalOperationId) {
        const exactMember = ({ planId, planName, revision }: SequenceApprovalMember) => ({
            planId,
            planName,
            revision,
        });
        return {
            approval,
            childName: child.planName,
            members: [exactMember(parent), exactMember(child), ...siblings.map(exactMember)],
        };
    }
    return { approval, childName: child.planName, members };
}

function sameReviewAnswer(left: ReviewAnswerReference, right: ReviewAnswerReference): boolean {
    return (
        left.planId === right.planId &&
        left.operationId === right.operationId &&
        left.documentRevision === right.documentRevision &&
        left.decisionDigest === right.decisionDigest
    );
}

/** The current owner pointer is usable only with its own verified approval and pending answer. */
export function readSequenceApprovalAuthority(
    directory: string,
    planId: string,
    binding: ProjectStoreBinding,
): VerifiedSequenceApprovalAuthority | undefined {
    return observeSequenceApprovalAuthority(directory, planId, binding);
}

function observeSequenceApprovalAuthority(
    directory: string,
    planId: string,
    binding?: ProjectStoreBinding,
): VerifiedSequenceApprovalAuthority | undefined {
    const path = sequenceApprovalAuthorityPath(directory, planId);
    let contents: string;
    try {
        contents = readFileSync(path, "utf8");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
        throw error;
    }
    const authority: SequenceApprovalAuthority = JSON.parse(contents);
    if (
        typeof authority?.operationId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(authority.operationId) ||
        (authority.nativeHandoff !== undefined &&
            authority.nativeHandoff !== "started" &&
            authority.nativeHandoff !== "superseded") ||
        (authority.nativeHandoff !== undefined && authority.pendingSubmission !== undefined)
    )
        throw new Error(SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE);
    const { operationId } = authority;
    const { receipt, result } = requireVerifiedSequenceApproval(directory, planId, operationId);
    if (!result.approved || result.approvalOperationId !== operationId)
        throw new Error(SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE);

    const stored = parseBoundSequenceSubmission(receipt.nativeSequenceSubmission, planId, operationId);
    const pending = parseBoundSequenceSubmission(authority.pendingSubmission, planId, operationId);
    const submission = pending ?? stored;
    if (
        (pending && stored && !sameReviewAnswer(pending, stored)) ||
        (submission && result.approvalAction !== "run") ||
        (submission && binding && receipt.reviewAnswerDigest !== managedReviewAnswerDigest(binding, submission)) ||
        (authority.nativeHandoff && result.approvalAction !== "run")
    )
        throw new Error(SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE);
    const run = verifiedSequenceRunApproval(planId, receipt.outcome.revision, result);
    return {
        operationId,
        ...(run && { run }),
        ...(authority.nativeHandoff
            ? { nativeHandoff: authority.nativeHandoff }
            : submission && { pendingSubmission: submission }),
    };
}

function parseBoundSequenceSubmission(
    submission: ReviewAnswerReference | undefined,
    planId: string,
    operationId: string,
): ReviewAnswerReference | undefined {
    if (submission === undefined) return;
    const parsed = parseReviewAnswerReference(submission);
    if (parsed?.planId !== planId || parsed.operationId !== operationId)
        throw new Error(SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE);
    return parsed;
}

function writeSequenceApprovalAuthority(directory: string, planId: string, authority: SequenceApprovalAuthority): void {
    writeJsonAtomically(sequenceApprovalAuthorityPath(directory, planId), authority);
}

/** History can establish that authority is required, without selecting a current operation. */
function hasAuthorityBoundSequenceApproval(directory: string, planId: string, legacyOperationId?: string): boolean {
    // A legacy receipt can prove its own result but cannot establish precedence over another saved review.
    const includeLegacy = legacyOperationId !== undefined;
    return (
        operationRecordIds(directory, "operation-identities").some(
            (operationId) =>
                operationId !== legacyOperationId &&
                registeredSequenceApprovalForPlan(directory, planId, operationId, includeLegacy),
        ) ||
        operationRecordIds(directory, "sequence-review-results").some(
            (operationId) =>
                operationId !== legacyOperationId &&
                isAuthorityBoundSequenceApproval(directory, planId, operationId, includeLegacy),
        )
    );
}

function operationRecordIds(directory: string, kind: "sequence-review-results" | "operation-identities"): string[] {
    const path = join(directory, kind);
    assertSafePath(directory, path);
    try {
        return readdirSync(path).flatMap((entry) => {
            const operationId = /^([a-f0-9-]{36})\.json$/.exec(entry)?.[1];
            return operationId ? [operationId] : [];
        });
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    }
}

function registeredSequenceApprovalForPlan(
    directory: string,
    planId: string,
    operationId: string,
    includeLegacy = false,
): boolean {
    let registration: OperationRegistration;
    let receipt: Receipt | null;
    try {
        registration = readOperationRegistration(directory, operationId);
        if (registration.sequenceApprovalPlanId !== undefined) return registration.sequenceApprovalPlanId === planId;
        // Older registrations have only a digest. A completed native receipt still identifies its Sequence.
        receipt = readReceipt(directory, operationId);
    } catch {
        // Without a result or a readable registration or receipt there is no Plan binding to use.
        return false;
    }
    if (receipt?.planId !== planId || receipt.outcome.status !== "completed" || receipt.digest !== registration.digest)
        return false;
    return Boolean(
        (includeLegacy && receipt.reviewResultDigest) ||
        parseBoundSequenceSubmission(receipt.nativeSequenceSubmission, planId, operationId),
    );
}

function readSequenceApprovalPlanHint(directory: string, operationId: string): string | undefined {
    try {
        return readOperationRegistration(directory, operationId).sequenceApprovalPlanId;
    } catch {
        return undefined;
    }
}

function isAuthorityBoundSequenceApproval(
    directory: string,
    planId: string,
    operationId: string,
    includeLegacy = false,
): boolean {
    const hintedPlan = readSequenceApprovalPlanHint(directory, operationId);
    if (hintedPlan !== undefined) return hintedPlan === planId;
    let evidence: SequenceResultEvidence;
    try {
        evidence = readSequenceResultEvidence(
            operationReceiptResultPath(directory, operationId, "sequence-review-results"),
        );
        if (
            evidence.stored?.operationId !== operationId ||
            typeof evidence.stored.planId !== "string" ||
            normalizePlanId(evidence.stored.planId) !== evidence.stored.planId ||
            !isDigest(evidence.stored.digest) ||
            typeof evidence.stored.result?.approved !== "boolean"
        )
            throw new Error("Sequence review result is unavailable.");
    } catch (error) {
        const receipt = readReceipt(directory, operationId);
        if (receipt && (receipt.planId !== planId || receipt.outcome.status !== "completed")) return false;
        throw error;
    }
    // The sidecar identifies the Plan before receipt access. A receipt identifies the Plan if its sidecar fails.
    if (evidence.stored.planId !== planId) return false;
    const receipt = readRegisteredOperationReceipt(directory, operationId);
    if (!receipt) throw new Error("Sequence review receipt is unavailable.");
    if (receipt.planId !== planId || receipt.outcome.status !== "completed") return false;
    const completed = verifyCompletedSequenceApproval(receipt, evidence);
    if (!completed) throw new Error("Sequence review result is unavailable.");
    return includeLegacy || (completed.approved && completed.approvalOperationId === operationId);
}

/** A known accepted Sequence answer stays pending while its exact receipt or result cannot be read. */
export function requireSequenceAnswerEvidence(
    directory: string,
    { planId, operationId }: ReviewAnswerReference,
    binding: ProjectStoreBinding,
): void {
    const authority = readSequenceApprovalAuthority(directory, planId, binding);
    if (
        authority?.operationId === operationId ||
        registeredSequenceApprovalForPlan(directory, planId, operationId) ||
        (existsSync(operationReceiptResultPath(directory, operationId, "sequence-review-results")) &&
            isAuthorityBoundSequenceApproval(directory, planId, operationId))
    )
        throw new Error(SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE);
}

/** Read the unconsumed submission, including receipts created before native handoffs had a settlement state. */
export function readPendingSequenceSubmission(
    directory: string,
    planId: string,
    binding: ProjectStoreBinding,
): ReviewAnswerReference | undefined {
    const authority = readSequenceApprovalAuthority(directory, planId, binding);
    if (!authority && hasAuthorityBoundSequenceApproval(directory, planId))
        throw new Error(SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE);
    return authority?.pendingSubmission;
}

/** Arm an accepted Workspace or native answer for the same local dispatch path. */
export function retainNativeSequenceHandoff(
    directory: string,
    submission: ReviewAnswerReference,
    binding: ProjectStoreBinding,
): void {
    const { planId, operationId } = submission;
    const authority = readSequenceApprovalAuthority(directory, planId, binding);
    if (authority?.operationId === operationId && !authority.nativeHandoff && !authority.pendingSubmission)
        writeSequenceApprovalAuthority(directory, planId, { operationId, pendingSubmission: submission });
}

export function settleNativeSequenceHandoff(
    directory: string,
    planId: string,
    operationId: string,
    state: "started" | "superseded",
    binding?: ProjectStoreBinding,
): void {
    const authority = observeSequenceApprovalAuthority(directory, planId, binding);
    if (authority?.operationId === operationId && authority.pendingSubmission)
        writeSequenceApprovalAuthority(directory, planId, { operationId, nativeHandoff: state });
}

export function readCurrentSequenceApproval(
    directory: string,
    planId: string,
    operationId: string,
    binding: ProjectStoreBinding,
): VerifiedSequenceRunApproval | undefined {
    const authority = readSequenceApprovalAuthority(directory, planId, binding);
    if (authority) return authority.operationId === operationId && !authority.nativeHandoff ? authority.run : undefined;
    const { receipt, result } = requireVerifiedSequenceApproval(directory, planId, operationId);
    if (
        result.approvalOperationId ||
        receipt.nativeSequenceSubmission ||
        readOperationRegistration(directory, operationId).sequenceApprovalPlanId ||
        hasAuthorityBoundSequenceApproval(directory, planId, operationId)
    )
        throw new Error(SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE);
    return verifiedSequenceRunApproval(planId, receipt.outcome.revision, result);
}

function requireVerifiedSequenceApproval(directory: string, planId: string, operationId: string) {
    const receipt = readRegisteredOperationReceipt(directory, operationId, planId);
    if (
        receipt?.outcome.status !== "completed" ||
        !receipt.reviewResultDigest ||
        (receipt.outcome.planId && receipt.outcome.planId !== planId)
    )
        throw new Error(SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE);
    const path = operationReceiptResultPath(directory, operationId, "sequence-review-results");
    if (!existsSync(path)) throw new Error(SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE);
    const result = verifyCompletedSequenceApproval(receipt, readSequenceResultEvidence(path));
    if (!result) throw new Error(SEQUENCE_APPROVAL_AUTHORITY_UNAVAILABLE);
    return { receipt, result };
}

interface SequenceResultEvidence {
    serialized: string;
    stored: SequenceOperationResult;
}

function readSequenceResultEvidence(path: string): SequenceResultEvidence {
    const serialized = readFileSync(path, "utf8");
    return { serialized, stored: JSON.parse(serialized) };
}

function verifyCompletedSequenceApproval(
    receipt: Receipt,
    { serialized, stored }: SequenceResultEvidence,
): SequenceReviewResult | undefined {
    if (receipt.reviewResultDigest && operationHash(serialized) !== receipt.reviewResultDigest) return;
    const { result } = stored;
    if (
        !result ||
        !isAcceptedReviewResult(result) ||
        stored.operationId !== receipt.operationId ||
        stored.planId !== receipt.planId ||
        stored.digest !== receipt.digest ||
        result.revision !== receipt.outcome.revision ||
        (result.approvalOperationId &&
            (!receipt.reviewResultDigest || result.approvalOperationId !== receipt.operationId))
    )
        return;
    return result;
}

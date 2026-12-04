import type { HomeProjectOwner } from "@runwield/projects";
import { assertManagedRuntimePath } from "@runwield/project-runtime/owned-paths";
import { assertPublicationAttempt, type PublicationAttempt } from "@runwield/workflow-publication-format";
import { join, dirname } from "node:path";
import fs from "node:fs/promises";
import { CONTROLLER_STATE_FIELDS, pickControllerState, type ControllerRecord } from "./controller-state.ts";
import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import { recoverLegacyPlanControllers } from "@runwield/project-runtime/controller-recovery";
import { ensurePrivateDir, openNativeFileLock, writeJsonAtomically, writeTextAtomically } from "@runwield/resources/fs";
import {
    commitOperationEffect,
    operationDigest,
    operationHash,
    recoverOperationEffect,
    runReceiptedOperation,
} from "./operation-receipts.ts";
import { StaleControllerWriteError } from "./store-errors.ts";
import type { PlanFrontMatter } from "./document.ts";
import {
    retainedManagedAttemptDirectory,
    retainedManagedExecutionRoot,
} from "./managed-retained-execution-location.ts";
import type {
    RetainedCleanupRequest,
    RetainedControllerCheckpoint,
    RetainedManagedExecution,
} from "./managed-retained-execution.ts";
import {
    validateExecutionRecoveryEvidence,
    type ExecutionRecoveryEvidence,
    type ExecutionRecoveryRequest,
} from "./execution.ts";

interface RetainedExecutionBinding extends Omit<RetainedManagedExecution, "controller"> {
    version: 1;
    transferId: string;
}
export function parseRetainedManagedController(text: string): ControllerRecord | undefined {
    try {
        const record: ControllerRecord = JSON.parse(text);
        return record.version === 1 &&
            Number.isSafeInteger(record.revision) &&
            record.revision >= 0 &&
            typeof record.planName === "string" &&
            record.state &&
            typeof record.state === "object" &&
            !Array.isArray(record.state)
            ? record
            : undefined;
    } catch {
        return undefined;
    }
}
interface RetainedAbandonment {
    planId: string;
    proof: ExecutionRecoveryEvidence;
}
export async function readRetainedManagedExecution(
    owner: HomeProjectOwner,
    reference: string,
    attemptId?: string,
): Promise<RetainedManagedExecution | undefined> {
    const matches = await inspectRetainedExecutions(owner, new Set([reference]), attemptId);
    if (matches.length > 1) throw new Error("Retained execution ownership is ambiguous.");
    return matches[0];
}

/** Read only the exact durable Plan ID and attempt that the importer recorded. */
export async function readRetainedManagedAttempt(
    owner: HomeProjectOwner,
    planId: string,
    attemptId: string,
): Promise<RetainedManagedExecution | undefined> {
    const matches = await inspectRetainedExecutions(owner, new Set([planId]), attemptId, true);
    if (matches.length > 1) throw new Error("Retained execution ownership is ambiguous.");
    return matches[0];
}

/** Inspect active retained executions for durable Plan IDs in one directory scan. */
export async function readRetainedManagedExecutionBatch(owner: HomeProjectOwner, planIds: readonly string[]) {
    const result = new Map<string, RetainedManagedExecution>();
    for (const entry of await inspectRetainedExecutions(owner, new Set(planIds), undefined, true)) {
        if (entry.cleanupComplete || entry.abandonmentComplete) continue;
        if (result.has(entry.planId)) throw new Error("Retained execution ownership is ambiguous.");
        result.set(entry.planId, entry);
    }
    return result;
}

async function inspectRetainedExecutions(
    owner: HomeProjectOwner,
    references: ReadonlySet<string>,
    attemptId?: string,
    exactPlanId = false,
): Promise<RetainedManagedExecution[]> {
    if (!references.size) return [];
    const directory = retainedManagedExecutionRoot(owner);
    await assertManagedRuntimePath(directory, owner.executionAccountHome);
    const entries = await fs.readdir(directory).catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    });
    const matches: RetainedManagedExecution[] = [];
    for (const entry of entries) {
        if (!/^[a-f0-9]{64}$/.test(entry)) continue;
        const path = join(directory, entry, "binding.json");
        await assertManagedRuntimePath(path, owner.executionAccountHome);
        const binding: RetainedExecutionBinding = JSON.parse(await fs.readFile(path, "utf8"));
        if (
            binding.projectId !== owner.projectId ||
            binding.repositoryId !== owner.repositoryId ||
            binding.personalOwner !== owner.personalOwner.identity
        )
            throw new Error("Retained execution belongs to another owner.");
        if (
            !binding.attempt ||
            binding.attempt.planId !== binding.planId ||
            binding.attempt.planName !== binding.planName
        )
            throw new Error("Retained execution binding names another Plan.");
        if (entry !== operationHash(`${binding.checkoutId}/${binding.attempt.id}`))
            throw new Error("Retained execution binding names another checkout or attempt.");
        if (
            (!references.has(binding.planId) && (exactPlanId || !references.has(binding.planName))) ||
            (attemptId && binding.attempt.id !== attemptId)
        )
            continue;
        const controllerPath = join(dirname(path), "controller.json");
        await assertManagedRuntimePath(controllerPath, owner.executionAccountHome);
        const controller = parseRetainedManagedController(await fs.readFile(controllerPath, "utf8"));
        if (!controller || controller.planId !== binding.planId || controller.planName !== binding.planName)
            throw new Error("Retained execution controller is unavailable.");
        const cleanupPath = join(dirname(path), "cleanup.json");
        await assertManagedRuntimePath(cleanupPath, owner.executionAccountHome);
        const cleanup: PublicationAttempt | undefined = await fs
            .readFile(cleanupPath, "utf8")
            .then((text) => JSON.parse(text))
            .catch((error) => {
                if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
                throw error;
            });
        if (cleanup) {
            assertPublicationAttempt(cleanup);
            if (
                cleanup.phase !== "cleanup_complete" ||
                cleanup.planId !== binding.planId ||
                cleanup.planName !== binding.planName ||
                cleanup.attemptId !== binding.attempt.id ||
                cleanup.executionCwd !== binding.attempt.path ||
                cleanup.executionBranch !== binding.attempt.branch
            )
                throw new Error("Retained cleanup proof belongs to another execution.");
        }
        const abandonmentPath = join(dirname(path), "abandonment.json");
        await assertManagedRuntimePath(abandonmentPath, owner.executionAccountHome);
        const abandonment: RetainedAbandonment | undefined = await fs
            .readFile(abandonmentPath, "utf8")
            .then((text) => JSON.parse(text))
            .catch((error) => {
                if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
                throw error;
            });
        if (
            abandonment &&
            (abandonment.planId !== binding.planId ||
                abandonment.proof.request.planId !== binding.planId ||
                abandonment.proof.request.attemptId !== binding.attempt.id ||
                abandonment.proof.request.projectId !== binding.projectId ||
                abandonment.proof.request.repositoryId !== binding.repositoryId ||
                abandonment.proof.request.personalOwner !== binding.personalOwner ||
                abandonment.proof.request.planName !== binding.planName ||
                abandonment.proof.entry.planId !== binding.planId ||
                abandonment.proof.entry.planName !== binding.planName ||
                abandonment.proof.request.purpose !== "abandoned" ||
                abandonment.proof.entry.id !== binding.attempt.id ||
                abandonment.proof.entry.path !== binding.attempt.path ||
                abandonment.proof.entry.branch !== binding.attempt.branch ||
                abandonment.proof.entry.status !== "abandoned")
        )
            throw new Error("Retained abandonment belongs to another execution.");
        const cleanupComplete = Boolean(cleanup);
        matches.push({
            ...binding,
            controller,
            cleanupComplete,
            abandonmentComplete: Boolean(abandonment && !controller.state.documentWorktreeId && !controller.recovery),
        });
    }
    return matches;
}

interface RetainedRuntimeTransfer {
    projectId: string;
    repositoryId: string;
    personalOwner: string;
    transferId: string;
    files: readonly RetainedTransferredController[];
    attempts: readonly RetainedTransferredAttempt[];
}

interface RetainedTransferredController {
    checkoutId: string;
    layout: string;
    name: string;
    bytes: string;
}

interface RetainedTransferredAttempt {
    checkoutId: string;
    layout: string;
    entry: WorktreeRegistryEntry;
}

function assertMatchingRetainedTransfer(owner: HomeProjectOwner, transfer: RetainedRuntimeTransfer) {
    if (
        transfer.projectId !== owner.projectId ||
        transfer.repositoryId !== owner.repositoryId ||
        transfer.personalOwner !== owner.personalOwner.identity
    )
        throw new Error("Retained execution transfer belongs to another owner.");
    if (!/^[a-f0-9]{64}$/.test(transfer.transferId)) throw new Error("Invalid retained execution transfer identity.");
}

type ProveRetainedRecovery = (request: ExecutionRecoveryRequest) => Promise<ExecutionRecoveryEvidence>;

interface RetainedCheckpointProofSource {
    recovery: ProveRetainedRecovery;
    publication(
        execution: RetainedManagedExecution,
        previous: PublicationAttempt | undefined,
        candidateOnly: boolean,
    ): Promise<PublicationAttempt>;
}

type ConfirmRetainedCleanup = (execution: RetainedManagedExecution) => Promise<PublicationAttempt>;

function assertRetainedPublicationProof(
    execution: RetainedManagedExecution,
    proof: PublicationAttempt,
    candidateOnly: boolean,
): void {
    if (
        proof.planId !== execution.planId ||
        proof.attemptId !== execution.attempt.id ||
        proof.executionCwd !== execution.attempt.path ||
        proof.executionBranch !== execution.attempt.branch ||
        (!candidateOnly && (!proof.verifiedAt || !proof.publishedCommit || !proof.publicationMode))
    )
        throw new Error("Retained execution Git proof changed identity.");
}

/** Inspect identities before source retirement; malformed bytes stay preserved but never become authority. */
function managedRuntimeContinuations(transfer: RetainedRuntimeTransfer): RetainedManagedExecution[] {
    const continuations: RetainedManagedExecution[] = [];
    for (const file of transfer.files) {
        if (!file.name.startsWith("controller/plans/") || !file.name.endsWith(".json")) continue;
        const controller = parseRetainedManagedController(Buffer.from(file.bytes, "base64").toString("utf8"));
        if (!controller) continue;
        const matching = transfer.attempts.filter(
            ({ checkoutId, layout, entry }) =>
                checkoutId === file.checkoutId &&
                layout === file.layout &&
                (controller.planId ? entry.planId === controller.planId : entry.planName === controller.planName) &&
                !["validated", "abandoned"].includes(entry.status),
        );
        if (!matching.length) {
            if (controller.recovery?.worktreeId || controller.state.documentWorktreeId)
                throw new Error("Retained controller has no matching execution registry owner.");
            continue;
        }
        if (matching.length !== 1) throw new Error("Retained execution ownership is ambiguous; preserve its sources.");
        const attempt = matching[0].entry;
        if (
            !attempt.planId ||
            attempt.planName !== controller.planName ||
            (controller.state.documentWorktreeId && controller.state.documentWorktreeId !== attempt.id) ||
            (controller.recovery?.worktreeId && controller.recovery.worktreeId !== attempt.id) ||
            (controller.state.validationCheckpoint && controller.state.validationCheckpoint.attemptId !== attempt.id)
        )
            throw new Error("Retained controller belongs to another execution attempt.");
        continuations.push({
            projectId: transfer.projectId,
            repositoryId: transfer.repositoryId,
            personalOwner: transfer.personalOwner,
            checkoutId: file.checkoutId,
            planId: attempt.planId,
            planName: controller.planName,
            attempt,
            controller: { ...controller, planId: attempt.planId },
        });
    }
    const identities = continuations.map((entry) => `${entry.checkoutId}/${entry.attempt.id}`);
    if (new Set(identities).size !== identities.length)
        throw new Error("Retained execution has conflicting controller sources.");
    return continuations;
}
function sameRetainedExecution(left: RetainedExecutionBinding, right: RetainedManagedExecution): boolean {
    return (
        left.projectId === right.projectId &&
        left.repositoryId === right.repositoryId &&
        left.planId === right.planId &&
        left.planName === right.planName &&
        left.personalOwner === right.personalOwner &&
        left.checkoutId === right.checkoutId &&
        (
            ["id", "planId", "planName", "path", "branch", "baseBranch", "baseRef", "baseCommit", "baseTree"] as const
        ).every((field) => left.attempt[field] === right.attempt[field])
    );
}
/** Validate against earlier generations before acknowledging bytes that permit source retirement. */
export async function validateManagedRuntimeContinuations(
    owner: HomeProjectOwner,
    transfer: RetainedRuntimeTransfer,
): Promise<void> {
    assertMatchingRetainedTransfer(owner, transfer);
    for (const continuation of managedRuntimeContinuations(transfer)) {
        const path = join(
            retainedManagedExecutionRoot(owner),
            operationHash(`${continuation.checkoutId}/${continuation.attempt.id}`),
            "binding.json",
        );
        await assertManagedRuntimePath(path, owner.executionAccountHome);
        const prior: RetainedExecutionBinding | undefined = await fs
            .readFile(path, "utf8")
            .then((text) => JSON.parse(text))
            .catch((error) => {
                if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
                throw error;
            });
        if (prior && !sameRetainedExecution(prior, continuation))
            throw new Error("Retained execution ownership changed before source retirement.");
    }
}
/** Activation reuses native controller reconciliation and preserves immutable transfer bytes. */
export async function activateManagedRuntimeContinuations(
    owner: HomeProjectOwner,
    transfer: RetainedRuntimeTransfer,
): Promise<void> {
    await validateManagedRuntimeContinuations(owner, transfer);
    for (const continuation of managedRuntimeContinuations(transfer)) {
        const directory = retainedManagedAttemptDirectory(owner, continuation.checkoutId, continuation.attempt.id);
        await assertManagedRuntimePath(directory, owner.executionAccountHome);
        ensurePrivateDir(directory);
        const staging = join(directory, "activation", `${transfer.transferId}.json`);
        const destination = join(directory, "controller.json");
        writeTextAtomically(staging, `${JSON.stringify(continuation.controller, null, 2)}\n`);
        await recoverLegacyPlanControllers({ source: staging, destination, archiveRoot: join(directory, "recovered") });
        const { controller: _controller, ...identity } = continuation;
        const binding: RetainedExecutionBinding = { ...identity, version: 1, transferId: transfer.transferId };
        const path = join(directory, "binding.json");
        const prior: RetainedExecutionBinding | undefined = await fs
            .readFile(path, "utf8")
            .then((text) => JSON.parse(text))
            .catch((error) => {
                if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
                throw error;
            });
        if (prior && !sameRetainedExecution(prior, continuation))
            throw new Error("Retained execution ownership changed during activation.");
        if (!prior) writeJsonAtomically(path, binding);
    }
}
/** A retained execution writes only its admitted laptop controller under a native owner lock. */
export async function checkpointRetainedManagedExecution(
    owner: HomeProjectOwner,
    checkpoint: RetainedControllerCheckpoint,
    proofSource?: RetainedCheckpointProofSource,
) {
    const directory = retainedManagedExecutionRoot(owner);
    await assertManagedRuntimePath(directory, owner.executionAccountHome);
    ensurePrivateDir(directory);
    const lock = openNativeFileLock(join(directory, "controller-writes.lock"));
    await lock.lock(true);
    try {
        recoverOperationEffect(directory, directory);
        return await runReceiptedOperation(
            directory,
            checkpoint.operationId,
            operationDigest(
                JSON.stringify({
                    projectId: owner.projectId,
                    repositoryId: owner.repositoryId,
                    personalOwner: owner.personalOwner.identity,
                    checkpoint,
                }),
            ),
            checkpoint.planId,
            async () => {
                let retained = await readRetainedManagedAttempt(owner, checkpoint.planId, checkpoint.attemptId);
                if (!retained) throw new Error("Retained execution is unavailable.");
                const path = join(
                    directory,
                    operationHash(`${retained.checkoutId}/${retained.attempt.id}`),
                    "controller.json",
                );
                await assertManagedRuntimePath(path, owner.executionAccountHome);
                const controllerLock = openNativeFileLock(`${path}.lock`);
                await controllerLock.lock(true);
                try {
                    retained = await readRetainedManagedAttempt(owner, checkpoint.planId, checkpoint.attemptId);
                    if (!retained) throw new Error("Retained execution is unavailable.");
                    const before = retained.controller;
                    if (
                        operationHash(JSON.stringify(before)) !== checkpoint.expectedRevision ||
                        (checkpoint.options.expectedRevision !== undefined &&
                            checkpoint.options.expectedRevision !== before.revision)
                    )
                        throw new StaleControllerWriteError();
                    if (
                        Object.keys(checkpoint.updates).some(
                            (key) => !CONTROLLER_STATE_FIELDS.some((field) => field === key),
                        )
                    )
                        throw new Error("Unsupported retained execution checkpoint.");
                    if (
                        (checkpoint.updates.documentWorktreeId &&
                            checkpoint.updates.documentWorktreeId !== retained.attempt.id) ||
                        (checkpoint.updates.validationCheckpoint &&
                            checkpoint.updates.validationCheckpoint.attemptId !== retained.attempt.id) ||
                        (checkpoint.options.recovery?.worktreeId &&
                            checkpoint.options.recovery.worktreeId !== retained.attempt.id)
                    )
                        throw new Error("Controller checkpoint belongs to another execution attempt.");
                    if (checkpoint.updates.documentWorktreeId && !before.state.documentWorktreeId) {
                        if (!proofSource)
                            throw new Error("Reselecting retained execution requires its trusted launcher.");
                        const request: ExecutionRecoveryRequest = {
                            projectId: owner.projectId,
                            repositoryId: owner.repositoryId,
                            personalOwner: owner.personalOwner.identity,
                            planId: retained.planId,
                            planName: retained.planName,
                            attemptId: retained.attempt.id,
                            purpose: "active",
                        };
                        const proof = await proofSource.recovery(request);
                        validateExecutionRecoveryEvidence(request, proof);
                        if (
                            proof.entry.path !== retained.attempt.path ||
                            proof.entry.branch !== retained.attempt.branch
                        )
                            throw new Error("Retained recovery changed execution identity.");
                    }
                    if (
                        before.state.documentWorktreeId &&
                        Object.hasOwn(checkpoint.updates, "documentWorktreeId") &&
                        !checkpoint.updates.documentWorktreeId &&
                        !before.state.verifiedAt
                    ) {
                        if (!proofSource) throw new Error("Retained abandonment requires its trusted launcher.");
                        const request: ExecutionRecoveryRequest = {
                            projectId: owner.projectId,
                            repositoryId: owner.repositoryId,
                            personalOwner: owner.personalOwner.identity,
                            planId: retained.planId,
                            planName: retained.planName,
                            attemptId: retained.attempt.id,
                            purpose: "abandoned",
                        };
                        const proof = await proofSource.recovery(request);
                        validateExecutionRecoveryEvidence(request, proof);
                        if (
                            proof.entry.path !== retained.attempt.path ||
                            proof.entry.branch !== retained.attempt.branch
                        )
                            throw new Error("Retained abandonment changed execution identity.");
                    }
                    if (
                        ["verifiedAt", "publicationReceipt", "deliveryEvidence", "recordingSource"].some((key) =>
                            Object.entries(checkpoint.updates).some(([field, value]) => field === key && value != null),
                        )
                    ) {
                        if (!proofSource)
                            throw new Error("Retained publication requires its trusted execution launcher.");
                        const proofPath = join(
                            directory,
                            operationHash(`${retained.checkoutId}/${retained.attempt.id}`),
                            "verified-publication.json",
                        );
                        await assertManagedRuntimePath(proofPath, owner.executionAccountHome);
                        const previous: PublicationAttempt | undefined = await fs
                            .readFile(proofPath, "utf8")
                            .then((text) => JSON.parse(text))
                            .catch((error) => {
                                if (error instanceof Error && "code" in error && error.code === "ENOENT")
                                    return undefined;
                                throw error;
                            });
                        const candidateOnly =
                            !checkpoint.updates.verifiedAt &&
                            !checkpoint.updates.publicationReceipt &&
                            !checkpoint.updates.recordingSource;
                        const proof = await proofSource.publication(retained, previous, candidateOnly);
                        assertRetainedPublicationProof(retained, proof, candidateOnly);
                        const receipt = checkpoint.updates.publicationReceipt;
                        const recording = checkpoint.updates.recordingSource;
                        const delivery = checkpoint.updates.deliveryEvidence;
                        if (
                            (receipt &&
                                (receipt.validatedCommit !== proof.validatedCommit ||
                                    receipt.publishedCommit !== proof.publishedCommit ||
                                    receipt.targetBranch !== proof.targetBranch)) ||
                            (recording &&
                                (recording.planId !== retained.planId ||
                                    recording.planName !== retained.planName ||
                                    ![proof.publishedCommit, proof.artifactCommit, proof.validatedCommit].includes(
                                        recording.commit,
                                    ))) ||
                            (delivery &&
                                (delivery.mode !== "worktree_merge" ||
                                    delivery.executionCommit !== proof.validatedCommit ||
                                    delivery.targetBranch !== proof.targetBranch))
                        )
                            throw new Error("Retained publication checkpoint contradicts its Git proof.");
                        if (!candidateOnly) writeJsonAtomically(proofPath, proof);
                    }
                    if (checkpoint.options.initializeOnly) return { revision: checkpoint.expectedRevision };
                    const recovery =
                        checkpoint.options.recovery === undefined ? before.recovery : checkpoint.options.recovery;
                    const controller: ControllerRecord = {
                        version: 1,
                        revision: before.revision + 1,
                        planId: retained.planId,
                        planName: retained.planName,
                        state: { ...before.state, ...pickControllerState(checkpoint.updates) },
                        ...(recovery ? { recovery } : {}),
                    };
                    const text = `${JSON.stringify(controller, null, 2)}\n`;
                    const revision = operationHash(JSON.stringify(controller));
                    if (
                        !commitOperationEffect(
                            path,
                            await fs.readFile(path, "utf8"),
                            text,
                            revision,
                            undefined,
                            undefined,
                            path,
                        )
                    )
                        throw new Error("Controller write lost its operation receipt.");
                    return { revision };
                } finally {
                    controllerLock.close();
                }
            },
        );
    } finally {
        lock.close();
    }
}

/** Retire an original attempt only after the trusted host confirms both delivery and Git cleanup. */
export async function settleRetainedManagedCleanup(
    owner: HomeProjectOwner,
    request: RetainedCleanupRequest,
    confirmCleanup: ConfirmRetainedCleanup,
) {
    const directory = retainedManagedExecutionRoot(owner);
    await assertManagedRuntimePath(directory, owner.executionAccountHome);
    ensurePrivateDir(directory);
    const lock = openNativeFileLock(join(directory, "controller-writes.lock"));
    await lock.lock(true);
    try {
        recoverOperationEffect(directory, directory);
        return await runReceiptedOperation(
            directory,
            request.operationId,
            operationDigest(JSON.stringify({ owner, request })),
            request.planId,
            async () => {
                const execution = await readRetainedManagedAttempt(owner, request.planId, request.attemptId);
                if (!execution) throw new Error("Retained execution is unavailable.");
                const destination = join(
                    directory,
                    operationHash(`${execution.checkoutId}/${execution.attempt.id}`),
                    "cleanup.json",
                );
                await assertManagedRuntimePath(destination, owner.executionAccountHome);
                if (execution.cleanupComplete)
                    return { revision: operationHash(await fs.readFile(destination, "utf8")) };
                if (operationHash(JSON.stringify(execution.controller)) !== request.expectedRevision)
                    throw new Error("Retained controller changed before cleanup settlement.");
                const proof = await confirmCleanup(execution);
                assertRetainedPublicationProof(execution, proof, false);
                if (proof.phase !== "cleanup_complete")
                    throw new Error("Retained publication requires confirmed Git cleanup.");
                const text = `${JSON.stringify(proof, null, 2)}\n`;
                const revision = operationHash(text);
                if (!commitOperationEffect(destination, null, text, revision, undefined, undefined, destination))
                    throw new Error("Retained cleanup lost its operation receipt.");
                return { revision };
            },
        );
    } finally {
        lock.close();
    }
}

export async function settleRetainedManagedAbandonment(
    owner: HomeProjectOwner,
    request: RetainedCleanupRequest,
    proveRecovery: ProveRetainedRecovery,
) {
    const directory = retainedManagedExecutionRoot(owner);
    await assertManagedRuntimePath(directory, owner.executionAccountHome);
    ensurePrivateDir(directory);
    const lock = openNativeFileLock(join(directory, "controller-writes.lock"));
    await lock.lock(true);
    try {
        recoverOperationEffect(directory, directory);
        return await runReceiptedOperation(
            directory,
            request.operationId,
            operationDigest(JSON.stringify({ owner, request })),
            request.planId,
            async () => {
                const execution = await readRetainedManagedAttempt(owner, request.planId, request.attemptId);
                if (!execution || execution.cleanupComplete)
                    throw new Error("Retained abandonment names another or completed execution.");
                const destination = join(
                    directory,
                    operationHash(`${execution.checkoutId}/${execution.attempt.id}`),
                    "abandonment.json",
                );
                await assertManagedRuntimePath(destination, owner.executionAccountHome);
                if (execution.abandonmentComplete)
                    return { revision: operationHash(await fs.readFile(destination, "utf8")) };
                if (
                    operationHash(JSON.stringify(execution.controller)) !== request.expectedRevision ||
                    execution.controller.state.documentWorktreeId ||
                    execution.controller.recovery
                )
                    throw new Error("Retained execution remains selected or changed before abandonment.");
                const recoveryRequest: ExecutionRecoveryRequest = {
                    projectId: owner.projectId,
                    repositoryId: owner.repositoryId,
                    personalOwner: owner.personalOwner.identity,
                    planId: execution.planId,
                    planName: execution.planName,
                    attemptId: execution.attempt.id,
                    purpose: "abandoned",
                };
                const proof = await proveRecovery(recoveryRequest);
                validateExecutionRecoveryEvidence(recoveryRequest, proof);
                if (proof.entry.path !== execution.attempt.path || proof.entry.branch !== execution.attempt.branch)
                    throw new Error("Retained abandonment changed execution identity.");
                const text = `${JSON.stringify({ planId: execution.planId, proof } satisfies RetainedAbandonment)}\n`;
                const revision = operationHash(text);
                if (!commitOperationEffect(destination, null, text, revision, undefined, undefined, destination))
                    throw new Error("Retained abandonment lost its receipt.");
                return { revision };
            },
        );
    } finally {
        lock.close();
    }
}

export interface RetainedRecordingIdentity {
    planId: string;
    name: string;
}

async function retainedRecordingDirectory(owner: HomeProjectOwner, planId: string, attemptId: string) {
    const execution = await readRetainedManagedAttempt(owner, planId, attemptId);
    if (!execution) throw new Error("Retained recording belongs to another or missing execution.");
    const path = join(
        retainedManagedExecutionRoot(owner),
        operationHash(`${execution.checkoutId}/${execution.attempt.id}`),
    );
    await assertManagedRuntimePath(path, owner.executionAccountHome);
    return path;
}

async function readRetainedRecordingFile<T>(path: string): Promise<T | undefined> {
    const info = await fs.lstat(path).catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
    });
    if (!info) return undefined;
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Retained recording evidence must be a regular file.");
    return await fs
        .readFile(path, "utf8")
        .then((text) => JSON.parse(text))
        .catch((error) => {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
            throw error;
        });
}

/** Observe the retained publication proof and Work Record link under the same checked execution. */
export async function readRetainedRecordingFiles(owner: HomeProjectOwner, planId: string, attemptId: string) {
    const root = await retainedRecordingDirectory(owner, planId, attemptId);
    const previous =
        (await readRetainedRecordingFile<PublicationAttempt>(join(root, "cleanup.json"))) ||
        (await readRetainedRecordingFile<PublicationAttempt>(join(root, "verified-publication.json")));
    return {
        previous,
        recordingIdentity: await readRetainedRecordingFile<RetainedRecordingIdentity>(join(root, "record-owner.json")),
        workRecord: await readRetainedRecordingFile<PlanFrontMatter["workRecord"]>(join(root, "record-link.json")),
    };
}

export async function saveRetainedRecordingIdentity(
    owner: HomeProjectOwner,
    planId: string,
    attemptId: string,
    identity: RetainedRecordingIdentity,
) {
    const path = join(await retainedRecordingDirectory(owner, planId, attemptId), "record-owner.json");
    await assertManagedRuntimePath(path, owner.executionAccountHome);
    const previous = await readRetainedRecordingFile<RetainedRecordingIdentity>(path);
    if (previous && (previous.planId !== identity.planId || previous.name !== identity.name))
        throw new Error("Retained recording owner changed after preparation.");
    writeJsonAtomically(path, identity);
}

export async function saveRetainedRecordingLink(
    owner: HomeProjectOwner,
    planId: string,
    attemptId: string,
    identity: RetainedRecordingIdentity,
    link: PlanFrontMatter["workRecord"],
) {
    const directory = await retainedRecordingDirectory(owner, planId, attemptId);
    const previous = await readRetainedRecordingFile<RetainedRecordingIdentity>(join(directory, "record-owner.json"));
    if (previous?.planId !== identity.planId || previous.name !== identity.name)
        throw new Error("Recording backlink changed retained ownership.");
    const path = join(directory, "record-link.json");
    await assertManagedRuntimePath(path, owner.executionAccountHome);
    writeJsonAtomically(path, link);
}

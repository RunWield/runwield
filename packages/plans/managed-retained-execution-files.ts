import type { HomeProjectOwner } from "@runwield/projects";
import { assertManagedRuntimePath } from "@runwield/project-runtime/owned-paths";
import { assertPublicationAttempt, type PublicationAttempt } from "@runwield/workflow-publication-format";
import { join, dirname } from "node:path";
import fs from "node:fs/promises";
import type { ControllerRecord } from "./controller-state.ts";
import { operationHash } from "./operation-receipts.ts";
import { retainedManagedExecutionRoot } from "./managed-retained-execution-location.ts";
import type { RetainedManagedExecution } from "./managed-retained-execution.ts";
import type { ExecutionRecoveryEvidence } from "./execution.ts";

interface RetainedExecutionBinding extends Omit<RetainedManagedExecution, "controller"> {
    version: 1;
    transferId: string;
}
function parseRetainedManagedController(text: string): ControllerRecord | undefined {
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

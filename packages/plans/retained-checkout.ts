import { projects, type ProjectIdentity } from "@runwield/projects";
import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { PlanAccessMismatchError, RetainedCheckoutSourceUnavailableError } from "./store-errors.ts";

interface RetainedOriginalDocument {
    planId: string;
    path: string;
}

interface RetainedCheckoutScope {
    identity: ProjectIdentity;
    originalDocument?: RetainedOriginalDocument;
}

/** Checkout parsing is reserved for explicit import and the retained original execution owner. */
const sources = new AsyncLocalStorage<RetainedCheckoutScope>();
export function currentRetainedCheckoutSource(): ProjectIdentity | undefined {
    return sources.getStore()?.identity;
}
export function isRetainedOriginalDocument(path: string, planId: string | undefined): boolean {
    const original = sources.getStore()?.originalDocument;
    if (!original || planId !== original.planId) return false;
    if (resolve(path) === resolve(original.path)) return true;
    try {
        return realpathSync(path) === realpathSync(original.path);
    } catch {
        return false;
    }
}
function assertRetainedDirectoryAvailable(cwd: string): void {
    let directory;
    try {
        directory = statSync(cwd);
    } catch (error) {
        if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))
            throw new RetainedCheckoutSourceUnavailableError(error);
        throw error;
    }
    if (!directory.isDirectory()) throw new RetainedCheckoutSourceUnavailableError();
}

export function validatedRetainedCheckoutSource(cwd: string): ProjectIdentity | undefined {
    const source = currentRetainedCheckoutSource();
    if (!source) return undefined;
    assertRetainedDirectoryAvailable(cwd);
    const inspected = projects.checkout.inspect(cwd);
    if (inspected.kind === "invalid") {
        // The checkout can disappear between checking the path and inspecting its owner.
        assertRetainedDirectoryAvailable(cwd);
        throw inspected.cause ?? new Error(inspected.message);
    }
    if (inspected.kind !== "existing") throw new RetainedCheckoutSourceUnavailableError();
    if (
        inspected.identity.projectId !== source.projectId ||
        inspected.identity.repositoryId !== source.repositoryId ||
        inspected.identity.personalOwner.identity !== source.personalOwner.identity
    )
        throw new PlanAccessMismatchError("Retained checkout source belongs to another Project or repository.");
    return source;
}
export function hasRetainedCheckoutSource(cwd: string): boolean {
    return Boolean(validatedRetainedCheckoutSource(cwd));
}
export function withRetainedCheckoutSource<T>(
    identity: ProjectIdentity,
    read: () => Promise<T>,
    originalDocument?: RetainedOriginalDocument,
): Promise<T> {
    return sources.run({ identity, originalDocument }, read);
}

export function withoutRetainedCheckoutSource<T>(run: () => Promise<T>): Promise<T> {
    return sources.exit(run);
}

export { projectCheckoutControllerView, readControllerRecordAtPath } from "./checkout-controller.ts";
export type { PendingControllerRepair, WorkflowIdentity } from "./checkout-controller.ts";
export { findMissingExecutionSnapshot } from "./execution-git-snapshot.ts";
export { TargetBranchSnapshotUnavailableError } from "./store-errors.ts";

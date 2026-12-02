import { AsyncLocalStorage } from "node:async_hooks";
import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import type { ControllerRecord } from "./controller-state.ts";

export interface RetainedManagedExecution {
    projectId: string;
    repositoryId: string;
    personalOwner: string;
    checkoutId: string;
    planId: string;
    planName: string;
    attempt: WorktreeRegistryEntry;
    controller: ControllerRecord;
    cleanupComplete?: boolean;
    abandonmentComplete?: boolean;
}

/** The admitted original attempt remains selected throughout its managed continuation. */
const executions = new AsyncLocalStorage<RetainedManagedExecution>();

export function managedRetainedExecutionActive(): boolean {
    return executions.getStore() !== undefined;
}

export function currentManagedRetainedExecution(): RetainedManagedExecution | undefined {
    return executions.getStore();
}

export function withManagedRetainedExecution<Result>(
    execution: RetainedManagedExecution,
    run: () => Promise<Result>,
): Promise<Result> {
    return executions.run(execution, run);
}

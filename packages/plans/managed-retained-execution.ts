import type { PublicationAttempt } from "@runwield/workflow-publication-format";
import type { ControllerWriteOptions, WorkflowControllerState } from "./controller-state.ts";
import type { DeliveryCopy } from "./publication-copies.ts";
import type { RecordingPreparation } from "./work-records/retained-files.ts";
import type { WorkRecordSource } from "./work-records.ts";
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

export interface RetainedFamilyIdentity {
    planName: string;
    planId?: string;
}

export interface RetainedFamilyRequest {
    executionPlanId: string;
    attemptId: string;
    member: RetainedFamilyIdentity;
}

export interface RetainedFamilyCheckpoint extends RetainedFamilyRequest {
    operationId: string;
    updates: WorkflowControllerState;
    options: ControllerWriteOptions;
}

export interface RetainedControllerCheckpoint {
    operationId: string;
    planId: string;
    attemptId: string;
    expectedRevision: string;
    updates: WorkflowControllerState;
    options: ControllerWriteOptions;
}

export interface RetainedCleanupRequest {
    operationId: string;
    planId: string;
    attemptId: string;
    expectedRevision: string;
}

export interface RetainedRecordingContext {
    execution: RetainedManagedExecution;
    proof: PublicationAttempt;
    source?: WorkRecordSource;
    preparation?: RecordingPreparation;
    recordCopy?: DeliveryCopy;
}

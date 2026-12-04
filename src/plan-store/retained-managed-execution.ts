import type { HomeProjectOwner } from "@runwield/projects";
import {
    checkpointRetainedManagedExecution as checkpoint,
    settleRetainedManagedCleanup as settleCleanup,
    settleRetainedManagedAbandonment as settleAbandonment,
} from "@runwield/plans/managed-retained-execution-files";
import type { RetainedCleanupRequest, RetainedControllerCheckpoint } from "@runwield/plans/managed-retained-execution";
import {
    proveManagedExecutionRecovery,
    proveManagedRetainedPublication,
    type ManagedProjectStoreLaunch,
} from "../shared/remote/project-store-launch.ts";
import { settleRetainedRecord } from "./retained-recording.ts";

export function checkpointRetainedManagedExecution(
    owner: HomeProjectOwner,
    input: RetainedControllerCheckpoint,
    launch?: ManagedProjectStoreLaunch,
    signal?: AbortSignal,
) {
    return checkpoint(
        owner,
        input,
        launch && {
            recovery: (request) => proveManagedExecutionRecovery(launch, request, signal),
            publication: (execution, previous, candidateOnly) =>
                proveManagedRetainedPublication(launch, execution, previous, signal, candidateOnly),
        },
    );
}

export function settleRetainedManagedCleanup(
    owner: HomeProjectOwner,
    request: RetainedCleanupRequest,
    launch: ManagedProjectStoreLaunch,
    signal?: AbortSignal,
) {
    return settleCleanup(owner, request, async (execution) => {
        const proof = await proveManagedRetainedPublication(launch, execution, undefined, signal, false, true);
        const warning = await settleRetainedRecord(owner, launch, execution.planId, execution.attempt.id, signal);
        if (warning) throw new Error(warning);
        return proof;
    });
}

export function settleRetainedManagedAbandonment(
    owner: HomeProjectOwner,
    request: RetainedCleanupRequest,
    launch: ManagedProjectStoreLaunch,
    signal?: AbortSignal,
) {
    return settleAbandonment(owner, request, (recovery) => proveManagedExecutionRecovery(launch, recovery, signal));
}

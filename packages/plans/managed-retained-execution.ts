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

import type { WorkflowWorktreeContext } from "@runwield/plan-document-format/controller-state";
export * from "@runwield/plan-document-format/controller-state";

export interface ControllerWriteOptions {
    expectedRevision?: number;
    /** Import only once. Old Plan copies can never overwrite a controller record. */
    initializeOnly?: boolean;
    recovery?: WorkflowWorktreeContext | null;
}

import {
    CONTROLLER_STATE_FIELDS,
    pickControllerState,
    type WorkflowControllerState,
    type WorkflowWorktreeContext,
} from "@runwield/plan-document-format/controller-state";
export * from "@runwield/plan-document-format/controller-state";

export interface ControllerWriteOptions {
    expectedRevision?: number;
    /** Import only once. Old Plan copies can never overwrite a controller record. */
    initializeOnly?: boolean;
    recovery?: WorkflowWorktreeContext | null;
}

export function controllerStatesEqual(a: WorkflowControllerState, b: WorkflowControllerState): boolean {
    const left = pickControllerState(a);
    const right = pickControllerState(b);
    return CONTROLLER_STATE_FIELDS.every((key) => JSON.stringify(left[key]) === JSON.stringify(right[key]));
}

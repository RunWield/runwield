import { readWorkflowProgress, type ReadWorkflowProgressOptions, type WorkflowProgress } from "./progress.ts";
import type { WorkflowLocation } from "./workflow-source.ts";

/** Read the saved Plan and match its current execution attempt. */
export function readCheckoutWorkflowProgress(
    reference: WorkflowLocation,
    options?: ReadWorkflowProgressOptions,
): Promise<WorkflowProgress | undefined> {
    return readWorkflowProgress(reference, options);
}

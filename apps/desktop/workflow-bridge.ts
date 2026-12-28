import {
    isWorkflowText,
    validateWorkflowFields,
    type WorkspaceWorkflowOperation,
} from "@runwield/acp/workspace-contract";
import type { DesktopWorkflowRequests } from "../workspace/client/workflow-client.ts";

export const WORKFLOW_CHANNEL = "desktop:workflow:";
export type DesktopWorkflowRequest = DesktopWorkflowRequests[WorkspaceWorkflowOperation];
export type DesktopWorkflowEnvelope = DesktopWorkflowRequest & { connectionId: string };

export function validateWorkflowRequest(
    operation: WorkspaceWorkflowOperation,
    payload: DesktopWorkflowEnvelope,
    connectionId: string,
) {
    if (
        !payload ||
        typeof payload !== "object" ||
        Array.isArray(payload) ||
        !connectionId ||
        payload.connectionId !== connectionId ||
        !isWorkflowText(payload.connectionId, 128) ||
        !isWorkflowText(payload.projectId, 128) ||
        !validateWorkflowFields(operation, { ...payload }, ["connectionId", "projectId"])
    ) {
        throw new Error("Invalid desktop workflow request.");
    }
}

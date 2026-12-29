import { validCodeReviewRequest, type WorkspaceCodeReviewOperation, type WorkspaceProjectContext } from "@runwield/acp/workspace-contract";
import type { DesktopCodeReviewRequests } from "../workspace/client/code-review-client.ts";

export const CODE_REVIEW_CHANNEL = "desktop:code-review:";
export type DesktopCodeReviewEnvelope = DesktopCodeReviewRequests[WorkspaceCodeReviewOperation] & { connectionId: string };

export function codeReviewRequest(operation: WorkspaceCodeReviewOperation, payload: DesktopCodeReviewEnvelope, context?: WorkspaceProjectContext) {
    if (!payload || !context || payload.connectionId !== context.connectionId || payload.projectId !== context.projectId)
        throw new Error("This Project was not admitted.");
    if ("context" in payload) throw new Error("Unexpected Code Review context.");
    const { connectionId: _connection, projectId: _project, ...input } = payload;
    const request = { ...input, context };
    if (!validCodeReviewRequest(operation, JSON.parse(JSON.stringify(request)))) throw new Error("Invalid Code Review request.");
    return request;
}

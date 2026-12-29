import type { WorkspaceCodeReviewRequests, WorkspaceCodeReviewResults, WorkspaceCodeReviewOperation } from "@runwield/acp/workspace-contract";

export type DesktopCodeReviewRequests = {
    [Operation in WorkspaceCodeReviewOperation]: Omit<WorkspaceCodeReviewRequests[Operation], "context"> & { projectId: string };
};
export type DesktopCodeReviewClient = {
    [Operation in WorkspaceCodeReviewOperation]: (request: DesktopCodeReviewRequests[Operation]) => Promise<WorkspaceCodeReviewResults[Operation]>;
};
export type CodeReviewAddress = Omit<DesktopCodeReviewRequests["resolveDecision"], "requestId">;
export interface CodeReviewReference extends CodeReviewAddress {
    planId?: string;
    documentRevision?: string;
}

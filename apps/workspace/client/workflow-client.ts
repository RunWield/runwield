import type {
    WorkflowActionIdentity,
    WorkflowActionInput,
    WorkflowPlanIdentity,
    WorkspaceWorkflowActionResult,
    WorkspaceWorkflowProgress,
    WorkspaceWorkflowResolution,
} from "@runwield/acp/workspace-contract";

export interface DesktopWorkflowRequests {
    progress: WorkflowPlanIdentity & { projectId: string };
    act: WorkflowActionInput & { projectId: string };
    resolveAction: WorkflowActionIdentity & { projectId: string };
}

export interface DesktopWorkflowResults {
    progress: WorkspaceWorkflowProgress | { kind: "unsupported" };
    act: WorkspaceWorkflowActionResult;
    resolveAction: WorkspaceWorkflowResolution;
}

export interface DesktopWorkflowClient {
    progress(request: DesktopWorkflowRequests["progress"]): Promise<DesktopWorkflowResults["progress"]>;
    act(request: DesktopWorkflowRequests["act"]): Promise<DesktopWorkflowResults["act"]>;
    resolveAction(request: DesktopWorkflowRequests["resolveAction"]): Promise<DesktopWorkflowResults["resolveAction"]>;
}

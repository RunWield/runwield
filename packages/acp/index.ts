/** ACP connections over caller-supplied byte streams. */
export { connectAcpClient } from "./client.ts";
export type { AcpClientOptions } from "./client.ts";
export { connectAcpServer } from "./server.ts";
export type { AcpTransport } from "./transport.ts";
export type {
    AcpCommandInvocation,
    AcpServerCommandHost,
    AcpServerConnection,
    AcpServerModelHost,
    AcpServerOptions,
    AcpServerRuntime,
} from "./server-host.ts";
export { createAcpInteractionAdapter } from "./interaction-mapper.ts";
export type { AcpCommandCatalog, AcpCommandDefinition } from "./event-mapper.ts";
export type {
    AcpInteractionAdapterOptions,
    AcpInteractionContext,
    AcpBrowserQuestionOptions,
    AcpBrowserQuestionServer,
    AcpReviewInteractionOptions,
    AcpReviewServices,
} from "./interaction-mapper.ts";
export type { AcpModelOption } from "./model-options.ts";

export { WorkspaceProjectConnection } from "./workspace-projects.ts";
export { WorkspacePlanConnection } from "./workspace-plans.ts";
export { listSessionPage, WorkspaceSessionConnection, type WorkspaceSessionCommandHost } from "./workspace-sessions.ts";
export { WorkspaceWorkflowConnection } from "./workspace-workflow.ts";

export { WorkspaceCodeReviewConnection } from "./workspace-code-review.ts";

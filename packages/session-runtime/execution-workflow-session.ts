import type { HostedSession } from "./hosted-session.ts";
import { appendExecutionWorkflowSnapshot } from "./execution-workflow-snapshot.ts";

export function recordExecutionWorkflowSnapshot(session: HostedSession): void {
    const manager = session.getRootSessionManager();
    if (!manager) return;
    if (session.getManagedMetadata()) {
        const capability = session.getManagedOperationCapability();
        if (!capability) throw new Error("managed_operation_required");
        capability.assertLive();
    }
    appendExecutionWorkflowSnapshot(manager, session.getActiveExecutionWorkflow());
}

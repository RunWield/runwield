import type { WorkspaceSessionContinuationService } from "../server/session-continuation.ts";

/** Wait for Workspace to publish a terminal operation status. */
export async function waitForOperationSettlement(service: WorkspaceSessionContinuationService, operationId: string) {
    const settled = Promise.withResolvers<void>();
    const unsubscribe = service.subscribeOperationChanges(operationId, (status) => {
        if (status !== "running" && status !== "accepted") settled.resolve();
    });
    const timeout = setTimeout(() => {
        const snapshot = service.getOperation(operationId);
        settled.reject(new Error(`Operation ${operationId} did not settle: ${JSON.stringify(snapshot)}`));
    }, 60_000);
    try {
        await settled.promise;
        return service.getOperation(operationId);
    } finally {
        clearTimeout(timeout);
        unsubscribe();
    }
}

import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { getHomeDir } from "@runwield/resources/home";
import { loadOwnerPlanProgress, type OwnerPlanProgress } from "../../apps/workspace/server/owner-plan-progress.ts";
import { WorkspaceSessionContinuationService } from "../../apps/workspace/server/session-continuation.ts";
import { withProcessGlobalTestLock } from "../process-global-lock.ts";

type BrowserPlanProgressReader = (planId: string) => Promise<OwnerPlanProgress>;

/** Read browser progress against the same saved Project and live descriptors as the ACP fixture. */
export function withBrowserPlanProgressReader(
    fixtureHome: string,
    projectId: string,
    check: (read: BrowserPlanProgressReader) => Promise<void>,
) {
    return withProcessGlobalTestLock(async () => {
        const home = getHomeDir();
        process.env.HOME = fixtureHome;
        try {
            const store = openOwnerCoordinationStore();
            const service = new WorkspaceSessionContinuationService({ store });
            try {
                await check((planId) => loadOwnerPlanProgress(store, { projectId, planId }, service));
            } finally {
                try {
                    await service.close();
                } finally {
                    store.close();
                }
            }
        } finally {
            process.env.HOME = home;
        }
    });
}

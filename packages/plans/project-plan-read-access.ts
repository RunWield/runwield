import { loadPlanStrict } from "./checkout-plan-read.ts";
import { readManagedPlan } from "./managed-plan-client.ts";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import { currentManagedRetainedExecution } from "./managed-retained-execution.ts";
import { bindProjectPlanStore, checkoutPlanIdentity } from "./project-store-binding.ts";
import { currentRetainedCheckoutSource, hasRetainedCheckoutSource } from "./retained-checkout.ts";

/** Read the active selected Plan and its controller projection without writing either. */
export async function readWorkflowPlanStrict(cwd: string, name: string): ReturnType<typeof loadPlanStrict> {
    if (!managedPlanStoreActive()) return await loadPlanStrict(cwd, name);
    return (await readManagedPlan(cwd, name)) ?? { kind: "not_found", path: name };
}

/** Hold the same admitted owner and retained execution across multiple reads. */
export function bindCheckoutPlanRead(cwd: string) {
    const retained = currentRetainedCheckoutSource();
    const managedAttempt = currentManagedRetainedExecution();
    const identity = retained ? undefined : checkoutPlanIdentity(cwd);
    const run = identity && bindProjectPlanStore(identity.projectId, { admitted: identity });
    return async <Result>(query: (cwd: string) => Promise<Result>): Promise<Result> => {
        if (currentRetainedCheckoutSource() !== retained || currentManagedRetainedExecution() !== managedAttempt)
            throw new Error("Plan read authority changed. Reopen the Project.");
        if (run) return await run(query, "workflow-read");
        if (!hasRetainedCheckoutSource(cwd) && checkoutPlanIdentity(cwd))
            throw new Error("Plan read authority changed. Reopen the Project.");
        return await query(cwd);
    };
}

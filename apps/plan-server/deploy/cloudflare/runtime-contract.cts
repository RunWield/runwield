import type worker from "./worker.ts";
import type { PlanServerDurableObject } from "./worker.ts";

// Check the production bindings without requiring Cloudflare types in the root Bun project.
type CheckState<State extends ConstructorParameters<typeof PlanServerDurableObject>[0]> = State;
type CheckWorker<Worker extends ExportedHandler<NativeBindings>> = Worker;

interface NativeBindings {
    PLAN_SERVER_DO: DurableObjectNamespace;
    ASSETS: Fetcher;
}

export type NativeStateContract = CheckState<DurableObjectState>;
export type NativeWorkerContract = CheckWorker<typeof worker>;

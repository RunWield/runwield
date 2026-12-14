import { AsyncLocalStorage } from "node:async_hooks";
import type { WorkflowWorktreeContext } from "./controller-state.ts";

type WriteScope = {
    revisions: Map<string, number>;
    previousRecovery: Map<string, WorkflowWorktreeContext | undefined>;
    parent?: WriteScope;
};
const writes = new AsyncLocalStorage<WriteScope>();

/** Attribute writes to their transition, including nested lifecycle transitions. */
export function withControllerWriteTracking<T>(run: () => Promise<T>): Promise<T> {
    return writes.run({ revisions: new Map(), previousRecovery: new Map(), parent: writes.getStore() }, run);
}

export function currentControllerWriteTracking() {
    return writes.getStore();
}

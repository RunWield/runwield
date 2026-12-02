import { AsyncLocalStorage } from "node:async_hooks";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { projects } from "@runwield/projects";
import { withManagedRetainedExecution, type RetainedManagedExecution } from "./managed-retained-execution.ts";
import type { ProjectStoreBinding } from "./project-store-wire.ts";
import { withRetainedCheckoutSource } from "./retained-checkout.ts";

export interface ManagedPlanSelection {
    kind: "managed-plan";
    retainedAttemptId?: string;
    binding: ProjectStoreBinding;
    planId: string;
    planName: string;
    revision: string;
}

const selections = new AsyncLocalStorage<ManagedPlanSelection>();

export function currentManagedPlanSelection(): ManagedPlanSelection | undefined {
    return selections.getStore();
}

/** Enter the Plan verified by the managed connection and preserve its original execution when retained. */
export async function withManagedPlanSelection<Result>(
    cwd: string,
    selection: ManagedPlanSelection,
    retained: RetainedManagedExecution | undefined,
    run: () => Promise<Result>,
): Promise<Result> {
    if (!selection.retainedAttemptId) return await selections.run(selection, run);
    if (!retained) throw new Error("Retained execution is unavailable.");
    const { readCheckoutWorktree } = await import("@runwield/project-runtime/retained-worktrees");
    await enterProjectRuntime(cwd);
    const live = await readCheckoutWorktree(cwd, retained.attempt.id);
    if (
        !live ||
        live.planId !== retained.planId ||
        live.path !== retained.attempt.path ||
        live.branch !== retained.attempt.branch ||
        live.baseRef !== retained.attempt.baseRef ||
        live.baseBranch !== retained.attempt.baseBranch ||
        live.baseCommit !== retained.attempt.baseCommit
    )
        throw new Error("Original execution owner changed; no replacement was started.");
    const inspected = projects.checkout.inspect(cwd);
    if (inspected.kind !== "existing") throw new Error("Retained execution Project is unavailable.");
    return await selections.run(selection, () =>
        withManagedRetainedExecution(retained, () => withRetainedCheckoutSource(inspected.identity, run)),
    );
}

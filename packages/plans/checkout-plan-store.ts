import type { PlanId } from "@runwield/plan-storage-format";
import { readActiveProjectPlan } from "./active-plan-catalog.ts";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { withLocalProjectAction } from "./local-plan-owner.ts";
import { bindProjectPlanStoreOperations } from "./project-plan-authoring.ts";
import { checkoutPlanIdentity, planStorePreconditions } from "./project-store-binding.ts";
import { hasRetainedCheckoutSource } from "./retained-checkout.ts";
import type { EditProjectPlanBody, PlanAuthoringInput, ProjectPlanDocument, ProjectPlanStore } from "./store.ts";

/** The Project store with the operations needed by checkout hosts. */
export interface CheckoutPlanStore extends ProjectPlanStore {
    /** Commit prose only if both the observed Plan revision and body hash still match. */
    editBodyWithHash(
        planId: PlanId,
        input: EditProjectPlanBody,
        expectedBodyHash: string,
    ): Promise<ProjectPlanDocument>;
    /** Resolve the exact ID or command name to the Plan whose milestone history is requested. */
    resolveHistoryPlan(reference: string): Promise<PlanId>;
    /** Find the active authored document by name, checking the exact ID when supplied. */
    resolveAuthoredPlan(reference: string, expectedPlanId?: string): Promise<ProjectPlanDocument | undefined>;
    /** Create by name or revise the observed authored Plan, checking the expected identity and revision. */
    author(input: PlanAuthoringInput, expectedPlanId?: string): Promise<ProjectPlanDocument>;
    /** Recheck the active ID and name, then run inside that Plan's admitted workflow. */
    withWorkflow<Result>(planId: PlanId, name: string, operation: (cwd: string) => Promise<Result>): Promise<Result>;
}

/** Bind an existing checkout or its active personal owner without initializing Project state. */
function open(cwd: string): CheckoutPlanStore | undefined {
    const identity = checkoutPlanIdentity(cwd);
    if (!identity) return undefined;
    const { store, run, author, resolveAuthoredPlan, editBodyWithHash, resolveHistoryPlan } =
        bindProjectPlanStoreOperations(identity.projectId, { admitted: identity });
    return {
        ...store,
        editBodyWithHash,
        resolveHistoryPlan,
        author,
        resolveAuthoredPlan,
        withWorkflow: (id, name, operation) =>
            run(async (root) => {
                const planId = planStorePreconditions.requireId(id);
                const current = await readActiveProjectPlan(root, planId);
                if (current.name !== name) throw new Error("The bound Plan identity changed.");
                return await checkoutPlanAccess.withWorkflow(root, name, () => operation(root), planId);
            }),
    };
}

/** Deliberately enter the local Project owner before opening the same store for authoring. */
async function admit(cwd: string): Promise<CheckoutPlanStore> {
    if (hasRetainedCheckoutSource(cwd)) throw new Error("Plan authoring requires the canonical Project owner.");
    return await withLocalProjectAction(cwd, () => {
        const store = open(cwd);
        if (!store) throw new Error("Plan authoring requires an admitted Project.");
        return Promise.resolve(store);
    });
}

/** Plan store entry for hosts that start with a checkout path. */
export const checkoutPlanStore = { open, admit } as const;

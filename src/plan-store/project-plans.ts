import { readActiveProjectPlan } from "@runwield/plans/project-plan-catalog";
import { StalePlanWriteError } from "@runwield/plans/store";

import { plans, type PlanId } from "@runwield/plans";
import type {
    EditProjectPlanBody,
    ProjectPlanDocument,
    ProjectPlanStore,
    PlanAuthoringInput,
} from "@runwield/plans/store";
import { checkoutPlanIdentity } from "@runwield/plans/project-store-binding";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { withLocalProjectAction } from "@runwield/plans/local-plan-owner";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import { bindProjectPlanStoreOperations } from "@runwield/plans/project-plan-authoring";
import { admitManagedPlanCheckout } from "./managed.ts";

export function requirePlanId(planId: string): PlanId {
    if (!plans.identity.isValid(planId)) throw new Error("Plan access requires a durable Plan ID.");
    return planId;
}

export function requireRevision(revision: string): void {
    if (!revision) throw new Error("Plan mutation requires an expected revision.");
}

export function checkRevision(expected: string, actual: string): void {
    if (expected !== actual) throw new StalePlanWriteError(expected, actual);
}

/** Internal review entry point for workflows that still use operational Plan evidence. */
interface CoreProjectPlanStore extends ProjectPlanStore {
    /** Keep the checkout client's body hash and revision together through the canonical write. */
    editBodyWithHash(
        planId: PlanId,
        input: EditProjectPlanBody,
        expectedBodyHash: string,
    ): Promise<ProjectPlanDocument>;
    resolveHistoryPlan(reference: string): Promise<PlanId>;
    resolveAuthoredPlan(reference: string, expectedPlanId?: string): Promise<ProjectPlanDocument | undefined>;
    author(input: PlanAuthoringInput, expectedPlanId?: string): Promise<ProjectPlanDocument>;
    withWorkflow<Result>(planId: PlanId, name: string, run: (cwd: string) => Promise<Result>): Promise<Result>;
}

/** Resolve a host checkout without creating a Project during a passive read. */
export function openPlanStoreForCheckout(cwd: string): CoreProjectPlanStore | undefined {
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
            run(async (cwd) => {
                const planId = requirePlanId(id);
                const current = await readActiveProjectPlan(cwd, planId);
                if (current.name !== name) throw new Error("The bound Plan identity changed.");
                return await checkoutPlanAccess.withWorkflow(cwd, name, () => operation(cwd), planId);
            }),
    };
}

/** A write may admit a fresh checkout using the ordinary Project entry rules. */
export async function admitPlanStoreForCheckout(cwd: string) {
    if (managedPlanStoreActive()) await admitManagedPlanCheckout(cwd);
    return await withLocalProjectAction(cwd, () => {
        const store = openPlanStoreForCheckout(cwd);
        if (!store) throw new Error("Plan authoring requires an admitted Project.");
        return Promise.resolve(store);
    });
}

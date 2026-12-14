import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { inspectLocalHomeStore } from "@runwield/plans/local-plan-owner";
import { seedPlanState, seedPlan } from "./plan-state-fixture.ts";

import { pickControllerState } from "@runwield/plans/controller-state";

/** Arrange authored bytes and historical controller facts in the real store. */
export async function savePlanWithController(...args: Parameters<typeof seedPlan>) {
    const path = await seedPlan(...args);
    const [root, name, , attrs] = args;
    if (inspectLocalHomeStore(root).kind !== "local") return path;
    const saved = await checkoutPlanDocuments.open(root).load(name);
    const state = pickControllerState(attrs || {});
    if (saved && Object.keys(state).length) {
        await seedPlanState(root, name, state, saved.attrs, { expectedRevision: saved.revision });
    }
    return path;
}

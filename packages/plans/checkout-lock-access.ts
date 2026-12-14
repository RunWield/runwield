/** Hold the named Plan, catalog, or ordered workflow resources for a native storage operation. */
export {
    withOrderedTransitionResources,
    withPlanCatalogLock,
    withPlanLock,
    type TransitionResource,
} from "./checkout-locks.ts";

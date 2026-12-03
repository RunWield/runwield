import { managedPersonalStoreActive } from "./managed-project-connection-state.ts";
import { managedRetainedExecutionActive } from "./managed-retained-execution.ts";

export { managedRetainedExecutionActive };

export function managedPlanStoreActive(): boolean {
    return managedPersonalStoreActive() && !managedRetainedExecutionActive();
}

export {
    assertManagedProjectConnection,
    captureManagedProjectPlanAccess,
    managedExecutionRoot,
    managedPersonalStoreActive,
    managedProjectConnectionLifetime,
    managedProjectStoreAccess,
    matchesManagedOwner,
    withCurrentManagedProjectConnection,
    withManagedProjectConnection,
} from "./managed-project-connection-state.ts";

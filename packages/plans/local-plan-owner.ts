import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { remoteProjectOwner } from "@runwield/resources/personal";
import { managedPersonalStoreActive, withManagedProjectConnection } from "./managed-project-connection.ts";
import { bindProjectPlanStore } from "./project-store-binding.ts";
import { hasRetainedCheckoutSource } from "./retained-checkout.ts";

interface LocalHomeStore {
    kind: "local";
    identity: ProjectStoreIdentity;
}
interface EmptyHomeStore {
    kind: "empty";
}
interface ManagedRemoteStore {
    kind: "managed-remote";
}
interface RetainedCheckoutStore {
    kind: "retained-checkout";
}
type HomeStoreInspection = LocalHomeStore | EmptyHomeStore | ManagedRemoteStore | RetainedCheckoutStore;

/** Inspect supported ownership without registering, migrating, repairing or importing a Project. */
export function inspectLocalHomeStore(cwd: string): HomeStoreInspection {
    const homeOwner = projects.home.current();
    if (homeOwner) {
        projects.home.assertStoreIdentity(homeOwner);
        return { kind: "local", identity: homeOwner };
    }
    if (hasRetainedCheckoutSource(cwd)) return { kind: "retained-checkout" };
    if (remoteProjectOwner()?.kind === "managed-remote") return { kind: "managed-remote" };
    const inspected = projects.checkout.inspect(cwd);
    if (inspected.kind === "invalid") throw new Error(inspected.message);
    if (inspected.kind !== "existing") return { kind: "empty" };
    if (inspected.identity.personalOwner.kind !== "execution-account") return { kind: "managed-remote" };
    return { kind: "local", identity: inspected.identity };
}

/** Mutation admission is shared by Project actions that have no selected Plan. */
export async function withLocalProjectAction<T>(cwd: string, action: () => Promise<T>): Promise<T> {
    const before = inspectLocalHomeStore(cwd);
    if (before.kind === "managed-remote" && managedPersonalStoreActive())
        return await withManagedProjectConnection(action);
    if (before.kind === "managed-remote" || before.kind === "retained-checkout") return await action();
    if (!projects.home.current()) await enterProjectRuntime(cwd);
    const admitted = inspectLocalHomeStore(cwd);
    if (admitted.kind !== "local") throw new Error("Project action requires an admitted local owner.");
    return await bindProjectPlanStore(admitted.identity.projectId, { admitted: admitted.identity })(action);
}

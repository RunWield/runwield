import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { bindProjectPlanStore, PlanAccessMismatchError } from "./project-store-binding.ts";
import { currentPackageProject, currentPackageSelection, withPackageProject } from "./project-workflow-scope.ts";
import { hasRetainedCheckoutSource } from "./retained-checkout.ts";

interface LocalHomeStore {
    kind: "local";
    identity: ProjectStoreIdentity;
}
interface EmptyHomeStore {
    kind: "empty";
}
interface RetainedCheckoutStore {
    kind: "retained-checkout";
}
type HomeStoreInspection = LocalHomeStore | EmptyHomeStore | RetainedCheckoutStore;

/** Inspect supported ownership without registering, migrating, repairing or importing a Project. */
export function inspectLocalHomeStore(cwd: string): HomeStoreInspection {
    const homeOwner = projects.home.current();
    if (homeOwner) {
        projects.home.assertStoreIdentity(homeOwner);
        return { kind: "local", identity: homeOwner };
    }
    if (hasRetainedCheckoutSource(cwd)) return { kind: "retained-checkout" };
    const inspected = projects.checkout.inspect(cwd);
    if (inspected.kind === "invalid") throw new Error(inspected.message);
    if (inspected.kind !== "existing") return { kind: "empty" };
    if (!projects.home.canAccessPersonalFiles(inspected.identity))
        throw new Error("Personal Plan Store is unavailable.");
    return { kind: "local", identity: inspected.identity };
}

/** Mutation admission is shared by Project actions that have no selected Plan. */
export async function withLocalProjectAction<T>(cwd: string, action: () => Promise<T>): Promise<T> {
    const before = inspectLocalHomeStore(cwd);
    if (before.kind === "retained-checkout") return await action();
    if (!projects.home.current()) await enterProjectRuntime(cwd);
    const admitted = inspectLocalHomeStore(cwd);
    if (admitted.kind !== "local") throw new Error("Project action requires an admitted local owner.");
    return await bindProjectPlanStore(admitted.identity.projectId, { admitted: admitted.identity })(action);
}

/** Local passive reads have exactly one authority. A missing home never enables checkout discovery. */
export async function readLocalHomeStore<T>(
    cwd: string,
    read: () => Promise<T>,
    empty: () => T | Promise<T>,
): Promise<T> {
    const current = currentPackageProject();
    const store = inspectLocalHomeStore(cwd);
    if (current) {
        if (
            store.kind !== "local" ||
            store.identity.projectId !== current.projectId ||
            store.identity.personalOwner.identity !== current.personalOwner.identity ||
            store.identity.executionAccountHome !== current.executionAccountHome
        )
            throw new PlanAccessMismatchError("Plan read belongs to a different Project or personal owner.");
        if (store.identity.repositoryId !== current.repositoryId) {
            if (currentPackageSelection())
                throw new PlanAccessMismatchError("Selected Plan read belongs to a different repository.");
            return await withPackageProject(cwd, store.identity, read);
        }
        return await read();
    }
    if (store.kind === "empty") return empty();
    if (store.kind !== "local") return await read();
    return await bindProjectPlanStore(store.identity.projectId, { admitted: store.identity })(read, "read");
}

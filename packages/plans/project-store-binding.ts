import { isPlanId, type PlanId } from "@runwield/plan-storage-format";
import {
    parseProjectId,
    projects,
    ProjectRegistrationMissing,
    type ProjectId,
    type ProjectIdentity,
    type ProjectStoreIdentity,
} from "@runwield/projects";
import { currentPackageProject, currentPackageSelection, withPackageProject } from "./project-workflow-scope.ts";
import { hasRetainedCheckoutSource, validatedRetainedCheckoutSource } from "./retained-checkout.ts";
import { PlanAccessMismatchError, StalePlanWriteError } from "./store-errors.ts";
import type { ProjectPlanStoreOptions } from "./store.ts";

/** Preconditions shared by bound store operations and the host lifecycle adapters. */
export const planStorePreconditions = {
    /** Accept only an exact durable Plan ID. */
    requireId(planId: string): PlanId {
        if (!isPlanId(planId)) throw new Error("Plan access requires a durable Plan ID.");
        return planId;
    },

    /** Require the observed revision before a mutation. */
    requireRevision(revision: string): void {
        if (!revision) throw new Error("Plan mutation requires an expected revision.");
    },

    /** Refuse a write or readback when the observed generation changed. */
    checkRevision(expected: string, actual: string): void {
        if (expected !== actual) throw new StalePlanWriteError(expected, actual);
    },
} as const;

type RegistrationMode = "passive-registration" | "default";

export { PlanAccessMismatchError } from "./store-errors.ts";

export function bindProjectPlanStore(
    projectId: ProjectId,
    options: ProjectPlanStoreOptions,
    registration?: RegistrationMode,
) {
    const verify = projectPlanStoreBinding(projectId, options, registration);
    return async <Result>(
        operation: (cwd: string) => Promise<Result>,
        mode: "read" | "write" | "workflow-read" | "retained" = "write",
    ): Promise<Result> => {
        const identity = verify();
        const cwd = projects.home.storeLocation(identity);
        const scope = mode === "workflow-read" || mode === "retained" ? currentPackageProject() : undefined;
        if (scope) {
            if (
                scope.projectId !== identity.projectId ||
                scope.personalOwner.identity !== identity.personalOwner.identity ||
                scope.executionAccountHome !== identity.executionAccountHome
            )
                throw new PlanAccessMismatchError("Plan read belongs to a different Project or personal owner.");
            if (scope.repositoryId === identity.repositoryId) return await operation(cwd);
            if (currentPackageSelection())
                throw new PlanAccessMismatchError("Selected Plan read belongs to a different repository.");
        }
        if (projects.home.isOwner(identity))
            return await projects.home.withOwner(identity, () =>
                withPackageProject(cwd, identity, () => operation(cwd)),
            );
        if (hasRetainedCheckoutSource(cwd)) {
            if (mode === "write") throw new Error("Plan mutation requires the canonical Project owner.");
            return await operation(cwd);
        }
        return await withPackageProject(cwd, identity, () => operation(cwd));
    };
}

/** Inspect at a checkout boundary. Only explicit authoring can admit a new Project. */
export function checkoutPlanIdentity(cwd: string) {
    const owner = projects.home.current();
    if (owner) return owner;
    const inspected = projects.checkout.inspect(cwd);
    if (inspected.kind === "invalid") throw inspected.cause ?? new Error(inspected.message);
    return inspected.kind === "existing" ? inspected.identity : undefined;
}

/** An admitted retained checkout can review its own document without opening the canonical writer. */
export function bindCheckoutPlanLifecycle(cwd: string) {
    const retained = validatedRetainedCheckoutSource(cwd);
    if (retained) return { projectId: retained.projectId, run: bindRetainedCheckoutPlan(cwd, retained) };
    const admitted = checkoutPlanIdentity(cwd);
    if (!admitted) return undefined;
    return { projectId: admitted.projectId, run: bindProjectPlanStore(admitted.projectId, { admitted }) };
}

function bindRetainedCheckoutPlan(cwd: string, retained: ProjectIdentity): ReturnType<typeof bindProjectPlanStore> {
    return async (operation, mode = "write") => {
        if (mode !== "retained") throw new Error("This Plan transition requires the canonical Project owner.");
        if (validatedRetainedCheckoutSource(cwd) !== retained)
            throw new PlanAccessMismatchError("The retained Plan review source changed. Reopen review.");
        projects.launch.verifyAccountHome(retained);
        return await operation(cwd);
    };
}

/** Bind Workflow's passive observations and execution operations to their admitted Plan owner. */
export function bindProjectWorkflowPlans(projectId: ProjectId, options: ProjectPlanStoreOptions) {
    const admitted = options.admitted;
    if (admitted && !projects.home.isOwner(admitted)) {
        const retained = validatedRetainedCheckoutSource(admitted.checkoutRoot);
        if (retained) {
            if (
                retained.projectId !== projectId ||
                admitted.projectId !== projectId ||
                retained.repositoryId !== admitted.repositoryId ||
                retained.checkoutId !== admitted.checkoutId ||
                retained.personalOwner.kind !== admitted.personalOwner.kind ||
                retained.personalOwner.identity !== admitted.personalOwner.identity ||
                retained.executionAccountHome !== admitted.executionAccountHome
            )
                throw new PlanAccessMismatchError("Retained execution belongs to a different Plan owner.");
            return bindRetainedCheckoutPlan(admitted.checkoutRoot, retained);
        }
    }
    return bindProjectPlanStore(projectId, options, "passive-registration");
}

function registeredRoot(projectId: ProjectId, registry: ProjectPlanStoreOptions["registry"], passive: boolean): string {
    if (registry) return projects.registrations.requireActiveRoot(registry, projectId);
    if (passive) return projects.registrations.inspectActiveRoot(projectId);
    const opened = projects.registrations.open();
    try {
        return projects.registrations.requireActiveRoot(opened, projectId);
    } finally {
        opened.close();
    }
}

function checkoutIdentity(projectId: ProjectId, root: string) {
    const inspected = projects.checkout.inspect(root);
    const message = "Plan access requires this Project's admitted checkout.";
    if (inspected.kind === "invalid") throw inspected.cause ?? new Error(inspected.message);
    if (inspected.kind !== "existing") throw new Error(message);
    if (inspected.identity.projectId !== projectId) throw new PlanAccessMismatchError(message);
    return inspected.identity;
}

/** Capture the inputs shared by each Plan owner without admitting a checkout. */
function projectPlanStoreBinding(
    projectId: ProjectId,
    options: ProjectPlanStoreOptions,
    registration: RegistrationMode = "default",
) {
    if (!parseProjectId(projectId)) throw new Error("Invalid Project ID.");
    const admitted = options.admitted && structuredClone(options.admitted);
    if (admitted && admitted.projectId !== projectId)
        throw new PlanAccessMismatchError("Plan access belongs to a different Project.");
    const { registry } = options;

    function verifyLocal(): ProjectStoreIdentity {
        if (admitted) {
            if (!projects.home.canAccessPersonalFiles(admitted)) throw new Error("Personal Plan Store is unavailable.");
            projects.home.assertStoreIdentity(admitted);
            if (projects.home.isOwner(admitted)) return admitted;
        }
        let root = admitted?.checkoutRoot;
        if (!root) {
            try {
                root = registeredRoot(projectId, registry, registration === "passive-registration");
            } catch (error) {
                if (registry || !(error instanceof ProjectRegistrationMissing)) throw error;
                // A canonical Project can exist on the laptop without a laptop checkout or Workspace registration.
                const owner = projects.home.find(projectId);
                if (!owner) throw error;
                return owner;
            }
        }
        const current = checkoutIdentity(projectId, root);
        if (!projects.home.canAccessPersonalFiles(current)) throw new Error("Personal Plan Store is unavailable.");
        if (
            admitted &&
            (current.repositoryId !== admitted.repositoryId ||
                current.checkoutId !== admitted.checkoutId ||
                current.personalOwner.identity !== admitted.personalOwner.identity ||
                current.executionAccountHome !== admitted.executionAccountHome)
        )
            throw new PlanAccessMismatchError("Project Plan authority changed.");
        return current;
    }

    const initial = verifyLocal();
    return () => {
        const current = verifyLocal();
        if (
            current.personalOwner.identity !== initial.personalOwner.identity ||
            current.executionAccountHome !== initial.executionAccountHome
        )
            throw new PlanAccessMismatchError("The Project's Plan owner changed after opening.");
        projects.launch.verifyAccountHome(initial);
        return current;
    };
}

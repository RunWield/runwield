import type { PlanId } from "@runwield/plans";
import { projects, type ProjectIdentity, type ProjectId, type ProjectStoreIdentity } from "@runwield/projects";
import { readWorkflowPlanEvidence, type WorkflowPlanEvidence } from "../../src/plan-store/index.ts";
import { findById } from "../../src/shared/worktree-registry.ts";
import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";

export interface WorkflowLocation {
    cwd: string;
    planName: string;
    planId?: PlanId;
}

export interface WorkflowSource extends Pick<
    WorkflowPlanEvidence,
    "attrs" | "attemptId" | "retainedAttempt" | "deliveredInput" | "readAvailability"
> {
    location: WorkflowLocation;
    registryRoot?: string;
    deliveredAttemptId?: string;
}

export function inspectExecutionCheckout(
    cwd: string,
    projectId: ProjectId,
    owner?: ProjectStoreIdentity,
): ProjectIdentity {
    const checkout = projects.checkout.inspect(cwd);
    if (
        checkout.kind !== "existing" ||
        checkout.identity.projectId !== projectId ||
        (owner &&
            (checkout.identity.personalOwner.kind !== owner.personalOwner.kind ||
                checkout.identity.personalOwner.identity !== owner.personalOwner.identity ||
                checkout.identity.executionAccountHome !== owner.executionAccountHome))
    )
        throw new Error("Execution requires an admitted checkout belonging to this Project and owner.");
    return checkout.identity;
}

export async function readWorkflowSource(cwd: string, planId: PlanId): Promise<WorkflowSource | undefined> {
    const evidence = await readWorkflowPlanEvidence(cwd, planId);
    if (!evidence) return;
    const { name, executionRoot, deliveredInput, ...attempt } = evidence;
    return {
        ...attempt,
        location: { cwd: executionRoot ?? cwd, planName: name, planId },
        registryRoot: executionRoot,
        deliveredAttemptId: deliveredInput?.attemptId,
        deliveredInput,
    };
}

export async function observeWorkflowAttempt(source: WorkflowSource): Promise<WorktreeRegistryEntry | null> {
    if (source.retainedAttempt) return source.retainedAttempt;
    if (!source.registryRoot || !source.attemptId) return null;
    const { planId } = source.location;
    const entry = await findById(source.registryRoot, source.attemptId);
    if (entry && entry.planId !== planId) throw new Error("Recorded execution belongs to a different Plan.");
    return entry?.status === "planning" || entry?.status === "abandoned" ? null : entry;
}

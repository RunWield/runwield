import { randomUUID } from "node:crypto";
import { plans, type PlanId } from "./index.ts";
import {
    collectStorePages,
    executeManagedMutation,
    managedPlanClient,
    mutateManagedPlan,
    readManagedActivePlanDocument,
    readManagedPlan,
} from "./managed-plan-client.ts";
import { withManagedProjectConnection } from "./managed-project-connection.ts";
import { parseCommittedPlanDocument, type ProjectStoreCommand } from "./project-store-wire.ts";
import type { CreateProjectPlan, PlanAuthoringInput, ProjectPlanDocument, ReviseProjectPlan } from "./store.ts";
import { StalePlanWriteError } from "./store-errors.ts";

export async function authorManagedPlan(cwd: string, input: PlanAuthoringInput): Promise<void> {
    const { expectedRevision, ...draft } = input;
    if (expectedRevision === undefined) {
        await mutateManagedPlan(cwd, managedPlanCreation(draft));
        return;
    }
    await withManagedProjectConnection(async () => {
        await managedPlanClient(cwd, true);
        const prior = await readManagedPlan(cwd, input.planName);
        const planId = prior?.attrs.planId;
        if (!planId || !expectedRevision)
            throw new StalePlanWriteError(expectedRevision || "required", prior?.revision || "missing");
        const { planName: _name, ...content } = draft;
        await mutateManagedPlan(cwd, managedPlanRevision(planId, { ...content, expectedRevision }));
    });
}

type ManagedPlanAuthoring = Extract<ProjectStoreCommand, { kind: "create-plan" | "revise-plan" }>;

function managedPlanCreation(input: CreateProjectPlan): ManagedPlanAuthoring {
    return { kind: "create-plan", operationId: randomUUID(), input };
}

function managedPlanRevision(planId: string, { expectedRevision, ...input }: ReviseProjectPlan): ManagedPlanAuthoring {
    return { kind: "revise-plan", operationId: randomUUID(), planId, expectedRevision, input };
}

async function commitManagedPlanDocument(cwd: string, command: ManagedPlanAuthoring): Promise<ProjectPlanDocument> {
    const committed = await executeManagedMutation(cwd, command, async (result, owner, authoringResults) => {
        if (
            !("status" in result) ||
            result.status !== "completed" ||
            !plans.identity.isValid(result.planId) ||
            !result.revision
        )
            throw new Error("Managed authoring did not return a committed Plan revision.");
        const { operationId, planId, revision } = result;
        if (authoringResults) {
            const text = await collectStorePages(async (offset, snapshot) => {
                const { result } = await owner.execute({
                    kind: "read-authoring-result",
                    authoringOperationId: operationId,
                    planId,
                    revision,
                    offset,
                    snapshot,
                });
                if (!("authoringPage" in result)) throw new Error("Missing Plan authoring result.");
                return result.authoringPage;
            });
            if (text !== null) return parseCommittedPlanDocument(text, planId, revision);
        }
        // A legacy creation settles after the live lookup. A legacy revision settles before it.
        return command.kind === "create-plan" ? await readManagedActivePlanDocument(cwd, planId) : planId;
    });
    return typeof committed === "string" ? await readManagedActivePlanDocument(cwd, committed) : committed;
}

export async function createManagedPlanDocument(cwd: string, input: CreateProjectPlan): Promise<ProjectPlanDocument> {
    return await commitManagedPlanDocument(cwd, managedPlanCreation(input));
}

export async function reviseManagedPlanDocument(
    cwd: string,
    planId: PlanId,
    input: ReviseProjectPlan,
): Promise<ProjectPlanDocument> {
    return await commitManagedPlanDocument(cwd, managedPlanRevision(planId, input));
}

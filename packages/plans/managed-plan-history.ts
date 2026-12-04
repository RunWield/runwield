import { randomUUID } from "node:crypto";
import type { PlanId } from "@runwield/plan-storage-format";
import type { PackageDocuments, PlanHistory } from "./history.ts";
import { managedPlanClient, mutateManagedPlan, readPagedStoreText } from "./managed-plan-client.ts";
import { parseHistoryList, parseMilestoneDocuments } from "./project-store/protocol.ts";

async function readHistoryPages(cwd: string, target: { planId: PlanId } | { reference: string }, version?: string) {
    const owner = await managedPlanClient(cwd);
    if (!owner) throw new Error("Plan history requires an admitted Plan.");
    return await readPagedStoreText(owner, (offset, snapshot) =>
        version === undefined
            ? { kind: "list-history", ...target, offset, snapshot }
            : { kind: "show-history", ...target, version, offset, snapshot },
    );
}

export async function resolveManagedHistoryPlan(cwd: string, reference: string): Promise<PlanId> {
    return parseHistoryList(await readHistoryPages(cwd, { reference })).planId;
}

export async function readManagedPlanHistory(cwd: string, planId: PlanId): Promise<PlanHistory> {
    return parseHistoryList(await readHistoryPages(cwd, { planId }), planId);
}

export async function readManagedPlanMilestone(
    cwd: string,
    planId: PlanId,
    version: string,
): Promise<PackageDocuments> {
    return parseMilestoneDocuments(await readHistoryPages(cwd, { planId }, version));
}

export async function restoreManagedPlanMilestone(
    cwd: string,
    planId: PlanId,
    version: string,
    expectedRevision: string,
): Promise<string> {
    const result = await mutateManagedPlan(cwd, {
        kind: "restore-history",
        planId,
        version,
        expectedRevision,
        operationId: randomUUID(),
    });
    if (!result.revision) throw new Error("Managed history restore has no committed revision.");
    return result.revision;
}

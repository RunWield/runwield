import { isUserVerifiedWithoutChanges, PlanStatuses } from "@runwield/plan-lifecycle";
import { openPlanStore, type Plan } from "@runwield/plan-store";
import type { Project } from "@runwield/projects";
import { verifyPublication } from "./publication-receipt.ts";
import type { VerifiedHostValidationResult } from "./host-contract.ts";

/** Read verified delivery and its Work Record from the saved Project. */
export async function readSettledHostCompletion(
    project: Project,
    plan: Plan,
): Promise<VerifiedHostValidationResult | undefined> {
    const { publication, status } = plan.state;
    const userVerified = isUserVerifiedWithoutChanges(plan.state);
    if (!userVerified) {
        if (
            status !== PlanStatuses.VERIFIED ||
            (publication.status !== "published" && publication.status !== "in_place")
        )
            return;
        if (!(await verifyPublication(project, publication).catch(() => false))) return;
    }
    const { workRecords } = openPlanStore(project);
    const records = await workRecords.list();
    const record =
        records.find(({ sourceKey }) => sourceKey === `validation:${plan.id}:${plan.state.executionId}`) ??
        records.find(({ sourceKey }) => sourceKey === `plan:${plan.id}`);
    return {
        kind: "verified",
        planName: plan.name,
        completionMode: userVerified
            ? "user_verified"
            : publication.status === "published"
              ? "publication"
              : "in_place",
        workRecord: record,
    };
}

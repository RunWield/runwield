import { managedPlanClient } from "./managed-plan-client.ts";
import type { PackagePublicationReference } from "./publication-copies.ts";

export async function readManagedPublication(cwd: string, reference: PackagePublicationReference) {
    const result = (
        await (
            await managedPlanClient(cwd, true)
        ).execute({ kind: "read-publication", planId: reference.planId, reference })
    ).result;
    if (!("manifest" in result)) throw new Error("Managed publication input is unavailable.");
    return result.manifest;
}

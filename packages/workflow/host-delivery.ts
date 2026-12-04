import { readPublishedDeliverySources } from "@runwield/plans/published-sources";
import type { PlanFrontMatter } from "@runwield/plans";

import { inspectTargetCommit } from "@runwield/project-runtime/publication-git";
import { hasApplicablePublicationReceipt } from "./publication-receipt.ts";
import type { VerifiedHostValidationResult } from "./host-contract.ts";
import type { PublicationAttempt } from "./publication-format/index.ts";

/** Read a settled publication without preparing artifacts or resuming cleanup. */
export async function readSettledHostPublication(
    projectRoot: string,
    planName: string,
    attrs: PlanFrontMatter | undefined,
    packageInput?: PublicationAttempt["packageInput"],
): Promise<VerifiedHostValidationResult | undefined> {
    const receipt = attrs?.publicationReceipt;
    if (!attrs?.planId || attrs.status !== "verified" || !receipt || !hasApplicablePublicationReceipt(attrs)) return;
    const target = await inspectTargetCommit(projectRoot, receipt.targetBranch, receipt.publishedCommit);
    if (target.kind !== "contained") return;

    const delivered = await readPublishedDeliverySources(projectRoot, {
        artifactCommit: receipt.publishedCommit,
        planName,
        planId: attrs.planId,
        phase: "publication_verified",
        packageInput,
    });
    return {
        kind: "verified",
        planName,
        completionMode: "publication",
        workRecord: delivered.workRecordOwner?.attrs.workRecord,
    };
}

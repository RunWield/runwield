import type { PublicationCopyEvidence } from "@runwield/plans/publication-copies";
import { publicationCopiesForCheckout } from "../../src/plan-store/index.ts";
import { openHostCheckoutWorktrees, requireWorktreePlanId } from "@runwield/project-runtime/retained-worktrees";
import type { PublicationAttempt } from "./publication-attempt.ts";

/** Commit only the repository copies retained by Plans. */
export async function preparePublicationCopies(
    root: string,
    attempt: PublicationAttempt,
): Promise<PublicationCopyEvidence> {
    const copies = publicationCopiesForCheckout(root);
    const materialized = await copies.materialize(attempt);
    if (materialized.kind === "committed") return materialized.evidence;
    const checkout = await openHostCheckoutWorktrees(root);
    const result = await checkout.forAttempt(attempt.attemptId).checkpoint({
        phase: "publication",
        planId: requireWorktreePlanId(attempt.planId),
        mergeTargetRef: attempt.targetHeadAtSeal,
        publicationAttemptId: attempt.attemptId,
        publicationPlanPaths: materialized.paths,
    });
    if (!result.commit) throw new Error("Delivery copies checkpoint did not record a Git commit.");
    const evidence = await publicationCopiesForCheckout(attempt.executionCwd).verifyCandidate(attempt, result.commit);
    if (!evidence) throw new Error("Delivery copies do not match the frozen input.");
    return evidence;
}

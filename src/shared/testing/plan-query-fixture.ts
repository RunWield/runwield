import { commitSequenceReview, type SequenceReviewCommit } from "@runwield/plans/testing/retained-review";
import { publishSequenceReviewHandoff } from "@runwield/session-runtime/host/plan-submission";
import type { HostedSession } from "@runwield/session-runtime/host";
import { checkoutPlanStore } from "@runwield/plans/checkout-plan-store";
import { checkoutPlanArchive, type BulkArchiveOptions } from "@runwield/plans/checkout-archive";
import { plans } from "@runwield/plans";

export async function archivePlansByStatus(cwd: string, status: string, options: BulkArchiveOptions = {}) {
    return await (await checkoutPlanArchive.prepareBulk(cwd, status)).archive(options);
}

type SequenceReviewResult = Awaited<ReturnType<typeof commitSequenceReview>>;

interface SequenceReviewFixtureRequest extends SequenceReviewCommit {
    hostedSession?: HostedSession;
}

/** Observe Session publication after the raw transaction in recovery fixtures. */
export async function applySequenceReviewDecision({
    hostedSession,
    ...request
}: SequenceReviewFixtureRequest): Promise<SequenceReviewResult> {
    const result = await commitSequenceReview(request);
    if (!hostedSession || !request.toolCallId || !result.workflowOutcome) return result;
    const feedback = publishSequenceReviewHandoff(hostedSession, request.toolCallId, result.workflowOutcome);
    return feedback ? { ...result, cancellationReason: "sequence_handoff_failed", feedback } : result;
}

function fixturePlanStore(cwd: string) {
    const store = checkoutPlanStore.open(cwd);
    if (!store) throw new Error("Plan history requires an admitted Plan.");
    return store;
}

export async function listFixturePlanHistory(cwd: string, reference: string) {
    const store = fixturePlanStore(cwd);
    return await store.history.list(await store.resolveHistoryPlan(reference));
}

export async function readFixtureMilestone(cwd: string, reference: string, version: string) {
    const store = fixturePlanStore(cwd);
    return await store.history.read(await store.resolveHistoryPlan(reference), version);
}

export async function restoreFixtureMilestone(cwd: string, planId: string, version: string, expectedRevision: string) {
    if (!plans.identity.isValid(planId)) throw new Error("Plan history requires an admitted Plan.");
    const store = fixturePlanStore(cwd);
    return await store.history.restore(planId, version, expectedRevision);
}

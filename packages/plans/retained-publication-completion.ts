import type { PublicationAttempt } from "@runwield/workflow-publication-format";
import { readControllerRecord, writeControllerState, writeRetainedPublicationCoverage } from "./workflow-controller.ts";
import { StaleControllerWriteError } from "./store-errors.ts";
import type { PublicationObservation, WorkflowControllerState } from "./controller-state.ts";

type ObservationIdentity = Pick<PublicationObservation, "eventId" | "historyEpoch">;
type ObservationSettlement = Omit<PublicationObservation, "attemptId" | "coverage"> & {
    coverage: "complete" | "incomplete";
};

/** Read the receipt for an attempt whose registry entry has already been pruned. */
export async function hasRetainedPublicationReceipt(
    projectRoot: string,
    attempt: PublicationAttempt,
): Promise<boolean> {
    const state = (await readControllerRecord(projectRoot, { planId: attempt.planId, planName: attempt.planName }))
        ?.state;
    return (
        matchesPublicationReceipt(attempt, state) &&
        (!state?.publicationObservation || state.publicationObservation.attemptId === attempt.attemptId)
    );
}

function matchesPublicationReceipt(attempt: PublicationAttempt, state?: WorkflowControllerState): boolean {
    const receipt = state?.publicationReceipt;
    return Boolean(
        receipt &&
        receipt.validatedCommit === attempt.validatedCommit &&
        receipt.publishedCommit === attempt.publishedCommit &&
        receipt.targetBranch === attempt.targetBranch &&
        state?.verifiedAt === attempt.verifiedAt,
    );
}

function samePublicationEvidence(before?: WorkflowControllerState, after?: WorkflowControllerState): boolean {
    return (
        before?.verifiedAt === after?.verifiedAt &&
        before?.publicationObservation?.attemptId === after?.publicationObservation?.attemptId &&
        before?.publicationReceipt?.publishedCommit === after?.publicationReceipt?.publishedCommit &&
        before?.publicationReceipt?.validatedCommit === after?.publicationReceipt?.validatedCommit &&
        before?.publicationReceipt?.targetBranch === after?.publicationReceipt?.targetBranch
    );
}

/** Bind receipt and first observation coverage to an already verified attempt. */
export async function openRetainedPublicationCompletion(projectRoot: string, attempt: PublicationAttempt) {
    const verifiedAt = attempt.verifiedAt;
    if (!verifiedAt) return null;
    const verificationTime = Date.parse(verifiedAt);
    const identity = { planId: attempt.planId, planName: attempt.planName };
    const previous = await readControllerRecord(projectRoot, identity);
    const observation = previous?.state.publicationObservation;
    const sameAttempt = observation?.attemptId === attempt.attemptId;
    return {
        historyEpoch: sameAttempt ? observation.historyEpoch : undefined,
        async retain(pending: ObservationIdentity) {
            for (;;) {
                const current = await readControllerRecord(projectRoot, identity);
                const state = current?.state;
                const latest = state?.publicationObservation;
                const sameAttempt = latest?.attemptId === attempt.attemptId;
                const retainedTime = Date.parse(state?.verifiedAt ?? "");
                const matchesCurrent = (!latest || sameAttempt) && matchesPublicationReceipt(attempt, state);
                const newerAttempt = !sameAttempt && verificationTime > retainedTime;
                const conflictingTie =
                    verificationTime === retainedTime && (state?.publicationReceipt || (latest && !sameAttempt));
                if (
                    retainedTime > verificationTime ||
                    (!matchesCurrent &&
                        !newerAttempt &&
                        (conflictingTie || !samePublicationEvidence(previous?.state, state)))
                ) {
                    return { historyEpoch: undefined, shouldObserve: false };
                }
                const receipt = attempt.publishedCommit
                    ? {
                          validatedCommit: attempt.validatedCommit,
                          publishedCommit: attempt.publishedCommit,
                          targetBranch: attempt.targetBranch,
                      }
                    : null;
                const updatedAt =
                    state?.updatedAt && Date.parse(state.updatedAt) > verificationTime ? state.updatedAt : verifiedAt;
                try {
                    const record = await writeControllerState(
                        projectRoot,
                        identity,
                        {
                            verifiedAt,
                            publicationReceipt: receipt,
                            updatedAt,
                            publicationObservation:
                                sameAttempt && latest.coverage !== "unverified"
                                    ? latest
                                    : {
                                          ...pending,
                                          attemptId: attempt.attemptId,
                                          // An interrupted append leaves incomplete coverage for restart.
                                          coverage: "incomplete",
                                          reason: "recording_unconfirmed",
                                      },
                        },
                        { expectedRevision: current?.revision ?? 0 },
                    );
                    return {
                        historyEpoch: record.state.publicationObservation?.historyEpoch,
                        shouldObserve: !sameAttempt,
                    };
                } catch (error) {
                    if (!(error instanceof StaleControllerWriteError)) throw error;
                }
            }
        },
    };
}

/** Settle coverage only for the current attempt and controller revision, before the caller's deadline. */
export async function settleRetainedPublicationObservation(
    projectRoot: string,
    attempt: PublicationAttempt,
    observation: ObservationSettlement,
    deadline: number,
): Promise<void> {
    const identity = { planId: attempt.planId, planName: attempt.planName };
    const retained = await readControllerRecord(projectRoot, identity);
    if (Date.now() >= deadline || retained?.state.publicationObservation?.attemptId !== attempt.attemptId) return;
    if (retained.state.publicationObservation.coverage === "complete") return;
    await writeRetainedPublicationCoverage(
        projectRoot,
        identity,
        { ...observation, attemptId: attempt.attemptId },
        retained.revision,
        deadline,
    );
}

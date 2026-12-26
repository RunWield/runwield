import { useEffect, useRef, useState } from "react";
import { PlanReviewSurface } from "@runwield/browser-review/react/PlanReviewSurface";
import { RunWieldButton } from "@runwield/design-system/components/react/RunWieldPrimitives";
import type { WorkspacePlanReviewDecision } from "@runwield/acp/workspace-contract";
import type { DesktopPlanClient, PlanReviewAddress, PlanReviewResult } from "../../workspace/client/plan-client.ts";

interface PlanReviewWorkbenchProps {
    plans: DesktopPlanClient;
    address: PlanReviewAddress;
    onReturn(): void;
    onFinish(): void;
    connected: boolean;
}

export function PlanReviewWorkbench({ plans, address, onReturn, onFinish, connected }: PlanReviewWorkbenchProps) {
    const [snapshot, setSnapshot] = useState<PlanReviewResult | null>(null);
    const [error, setError] = useState("");
    const [loading, setLoading] = useState(false);
    const [refreshEpoch, setRefreshEpoch] = useState(0);
    const round = useRef<AbortController | null>(null);
    const reviewWindow = useRef<HTMLElement | null>(null);
    useEffect(() => {
        const previous = document.activeElement;
        reviewWindow.current?.focus();
        return () => {
            round.current?.abort();
            if (previous instanceof HTMLElement) requestAnimationFrame(() => previous.focus());
        };
    }, []);
    useEffect(() => {
        let active = true;
        setLoading(true);
        void plans.readReview(address).then((result) => {
            if (active) setSnapshot(result);
        }).catch((error: Error) => {
            if (active) setError(error.message);
        }).finally(() => {
            if (active) setLoading(false);
        });
        return () => { active = false; };
    }, [address]);
    async function refresh() {
        setError("");
        setLoading(true);
        try {
            const next = await plans.refreshReview(snapshot ? pickAddress(snapshot) : address);
            setSnapshot(next);
            if (next.stateRevision !== snapshot?.stateRevision) setRefreshEpoch((prior) => prior + 1);
        } catch (error) {
            setError(error instanceof Error ? error.message : "Review could not be refreshed.");
        } finally {
            setLoading(false);
        }
    }
    return <section ref={reviewWindow} className="desktop-plan-review" aria-label="Plan Review window" tabIndex={-1}>
        <header className="desktop-plan-review-actions">
            <RunWieldButton onClick={onReturn}>Back</RunWieldButton>
            <RunWieldButton disabled={loading || !connected} onClick={() => void refresh()}>Refresh Review</RunWieldButton>
            {!connected && <span role="status">Runtime interrupted. Unsent review edits were kept.</span>}
            {loading && <span role="status">Reading Plan review…</span>}
            {error && <span role="alert">{error}</span>}
        </header>
        {snapshot && <PlanReviewSurface key={`${snapshot.operationId}:${refreshEpoch}`} payload={{
            ...snapshot.review,
            mode: "workspace",
            plan: snapshot.review.plan || "",
            documentRevision: snapshot.review.documentRevision,
            runwieldSessionId: snapshot.sessionId,
            interactionId: snapshot.interactionId,
            draftKey: `desktop:${snapshot.projectId}:${snapshot.planId}`,
            reviewContext: {
                planLabel: snapshot.review.planName,
                actingSession: snapshot.sessionId,
                live: true,
            },
            desktopReview: {
                finish: onFinish,
                readResource: (memberId: string, path: string, resourceKind?: "image") => plans.readReviewResource({
                    ...pickAddress(snapshot), memberId, path, resourceKind, stateRevision: snapshot.stateRevision,
                    documentRevision: snapshot.review.documentRevision,
                }),
                submit: async (input: WorkspacePlanReviewDecision, memberId: string) => {
                    if (!connected) throw new Error("The runtime is disconnected. The review was not sent.");
                    const { approved, approvalAction, feedback, plan, deviationReason, conversationTurn } = input;
                    const documents = input.documents?.map(({ planId, plan, feedback }) => ({ planId, plan, feedback }));
                    const exact = pickAddress(snapshot);
                    const requestId = crypto.randomUUID();
                    let result;
                    try {
                        result = await plans.decideReview({ ...exact, requestId, memberId,
                            stateRevision: snapshot.stateRevision, documentRevision: snapshot.review.documentRevision || "",
                            decision: { approved, approvalAction, feedback, plan, deviationReason, conversationTurn, documents },
                        });
                    } catch (error) {
                        const resolved = await plans.resolveDecision({ ...exact, requestId });
                        if (resolved.status === "no_receipt") throw error;
                        result = resolved;
                    }
                    if (!conversationTurn || result.status !== "accepted") return result;
                    const follow = new AbortController();
                    round.current?.abort();
                    round.current = follow;
                    for (let attempt = 0; attempt < 240 && !follow.signal.aborted; attempt++) {
                        try {
                            const next = await plans.refreshReview({ ...exact, afterRequestId: requestId });
                            if (!follow.signal.aborted) setSnapshot(next);
                            return { ...result, next };
                        } catch (error) {
                            if (!(error instanceof Error && error.message.includes("Waiting for the next Plan review."))) throw error;
                        }
                        await new Promise((resolve) => setTimeout(resolve, 750));
                    }
                    throw new Error("The discussion was sent. Open the Session to see its result.");
                },
            },
        }} />}
    </section>;
}

function pickAddress({ projectId, planId, sessionId, operationId, interactionId }: PlanReviewAddress) {
    return { projectId, planId, sessionId, operationId, interactionId };
}

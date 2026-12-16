import { ok as assert } from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { loadPlanActionEvidence } from "@runwield/workflow/plan-actions";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { type ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { getRemoteSessionOwner } from "@runwield/session-runtime/persistence/file-store";
import {
    recordPendingSegmentContinuation,
    recordNormalizedWorkflowContext,
    recordTutorialContext,
    appendExecutionWorkflowSnapshot,
} from "@runwield/session-runtime/transcript";
import { parseRemoteSessionTranscript } from "@runwield/session-runtime/persistence/jsonl";
import { type RuntimeFixture } from "./remote-runtime-test-fixture.ts";
import { deliveryStore } from "./remote-runtime-workflows-fixture.ts";

export const savedExecutionFeedback = "Keep the approved offline behavior.";

/** Trusted laptop producer. These records never pass through the remote process or its save Worker. */
export async function seedLaptopRecords(
    f: RuntimeFixture,
    id: string,
    purpose: "planning" | "execution" = "planning",
    tutorialPlanId?: string | null,
    planId = "laptop-only-plan",
    executionClassification?: "QUICK_FIX" | "PLANNED_CHANGE",
    savedExecutionWorkflow?: ActiveExecutionWorkflow,
) {
    const operation = await f.control.begin(id);
    const owner = getRemoteSessionOwner(operation);
    let sequence = 0;
    const hydrated = owner.handle({ operation, sequence: sequence++, kind: "hydrate", contents: "" });
    const manager = SessionManager.inMemory(
        f.remoteProject,
        undefined,
        parseRemoteSessionTranscript(hydrated.contents),
    );
    const segment = f.store.getCurrentSessionSegment(id)!;
    // Deliberately use a different property order from normalizePlanAssociation.
    const association = {
        purpose,
        planName: "laptop-only",
        recordedAt: "2026-01-01T00:00:00.000Z",
        segmentKind: segment.kind,
        segmentId: segment.segmentId,
        planId,
    };
    const previous = manager.getEntries().length;
    manager.appendCustomEntry("runwield.plan_association", association);
    recordNormalizedWorkflowContext(manager, {
        planId,
        planName: "laptop-only",
        status: "implemented",
    });
    recordTutorialContext(manager, {
        version: 1,
        guidanceEnabled: true,
        shownExplanationIds: ["laptop-saved"],
        recapShown: true,
        planId: tutorialPlanId === undefined ? planId : tutorialPlanId,
    });
    if (savedExecutionWorkflow) appendExecutionWorkflowSnapshot(manager, savedExecutionWorkflow);
    if (purpose === "execution" && executionClassification) {
        const { plans } = deliveryStore(f);
        const writer = await plans.lock(planId, "fixture");
        const plan = await plans.start(writer, undefined, { mode: "non_git_in_place" });
        await plans.advance(writer, { type: "implement" });
        await plans.unlock(writer);
        const activeWorkflow: ActiveExecutionWorkflow = {
            planName: "laptop-only",
            executionAgent: "engineer",
            executionStarted: true,
            executionId: plan.state.executionId,
            projectRoot: f.remoteProject,
            executionCwd: f.remoteProject,
            executionMode: "non_git_in_place",
            triageMeta: {
                planId,
                status: "implemented",
                classification: executionClassification,
                complexity: "LOW",
            },
        };
        const prepared = await loadPlanActionEvidence(f.remoteProject, planId);
        assert(prepared.kind === "success");
        appendExecutionWorkflowSnapshot(manager, activeWorkflow);
        recordPendingSegmentContinuation(
            manager,
            workflowSegmentHandoffs.prepareExecution({
                runwieldSessionId: id,
                planId,
                planName: "laptop-only",
                approvedRevision: prepared.evidence.revision,
                approvedStatus: prepared.evidence.status,
                approvedMarkdown: "# Prepared remote execution\n",
                approvalFeedback: savedExecutionFeedback,
                preparedEvidence: prepared.evidence,
                activeWorkflow,
                executionOwner: "plan-engineer",
                collaborationStyle: "autonomous",
                collaborationRecommendation: "autonomous",
            }),
        );
    }
    for (const entry of manager.getEntries().slice(previous)) {
        owner.handle({ operation, sequence: sequence++, kind: "append", contents: JSON.stringify(entry) + "\n" });
    }
    owner.handle({ operation, sequence: sequence++, kind: "plan-association", contents: JSON.stringify(association) });
    owner.handle({
        operation,
        sequence: sequence++,
        kind: "plan-review",
        contents: JSON.stringify({
            planId,
            planName: "laptop-only",
            planningAgentName: "remote-runtime",
        }),
    });
    await f.control.checkpoint(operation);
}

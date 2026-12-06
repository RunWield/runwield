import { getCwd } from "../../constants.ts";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../testing/assertions.ts";
import { type PlanExecutionPolicy, parsePlanFrontMatter, resolvePlanExecutionPolicy } from "@runwield/plans/format";
import { HostedSession } from "@runwield/session-runtime/host";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { decidePostExecution, executionRoles, type PostExecutionOptions } from "@runwield/workflow/decisions";
import { buildPairPausedMessage } from "@runwield/workflow/prompts";

test("Plan metadata normalizes explicit pair execution ownership", () => {
    const parsed = parsePlanFrontMatter(`---
classification: FEATURE
executionAgent: frontend-engineer
collaborationRecommendation: pair
---
# UI
`);
    assertEquals(parsed.attrs.executionAgent, "frontend-engineer");
    assertEquals(parsed.attrs.collaborationRecommendation, "pair");
    assertEquals(resolvePlanExecutionPolicy(parsed.attrs), {
        ok: true,
        policy: {
            executionAgent: "frontend-engineer",
            collaborationRecommendation: "pair",
            source: "canonical",
        },
    });
    assertEquals(executionRoles.planPolicyOwner(parsed.attrs), "frontend-engineer");
});

test("legacy frontend true resolves to autonomous Frontend Engineer", () => {
    const parsed = parsePlanFrontMatter(`---
classification: FEATURE
frontend: true
---
# Legacy UI
`);
    assertEquals(resolvePlanExecutionPolicy(parsed.attrs), {
        ok: true,
        policy: {
            executionAgent: "frontend-engineer",
            collaborationRecommendation: "autonomous",
            source: "legacy_frontend",
        },
    });
    assertEquals(executionRoles.planPolicyOwner(parsed.attrs), "frontend-engineer");
});

test("missing and frontend false ownership resolve to Engineer", () => {
    assertEquals(executionRoles.planPolicyOwner({}), "engineer");
    assertEquals(executionRoles.planPolicyOwner({ frontend: false }), "engineer");
});

test("an Epic without execution policy retains the Engineer fallback for Workflow bookkeeping", () => {
    assertEquals(executionRoles.planPolicyOwner({ classification: "PROJECT" }), "engineer");
});

test("post-execution decisions keep Pair pauses out of validation", () => {
    const options: PostExecutionOptions = {
        planName: "visual-plan",
        triageMeta: { classification: "PLANNED_CHANGE" },
        executionAgentName: "frontend-engineer",
    };

    assertEquals(
        decidePostExecution(
            { repairRequired: false, executionComplete: false, paused: true, pauseReason: "stop" },
            options,
        ),
        {
            kind: "stay_with_agent",
            payload: {
                agentName: "frontend-engineer",
                reason: "execution_paused",
                pauseReason: "stop",
                error: undefined,
            },
        },
    );
    assertEquals(
        decidePostExecution({ repairRequired: false, executionComplete: false, canceled: true }, options).payload
            .reason,
        "execution_canceled",
    );
    assertEquals(
        decidePostExecution(
            {
                repairRequired: false,
                executionComplete: false,
                checkpointPending: true,
                checkpointId: "checkpoint-1",
            },
            options,
        ),
        {
            kind: "stay_with_agent",
            payload: {
                agentName: "frontend-engineer",
                reason: "pair_checkpoint_pending",
                checkpointId: "checkpoint-1",
            },
        },
    );
});

test("deliberate Pair resume preserves execution attempt timestamp", () => {
    const session = new HostedSession({ id: "pair-timestamp-resume", cwd: getCwd() });
    session.setActiveExecutionWorkflow({
        planName: "visual-plan",
        triageMeta: { classification: "PLANNED_CHANGE" },
        executionAgent: "frontend-engineer",
        executionStarted: true,
        executionAttemptStartedAtMs: 12345,
        collaborationStyle: "pair",
        pairCheckpointCount: 1,
        pairPauseReason: "stop",
        pairStopRequested: true,
    });

    // The workflow was just installed above; retain the original JavaScript fixture without a runtime guard.
    const resumed: ActiveExecutionWorkflow = { ...session.getActiveExecutionWorkflow()! };
    delete resumed.pairPauseReason;
    delete resumed.pairStopRequested;
    session.setActiveExecutionWorkflow(resumed);

    assertEquals(session.getActiveExecutionWorkflow()?.executionAttemptStartedAtMs, 12345);
    assertEquals(session.getActiveExecutionWorkflow()?.pairPauseReason, undefined);
    assertEquals(session.getActiveExecutionWorkflow()?.pairCheckpointCount, 1);
});

test("Workflow selects Pair only for canonical Pair policy with a capable host", () => {
    const policy: PlanExecutionPolicy = {
        executionAgent: "engineer",
        collaborationRecommendation: "pair",
        source: "canonical",
    };

    assertEquals(executionRoles.collaboration(policy, true), {
        style: "pair",
        recommendation: "pair",
        pairCapable: true,
        resolutionReason: "canonical_pair_capable",
    });
    assertEquals(executionRoles.collaboration(policy, false), {
        style: "autonomous",
        recommendation: "pair",
        pairCapable: false,
        resolutionReason: "canonical_pair_unavailable",
    });
    assertEquals(executionRoles.collaboration({ ...policy, collaborationRecommendation: "autonomous" }, true), {
        style: "autonomous",
        recommendation: "autonomous",
        pairCapable: true,
        resolutionReason: "canonical_autonomous",
    });
    assertEquals(executionRoles.collaboration({ ...policy, source: "legacy_frontend" }, true), {
        style: "autonomous",
        recommendation: "pair",
        pairCapable: true,
        resolutionReason: "legacy_autonomous",
    });
});

test("Pair pause copy names the runtime Agent behind each Plan owner", () => {
    assertStringIncludes(buildPairPausedMessage("stop", getCwd(), "engineer"), "Plan Engineer stopped Pair Execution");
    assertStringIncludes(
        buildPairPausedMessage("stop", getCwd(), "frontend-engineer"),
        "Frontend Engineer stopped Pair Execution",
    );
    // A pre-split caller can still pass the runtime name straight through.
    assertStringIncludes(
        buildPairPausedMessage("canceled", getCwd(), "plan-engineer"),
        "Plan Engineer paused Pair Execution",
    );
});

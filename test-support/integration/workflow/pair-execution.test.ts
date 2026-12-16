import { getCwd } from "@runwield/resources/home";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planTriage } from "@runwield/workflow/state";
import { HostedSession } from "@runwield/session-runtime/host";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { decidePostExecution, executionRoles, type PostExecutionOptions } from "@runwield/workflow/decisions";
import { buildPairPausedMessage } from "@runwield/workflow/prompts";

test("saved Plan metadata retains explicit Pair execution ownership", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "runwield-pair-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({
        name: "ui",
        body: "# UI",
        initialSettings: { executionAgent: "frontend-engineer", collaborationRecommendation: "pair" },
    });
    await plans.approve(plan.id, approvalHash(plan.body));
    const triage = planTriage(await openPlanStore(project).plans.get(plan.id));
    assertEquals(triage.executionAgent, "frontend-engineer");
    assertEquals(triage.collaborationRecommendation, "pair");
    assertEquals(executionRoles.planPolicyOwner(triage), "frontend-engineer");
});

test("a Plan without a recorded execution owner defaults to Engineer", () => {
    assertEquals(executionRoles.planPolicyOwner({}), "engineer");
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
    const policy: Parameters<typeof executionRoles.collaboration>[0] = {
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
    assertEquals(executionRoles.collaboration({ ...policy, source: "legacy" }, true), {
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

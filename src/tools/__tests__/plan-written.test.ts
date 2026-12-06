import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import type { SharedPlanReviewDecision } from "@runwield/plans/lifecycle";
import { legacyPlanFixturePath } from "../../shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../shared/testing/retained-plan-fixture.ts";
import { defineCommittedGitFixture, git } from "../../shared/git-test-fixture.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { match as assertMatch, strictEqual } from "node:assert/strict";
import { assertEquals, assertExists, assertStringIncludes } from "../../testing/assertions.ts";
import {
    HostedSession,
    emitHostedSessionRuntimeEvent,
    type SessionRuntimeEventSink,
} from "@runwield/session-runtime/host";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import { SESSION_COMPLETE_GUIDANCE } from "@runwield/session-runtime/plan-review-recovery";
import { createPlanWrittenTool, type PlanWrittenToolResult } from "@runwield/session-runtime/host/plan-submission";
import type { TriageMeta } from "@runwield/workflow/state";
import { applySharedPlanReviewDecision } from "@runwield/plans/testing/retained-review";

import { addEntry as addRegistryEntry } from "@runwield/project-runtime/test-fixtures";
import { join } from "node:path";
import { type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
    type ReviewConversation,
    type RuntimeInteractionRequest,
    type RuntimeInteractionResponse,
} from "@runwield/session-runtime/interactions";
import type { PlanApprovalAction } from "@runwield/plans/lifecycle";

type InteractionMetadata = NonNullable<RuntimeInteractionResponse["_meta"]>;

type ScriptedReviewMetadata = InteractionMetadata & SharedPlanReviewDecision;

interface ScriptedReviewResponse extends RuntimeInteractionResponse {
    _meta?: ScriptedReviewMetadata;
}

interface HarnessOptions extends Pick<TriageMeta, "classification" | "workKind" | "parentPlan"> {
    reviewResponse?: ScriptedReviewResponse;
    reviewResponses?: ScriptedReviewResponse[];
    retryResponse?: RuntimeInteractionResponse;
    approvalAction?: PlanApprovalAction;
    exists?: boolean;
    cwd?: string;
}

interface ReviewSurface {
    url: string;
}

interface HarnessReviewMetadata {
    cwd?: string;
    planName?: string;
    onSurfaceReady?: (surface: ReviewSurface) => void;
}

type RecordedEvent = Parameters<SessionRuntimeEventSink["emit"]>[0];

interface RecordedPlanVersion {
    plan: string;
}

interface RecordedReviewMetadata extends HarnessReviewMetadata {
    agentLabel?: string;
    reviewConversation?: ReviewConversation;
    planId?: string;
    planPath?: string;
    expectedRevision?: string;
    expectedStatus?: string;
    previousPlan?: string;
    planVersions?: RecordedPlanVersion[];
}

function recordedReviewMetadata(request: RuntimeInteractionRequest): RecordedReviewMetadata {
    assertExists(request._meta);
    return request._meta as RecordedReviewMetadata;
}

/**
 * @param {Object} options
 * @param {"PROJECT" | "PLANNED_CHANGE"} [options.classification]
 * @param {"BUG_FIX" | "FEATURE" | "REFACTOR" | "MAINTENANCE" | "DOCUMENTATION"} [options.workKind]
 * @param {any} [options.reviewResponse]
 * @param {any[]} [options.reviewResponses]
 * @param {any} [options.retryResponse]
 * @param {"run" | "decompose" | "later"} [options.approvalAction]
 * @param {string} [options.parentPlan]
 * @param {boolean} [options.exists]
 * @param {string} [options.cwd]
 */
async function makeHarness(options: HarnessOptions = {}) {
    const events: RecordedEvent[] = [];
    const interactionRequests: RuntimeInteractionRequest[] = [];
    const reviewResponses = [...(options.reviewResponses || [])];
    const cwd = options.cwd || (await fsMkdtemp(join(tmpdir(), "portable-fixture-")));
    await fsMkdir(`${cwd}/docs/plans`, { recursive: true });
    if (options.exists !== false) {
        // `approved` because that is where a Plan actually is when this tool records
        // readiness: the review has already run. Starting at `draft` only worked while
        // the lifecycle was faked — the real transition refuses `readiness_passed` from
        // anywhere but `approved`, which is the guarantee this tool depends on.
        //
        // Both Plans exist because tests drive the tool at either name, and the real
        // lifecycle writes the Plan it is named for rather than a recorded call.
        for (const name of ["runtime-boundary", "runtime-epic"]) {
            await fsWriteFile(
                `${cwd}/docs/plans/${name}.md`,
                `---
classification: ${options.classification || "PLANNED_CHANGE"}
status: approved
${options.parentPlan ? `parentPlan: ${options.parentPlan}\n` : ""}---
# ${name}
`,
            );
        }
    }
    const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd });
    hostedSession.setEventSink({ emit: (event: RecordedEvent) => events.push(event) });
    hostedSession.setInteractionAdapter({
        requestInteraction: (request) => {
            interactionRequests.push(request);
            if (request.type === "approval") {
                return Promise.resolve(options.retryResponse || { outcome: "canceled", value: false });
            }
            const meta = request._meta as HarnessReviewMetadata | undefined;
            const onSurfaceReady = meta?.onSurfaceReady;
            onSurfaceReady?.({ url: "http://127.0.0.1:4567/review/plan?token=test" });
            // The reviewed revision has to be the Plan's real one: the transition
            // rejects a stale revision, so a made-up string would fail the write.
            const reviewedName = meta?.planName || "runtime-boundary";
            const reviewedCwd = meta?.cwd || cwd;
            return checkoutPlanDocuments
                .open(reviewedCwd)
                .load(reviewedName)
                .then(async (plan) => {
                    const revision = plan?.revision;
                    const scripted = reviewResponses.shift() || options.reviewResponse;
                    if (scripted) {
                        if (scripted._meta?.approved && plan?.attrs.status === "draft") {
                            const accepted = await applySharedPlanReviewDecision({
                                cwd: reviewedCwd,
                                planName: reviewedName,
                                planPath: plan.path,
                                planWithFrontMatter: plan.markdown,
                                planRevision: plan.revision,
                                originalAttrs: plan.attrs,
                                trustedClassification: plan.attrs.classification,
                                decision: scripted._meta,
                            });
                            return { ...scripted, _meta: { ...scripted._meta, ...accepted } };
                        }
                        return scripted._meta ? { ...scripted, _meta: { revision, ...scripted._meta } } : scripted;
                    }
                    return {
                        outcome: "accepted",
                        _meta: {
                            approved: true,
                            revision,
                            approvalAction:
                                options.approvalAction || (options.classification === "PROJECT" ? "decompose" : "run"),
                        },
                    };
                });
        },
    });
    const tool = createPlanWrittenTool({
        hostedSession,
        agentName: options.classification === "PROJECT" ? "architect" : "planner",
        triageMeta: {
            classification: options.classification || "PLANNED_CHANGE",
            ...(options.workKind ? { workKind: options.workKind } : {}),
            complexity: "MEDIUM",
            ...(options.parentPlan ? { parentPlan: options.parentPlan } : {}),
            summary: "Plan the boundary",
            affectedPaths: ["src/shared/session/session-runtime.ts"],
        },
    });
    /** Read the Plan the tool actually wrote. */
    const readPlan = (name = "runtime-boundary") => checkoutPlanDocuments.open(cwd).load(name);
    return { tool, hostedSession, events, interactionRequests, readPlan, cwd };
}

let nextToolCallSequence = 0;

type PlanWrittenTool = ToolDefinition<
    ReturnType<typeof createPlanWrittenTool>["parameters"],
    PlanWrittenToolResult["details"]
>;

type ExecuteParameters = Parameters<PlanWrittenTool["execute"]>;

type PlanWrittenUpdate = NonNullable<ExecuteParameters[3]>;

function toolText(result: PlanWrittenToolResult): string {
    const content = result.content[0];
    strictEqual(content.type, "text");
    return content.text;
}

/**
 * @param {Awaited<ReturnType<typeof makeHarness>>["tool"]} tool
 * @param {string} [planName]
 * @param {(result: any) => void} [onUpdate]
 */
function execute(
    tool: PlanWrittenTool,
    planName: string = "runtime-boundary",
    onUpdate: PlanWrittenUpdate = () => {},
    params: Partial<ExecuteParameters[1]> = {},
) {
    nextToolCallSequence += 1;
    return tool.execute(
        `call-${nextToolCallSequence}`,
        {
            planName,
            ...params,
        },
        new AbortController().signal,
        onUpdate,
        {} as ExecuteParameters[4],
    );
}

test("plan_written validates the declared plan before requesting review", async () => {
    const { cwd, tool } = await makeHarness({ exists: false });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);
        assertMatch(toolText(result), /not found/);
        assertEquals(result.terminate, undefined);
    });
});

test("plan_written ignores legacy plans/ files and requires docs/plans/", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    await withRetainedPlanFixture(cwd, async () => {
        try {
            await fsMkdir(`${cwd}/plans`, { recursive: true });
            await fsWriteFile(`${cwd}/plans/runtime-boundary.md`, "# Legacy only\n");
            const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd });
            hostedSession.setInteractionAdapter({
                requestInteraction: () => {
                    throw new Error("legacy-only Plan must fail before review");
                },
            });
            const tool = createPlanWrittenTool({
                hostedSession,
                triageMeta: { classification: "PLANNED_CHANGE", complexity: "MEDIUM" },
            });

            const legacyResult = await execute(tool, "runtime-boundary");
            assertStringIncludes(toolText(legacyResult), "runtime-boundary not found");

            await fsMkdir(`${cwd}/docs/plans`, { recursive: true });
            await fsWriteFile(
                `${cwd}/docs/plans/runtime-boundary.md`,
                `---\nclassification: PLANNED_CHANGE\nstatus: approved\n---\n# Current\n`,
            );
            hostedSession.setInteractionAdapter({
                requestInteraction: async () => ({
                    outcome: "accepted",
                    _meta: {
                        approved: true,
                        approvalAction: "run",
                        revision: (await checkoutPlanDocuments.open(cwd).load("runtime-boundary"))?.revision,
                    },
                }),
            });
            const currentResult = await execute(tool, "docs/plans/runtime-boundary.md");
            assertEquals(currentResult.details?.outcome, "approved_execute");
        } finally {
            await fsRm(cwd, { recursive: true }).catch(() => {});
        }
    });
});

test("plan_written streams declared plan details into the active tool block", async () => {
    const { cwd, tool, events } = await makeHarness();
    await withRetainedPlanFixture(cwd, async () => {
        const updates: Parameters<PlanWrittenUpdate>[0][] = [];
        await execute(tool, "runtime-boundary", (result) => updates.push(result));

        assertEquals(updates.length >= 2, true);
        const firstText = toolText(updates[0]);
        assertMatch(firstText, /Plan name: runtime-boundary/);
        assertMatch(firstText, /Status: Opening browser review UI\./);
        const readyText = toolText(updates[1]);
        assertStringIncludes(readyText, "Plan name: runtime-boundary");
        assertStringIncludes(
            readyText,
            "Review Plan: \x1b]8;;http://127.0.0.1:4567/review/plan?token=test\x07http://127.0.0.1:4567/review/plan?token=test\x1b]8;;\x07",
        );
        assertEquals(updates[1].details?.reviewUrl, "http://127.0.0.1:4567/review/plan?token=test");
        const lastUpdate = updates.at(-1);
        assertExists(lastUpdate);
        const finalUpdateText = toolText(lastUpdate);
        assertEquals(finalUpdateText.includes("\x1b]8;;"), false);
        assertEquals(finalUpdateText.includes("Review Plan:"), false);
        assertEquals(updates[0].details?.planName, "runtime-boundary");
        assertEquals(updates[0].details?.planFileUrl?.startsWith("file://"), true);
        assertEquals(
            events.some(
                (event) =>
                    event.type === RuntimeEventTypes.SYSTEM_STATUS &&
                    String(("message" in event && event.message) || "").includes("Plan name: runtime-boundary"),
            ),
            false,
        );
    });
});

test("plan_written identifies Architect conversations and stops capture after final review", async () => {
    const { cwd, tool, hostedSession, interactionRequests } = await makeHarness({ classification: "PROJECT" });
    await withRetainedPlanFixture(cwd, async () => {
        await execute(tool, "runtime-epic");

        const meta = recordedReviewMetadata(interactionRequests[0]);
        assertExists(meta.reviewConversation);
        assertEquals(meta.agentLabel, "Architect");
        assertEquals(typeof meta.reviewConversation.id, "string");
        assertEquals(meta.reviewConversation.agentLabel, "Architect");
        assertEquals(meta.reviewConversation.revision, 0);
        emitHostedSessionRuntimeEvent(hostedSession, {
            type: RuntimeEventTypes.ASSISTANT_TEXT_DELTA,
            delta: "I revised the architecture boundary.",
            messageId: "architect-message",
            agentName: "Architect",
            messageKind: "assistant",
        });
        assertEquals(meta.reviewConversation.events, []);
    });
});

test("plan_written rejects invalid loaded Plan policy before review or readiness", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    await withRetainedPlanFixture(cwd, async () => {
        try {
            await fsMkdir(`${cwd}/docs/plans`, { recursive: true });
            await fsWriteFile(
                `${cwd}/docs/plans/runtime-boundary.md`,
                `---
classification: FEATURE
executionAgent: engineer
collaborationRecommendation: sometimes
---
# Invalid
`,
            );
            let reviewRequested = false;
            const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd });
            hostedSession.setInteractionAdapter({
                requestInteraction: () => {
                    reviewRequested = true;
                    return Promise.resolve({ outcome: "accepted", _meta: { approved: true } });
                },
            });
            const tool = createPlanWrittenTool({
                hostedSession,
                agentName: "planner",
                triageMeta: { classification: "PLANNED_CHANGE", complexity: "MEDIUM" },
            });

            const result = await execute(tool);

            assertEquals(result.details?.outcome, "repair_required");
            assertEquals(result.details?.reason, "invalid_collaboration_recommendation");
            assertEquals(reviewRequested, false);
            // Rejected before review, so nothing may have advanced the Plan.
            assertEquals((await checkoutPlanDocuments.open(cwd).load("runtime-boundary"))?.attrs.status, "draft");
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("plan_written persists declared execution policy to front matter before review", async () => {
    const { cwd, tool, readPlan } = await makeHarness({ classification: "PLANNED_CHANGE" });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool, "runtime-boundary", () => {}, {
            executionAgent: "frontend-engineer",
            collaborationRecommendation: "pair",
        });

        assertEquals(result.details?.outcome, "approved_execute");
        const attrs = (await readPlan())?.attrs;
        assertEquals(attrs?.executionAgent, "frontend-engineer");
        assertEquals(attrs?.collaborationRecommendation, "pair");
    });
});

test("plan_written omitted execution policy leaves front matter untouched", async () => {
    const { cwd, tool, readPlan } = await makeHarness({ classification: "PLANNED_CHANGE" });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "approved_execute");
        const attrs = (await readPlan())?.attrs;
        assertEquals(attrs?.executionAgent, undefined);
        assertEquals(attrs?.collaborationRecommendation, undefined);
    });
});

test("plan_written persists a pair recommendation declared for Engineer-owned execution", async () => {
    // Pair used to be rejected for Engineer on the theory that only visual work is
    // worth watching. Steering value is not a browser property: a risky refactor is
    // exactly where the user wants to read the diff between increments.
    const { cwd, tool, readPlan } = await makeHarness({ classification: "PLANNED_CHANGE" });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool, "runtime-boundary", () => {}, {
            executionAgent: "engineer",
            collaborationRecommendation: "pair",
        });

        assertEquals(result.details?.outcome, "approved_execute");
        const attrs = (await readPlan())?.attrs;
        assertEquals(attrs?.executionAgent, "engineer");
        assertEquals(attrs?.collaborationRecommendation, "pair");
    });
});

test("plan_written rejects execution policy arguments on PROJECT Epics", async () => {
    const { cwd, tool, readPlan } = await makeHarness({ classification: "PROJECT" });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool, "runtime-epic", () => {}, {
            executionAgent: "engineer",
        });

        assertEquals(result.details?.outcome, "repair_required");
        assertEquals(result.details?.reason, "project_execution_agent");
        const attrs = (await readPlan("runtime-epic"))?.attrs;
        assertEquals(attrs?.executionAgent, undefined);
        assertEquals(attrs?.status, "approved");
    });
});

test("plan_written returns review feedback and images to the planning agent", async () => {
    const { cwd, tool, readPlan } = await makeHarness({
        reviewResponse: {
            outcome: "selected",
            _meta: {
                approved: false,
                feedback: "Remove the cross-boundary import.",
                images: [{ base64: "abc", mimeType: "image/png" }],
            },
        },
    });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.terminate, undefined);
        assertEquals(result.details, {
            planName: "runtime-boundary",
            outcome: "feedback",
            feedback: "Remove the cross-boundary import.",
            imageCount: 1,
        });
        assertEquals(
            result.content.some((item) => item.type === "image"),
            true,
        );
        // Feedback is not readiness: the Plan must still be sitting at `approved`.
        assertEquals((await readPlan())?.attrs.status, "approved");
    });
});

test("plan_written does not present a stale review decision as Planner feedback", async () => {
    const { cwd, tool } = await makeHarness({
        reviewResponse: {
            outcome: "selected",
            _meta: {
                approved: false,
                cancellationReason: "stale_plan_review",
                feedback: "The Plan changed while review was open. Open the current Plan and review it again.",
            },
        },
    });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "canceled");
        assertEquals(result.terminate, true);
        assertEquals(toolText(result).includes("Plan Review Feedback"), false);
        assertEquals(toolText(result).includes("Your role as"), false);
        assertEquals(toolText(result).includes("Do not generate any further text"), false);
        assertStringIncludes(toolText(result), "Open the current Plan and review it again");
    });
});

test("plan_written compares a revised Plan with the first reviewed Plan", async () => {
    const { tool, cwd, interactionRequests } = await makeHarness({
        reviewResponses: [
            {
                outcome: "selected",
                _meta: { approved: false, feedback: "Revise the approach." },
            },
            {
                outcome: "accepted",
                _meta: { approved: true, approvalAction: "later" },
            },
        ],
    });
    await withRetainedPlanFixture(cwd, async () => {
        const firstResult = await execute(tool);
        assertEquals(firstResult.details?.outcome, "feedback");

        const planPath = `${cwd}/docs/plans/runtime-boundary.md`;
        const firstPlan = await fsReadFile(planPath, "utf8");
        await fsWriteFile(planPath, firstPlan.replace("# runtime-boundary", "# Revised runtime boundary"));

        const secondResult = await execute(tool);
        assertEquals(secondResult.details?.outcome, "saved");

        const reviewRequests = interactionRequests.filter((request) => request.type === "plan_review");
        assertEquals(reviewRequests.length, 2);
        const initialReview = recordedReviewMetadata(reviewRequests[0]);
        const revisedReview = recordedReviewMetadata(reviewRequests[1]);
        const savedPlan = await checkoutPlanDocuments.open(cwd).load("runtime-boundary");
        assertExists(savedPlan);
        assertEquals(initialReview.planId, savedPlan.attrs.planId);
        assertEquals(revisedReview.planId, savedPlan.attrs.planId);
        assertEquals(typeof initialReview.expectedRevision, "string");
        assertEquals(initialReview.expectedStatus, "approved");
        assertEquals(initialReview.previousPlan, undefined);
        assertEquals(revisedReview.previousPlan, firstPlan);
        assertEquals(initialReview.planVersions?.length, 1);
        assertEquals(revisedReview.planVersions?.length, 2);
        assertEquals(revisedReview.planVersions?.[0]?.plan, firstPlan);
    });
});

test("plan_written cancellation asks whether to reopen review before completing", async () => {
    const { cwd, tool, events } = await makeHarness({
        reviewResponse: { outcome: "canceled" },
        retryResponse: { outcome: "canceled", value: false },
    });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "canceled");
        assertEquals(result.terminate, true);
        assertEquals(
            events.some((event) =>
                String(("message" in event && event.message) || "").includes("This session is complete"),
            ),
            true,
        );
    });
});

test("plan_written reopens review when recovery confirmation is accepted", async () => {
    const { cwd, tool } = await makeHarness({
        reviewResponses: [
            { outcome: "canceled" },
            { outcome: "accepted", _meta: { approved: true, approvalAction: "run" } },
        ],
        retryResponse: { outcome: "accepted", value: true },
    });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "approved_execute");
        assertEquals(result.terminate, true);
    });
});

test("plan_written opens the active workflow Plan instead of the stale primary copy", async () => {
    const fixture = defineCommittedGitFixture({ "README.md": "# Plan Review\n" });
    const root = await fixture.checkout();
    const { tool, cwd, interactionRequests } = await makeHarness({ classification: "PLANNED_CHANGE", cwd: root });
    await withRetainedPlanFixture(cwd, async () => {
        const executionDir = join(cwd, "active-worktree");
        await git(cwd, ["worktree", "add", "-b", "worktree/runtime-boundary", executionDir]);
        await fsMkdir(join(executionDir, "docs", "plans"), { recursive: true });
        await fsWriteFile(
            legacyPlanFixturePath(cwd, "runtime-boundary"),
            `---
classification: PLANNED_CHANGE
status: approved
planId: runtime-boundary-id
summary: Plan the boundary
affectedPaths: []
---
# runtime-boundary

Primary stale copy.
`,
        );
        await fsWriteFile(
            legacyPlanFixturePath(executionDir, "runtime-boundary"),
            `---
classification: PLANNED_CHANGE
status: approved
planId: runtime-boundary-id
summary: Plan the boundary
affectedPaths: []
---
# runtime-boundary

Live execution copy.
`,
        );
        await addRegistryEntry(cwd, {
            id: "wt-runtime-boundary",
            planName: "runtime-boundary",
            planId: "runtime-boundary-id",
            baseBranch: "main",
            baseRef: "refs/heads/main",
            baseCommit: await git(cwd, ["rev-parse", "HEAD"]),
            baseTree: await git(cwd, ["rev-parse", "HEAD^{tree}"]),
            branch: "worktree/runtime-boundary",
            path: executionDir,
            status: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
        });

        const result = await execute(tool, "runtime-boundary");

        assertEquals(result.details?.outcome, "approved_execute");
        assertEquals(recordedReviewMetadata(interactionRequests[0]).cwd, executionDir);
        assertEquals(
            recordedReviewMetadata(interactionRequests[0]).planPath,
            legacyPlanFixturePath(executionDir, "runtime-boundary"),
        );
        assertEquals(
            (await checkoutPlanDocuments.open(executionDir).load("runtime-boundary"))?.attrs.status,
            "ready_for_work",
        );
        assertEquals((await checkoutPlanDocuments.open(cwd).load("runtime-boundary"))?.attrs.status, "approved");
    });
});

test("plan_written feature approval returns execution outcome", async () => {
    const { cwd, tool, readPlan } = await makeHarness({ classification: "PLANNED_CHANGE", approvalAction: "run" });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "approved_execute");
        assertEquals(result.details?.triageMeta?.classification, "PLANNED_CHANGE");
        assertEquals(result.terminate, true);
        // `ready_for_work` is only reachable from `approved` via `readiness_passed`, so
        // the status is the transition, recorded by the real lifecycle.
        assertEquals((await readPlan())?.attrs.status, "ready_for_work");
    });
});

test("plan_written preserves documentation triage workKind when Plan front matter omits it", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    await withRetainedPlanFixture(cwd, async () => {
        try {
            await fsMkdir(`${cwd}/docs/plans`, { recursive: true });
            await fsWriteFile(
                `${cwd}/docs/plans/runtime-boundary.md`,
                `---
classification: PLANNED_CHANGE
status: approved
---
# Bug fix plan
`,
            );
            const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd });
            hostedSession.setInteractionAdapter({
                // Read at review time so the lifecycle checks the current revision.
                requestInteraction: async () => ({
                    outcome: "accepted",
                    _meta: {
                        approved: true,
                        approvalAction: "run",
                        revision: (await checkoutPlanDocuments.open(cwd).load("runtime-boundary"))?.revision,
                    },
                }),
            });
            const tool = createPlanWrittenTool({
                hostedSession,
                agentName: "planner",
                triageMeta: { classification: "PLANNED_CHANGE", workKind: "DOCUMENTATION", complexity: "MEDIUM" },
            });

            const result = await execute(tool);

            assertEquals(result.details?.triageMeta?.classification, "PLANNED_CHANGE");
            assertEquals(result.details?.triageMeta?.workKind, "DOCUMENTATION");
            // Readiness was recorded by the real lifecycle, which is what makes the
            // returned meta above a statement about a Plan that actually moved.
            assertEquals(
                (await checkoutPlanDocuments.open(cwd).load("runtime-boundary"))?.attrs.status,
                "ready_for_work",
            );
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
});

test("plan_written preserves triage workKind when approved review attrs omit it", async () => {
    const { cwd, tool, readPlan } = await makeHarness({
        classification: "PLANNED_CHANGE",
        workKind: "BUG_FIX",
        reviewResponse: {
            outcome: "accepted",
            _meta: {
                approved: true,
                approvalAction: "run",
                planAttrs: {
                    classification: "PLANNED_CHANGE",
                    complexity: "MEDIUM",
                    summary: "Plan the boundary",
                    affectedPaths: ["src/shared/session/session-runtime.ts"],
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                },
            },
        },
    });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "approved_execute");
        assertEquals(result.details?.triageMeta?.workKind, "BUG_FIX");
        // The readiness transition really ran; `workKind` is not part of the canonical
        // Front Matter it writes, so the tool's own returned meta above is where that
        // preservation is observable.
        assertEquals((await readPlan())?.attrs.status, "ready_for_work");
    });
});

test("plan_written feature approval uses post-review execution metadata for readiness", async () => {
    const { cwd, tool, readPlan } = await makeHarness({
        classification: "PLANNED_CHANGE",
        reviewResponse: {
            outcome: "accepted",
            _meta: {
                approved: true,
                approvalAction: "run",
                planAttrs: {
                    classification: "PLANNED_CHANGE",
                    complexity: "MEDIUM",
                    summary: "Plan the boundary",
                    affectedPaths: ["src/shared/session/session-runtime.ts"],
                    executionAgent: "frontend-engineer",
                    collaborationRecommendation: "pair",
                },
            },
        },
    });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "approved_execute");
        assertEquals(result.details?.triageMeta?.executionAgent, "frontend-engineer");
        assertEquals(result.details?.triageMeta?.collaborationRecommendation, "pair");
        assertEquals((await readPlan())?.attrs.status, "ready_for_work");
    });
});

test("plan_written saved feature approval keeps post-review execution metadata", async () => {
    const { cwd, tool, readPlan } = await makeHarness({
        classification: "PLANNED_CHANGE",
        reviewResponse: {
            outcome: "accepted",
            _meta: {
                approved: true,
                approvalAction: "later",
                planAttrs: {
                    classification: "PLANNED_CHANGE",
                    complexity: "MEDIUM",
                    summary: "Plan the boundary",
                    affectedPaths: ["src/shared/session/session-runtime.ts"],
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                },
            },
        },
    });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "saved");
        assertEquals(result.details?.triageMeta?.executionAgent, "engineer");
        assertEquals(result.details?.triageMeta?.collaborationRecommendation, "autonomous");
        assertEquals(toolText(result).includes("Your role as"), false);
        assertEquals(toolText(result).includes("Do not generate any further text"), false);
        assertEquals((await readPlan())?.attrs.status, "ready_for_work");
    });
});

test("plan_written feature approval can save without execution", async () => {
    const { cwd, tool, events } = await makeHarness({ classification: "PLANNED_CHANGE", approvalAction: "later" });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "saved");
        assertEquals(result.terminate, true);
        assertStringIncludes(toolText(result), SESSION_COMPLETE_GUIDANCE);
        assertEquals(
            events.some((event) => String(("message" in event && event.message) || "").includes("Plan saved")),
            true,
        );
        assertEquals(
            events.some((event) =>
                String(("message" in event && event.message) || "").includes(SESSION_COMPLETE_GUIDANCE),
            ),
            true,
        );
    });
});

test("plan_written persists an Epic child relationship in Session workflow context", async () => {
    const { cwd, tool, hostedSession } = await makeHarness({
        classification: "PLANNED_CHANGE",
        approvalAction: "later",
        parentPlan: "runtime-epic",
    });
    await withRetainedPlanFixture(cwd, async () => {
        await execute(tool);

        assertEquals(hostedSession.getWorkflowContext(), {
            routingIntent: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            planName: "runtime-boundary",
            parentPlan: "runtime-epic",
            status: "approved",
        });
    });
});

test("plan_written project approval can save for later with session-complete guidance", async () => {
    const { cwd, tool, events } = await makeHarness({ classification: "PROJECT", approvalAction: "later" });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool, "runtime-epic");

        assertEquals(result.details?.outcome, "saved");
        assertEquals(result.terminate, true);
        assertStringIncludes(toolText(result), SESSION_COMPLETE_GUIDANCE);
        assertEquals(
            events.some((event) => String(("message" in event && event.message) || "").includes("Plan saved")),
            true,
        );
        assertEquals(
            events.some((event) =>
                String(("message" in event && event.message) || "").includes(SESSION_COMPLETE_GUIDANCE),
            ),
            true,
        );
    });
});

test("plan_written project approval returns decomposition outcome", async () => {
    const { cwd, tool, readPlan } = await makeHarness({ classification: "PROJECT", approvalAction: "decompose" });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool, "runtime-epic");

        assertEquals(result.details?.outcome, "approved_decompose");
        assertEquals(result.details?.triageMeta?.classification, "PROJECT");
        assertEquals((await readPlan("runtime-epic"))?.attrs.status, "ready_for_decomposition");
    });
});

test("plan_written missing approval action safely saves for later", async () => {
    const { cwd, tool, readPlan } = await makeHarness({
        classification: "PLANNED_CHANGE",
        reviewResponse: { outcome: "accepted", _meta: { approved: true } },
    });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "saved");
        assertEquals((await readPlan())?.attrs.status, "ready_for_work");
    });
});

test("plan_written mismatched project approval action safely saves for later", async () => {
    const { cwd, tool, readPlan } = await makeHarness({ classification: "PROJECT", approvalAction: "run" });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool, "runtime-epic");

        assertEquals(result.details?.outcome, "saved");
        assertEquals(toolText(result).includes("Your role as"), false);
        assertEquals(toolText(result).includes("Do not generate any further text"), false);
        assertEquals((await readPlan("runtime-epic"))?.attrs.status, "ready_for_decomposition");
    });
});

test("plan_written remote review emits a semantic review link", async () => {
    const { cwd, tool, events } = await makeHarness({
        reviewResponse: {
            outcome: "accepted",
            message: "Review remotely.",
            _meta: {
                remoteReview: true,
                reviewerUrl: "https://review.example/plan",
                approved: false,
            },
        },
    });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "saved");
        assertEquals(result.details?.remoteReview, true);
        assertEquals(events.filter((event) => event.type === RuntimeEventTypes.PLAN_REVIEW_LINK).length, 1);
    });
});

test("plan_written accepts planned changes without custom shell checks", async () => {
    const { cwd, tool, readPlan } = await makeHarness({ classification: "PLANNED_CHANGE" });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "approved_execute");
        assertEquals((await readPlan())?.attrs.status, "ready_for_work");
    });
});

test("plan_written accepts PROJECT Epics", async () => {
    const { cwd, tool, readPlan } = await makeHarness({ classification: "PROJECT", approvalAction: "decompose" });
    await withRetainedPlanFixture(cwd, async () => {
        const result = await execute(tool);

        assertEquals(result.details?.outcome, "approved_decompose");
        assertEquals((await readPlan())?.attrs.status, "ready_for_decomposition");
    });
});

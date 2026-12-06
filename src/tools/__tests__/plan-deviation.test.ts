import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { renamePlan } from "@runwield/plans/checkout-plan-rename";
import { create as createPackageFixture, packageFixture } from "../../shared/testing/plan-package-fixture.ts";
import { withRetainedPlanFixture } from "../../shared/testing/retained-plan-fixture.ts";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../shared/testing/plan-state-fixture.ts";
import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertEquals, assertRejects, assertStringIncludes } from "../../testing/assertions.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "@runwield/session-runtime/interactions";

import { createPlanDeviationTool } from "@runwield/session-runtime/host/native-tools/plan-deviation";

type PlanDeviationTool = ReturnType<typeof createPlanDeviationTool>;
type PlanDeviationToolContext = Parameters<PlanDeviationTool["execute"]>[4];

type PlanDeviationSessionFixture = {
    projectRoot: string;
    session: HostedSession;
    requests: RuntimeInteractionRequest[];
};

async function makePlan(projectRoot: string, planName = "demo-plan") {
    await seedPlan(projectRoot, planName, "# Demo Plan\n\nOriginal body.", {
        classification: "PLANNED_CHANGE",
        workKind: "FEATURE",
        status: "in_progress",
        planId: "plan-deviation-test",
        executionAgent: "engineer",
        collaborationRecommendation: "pair",
    });
    const plan = await checkoutPlanDocuments.open(projectRoot).load(planName);
    if (!plan) throw new Error("Plan fixture was not saved.");
    return plan;
}

function makeSession(
    projectRoot: string,
    responses: RuntimeInteractionResponse[],
    supportsConfirmation = true,
): PlanDeviationSessionFixture {
    const requests: RuntimeInteractionRequest[] = [];
    const session = new HostedSession({
        id: `plan-deviation-${crypto.randomUUID()}`,
        cwd: projectRoot,
        interactionAdapter: {
            supportsInteraction: (type) => supportsConfirmation && type === "plan_deviation_confirmation",
            requestInteraction: (request) => {
                requests.push(request);
                return responses.shift() || { outcome: "unsupported" };
            },
        },
    });
    session.setActiveExecutionWorkflow({
        planName: "demo-plan",
        triageMeta: { classification: "PLANNED_CHANGE" },
        executionAgent: "engineer",
        executionStarted: true,
        collaborationStyle: "pair",
        collaborationRecommendation: "pair",
        projectRoot,
        executionCwd: projectRoot,
        executionMode: "worktree",
        worktreeId: "attempt-one",
        worktreeBranch: "worktree/demo",
    });
    return { projectRoot, session, requests };
}

async function executeDeviation(tool: PlanDeviationTool, callId: string) {
    const context = {} as PlanDeviationToolContext;
    return await tool.execute(
        callId,
        {
            supersededRequirement: "Replace the old navigation.",
            replacementRequirement: "Keep the existing navigation.",
            reason: "The user chose continuity during Pair Execution.",
        },
        undefined,
        undefined,
        context,
    );
}

async function withTempProject(fn: (projectRoot: string) => Promise<void>) {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-plan-deviation-"));
    try {
        await fn(projectRoot);
    } finally {
        await fsRm(projectRoot, { recursive: true });
    }
}

test("record_plan_deviation confirms and appends one Plan-owned entry", async () => {
    await withTempProject(async (projectRoot) => {
        const before = await makePlan(projectRoot);
        const fixture = makeSession(projectRoot, [{ outcome: "accepted", value: true }]);
        const result = await executeDeviation(createPlanDeviationTool({ hostedSession: fixture.session }), "call-1");
        const after = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
        if (!after) throw new Error("Plan disappeared.");

        assertEquals(result.details.decision, "recorded");
        assertEquals(result.terminate, false);
        assertEquals(after.body, before.body);
        assertEquals(after.attrs.status, "in_progress");
        assertEquals(after.attrs.executionAgent, before.attrs.executionAgent);
        assertEquals(after.attrs.collaborationRecommendation, before.attrs.collaborationRecommendation);
        assertEquals(after.attrs.planDeviations?.length, 1);
        assertEquals(after.attrs.planDeviations?.[0].id, "call-1");
        assertEquals(after.attrs.planDeviations?.[0].supersededRequirement, "Replace the old navigation.");
        assertEquals(after.attrs.planDeviations?.[0].replacementRequirement, "Keep the existing navigation.");
        assertEquals(after.markdown, before.markdown);
        assertEquals(fixture.requests[0]._meta?.planId, before.attrs.planId);
        assertEquals(
            fixture.requests[0].prompt,
            [
                "Confirm this Plan Deviation before I treat it as authority.",
                "Superseded requirement: Replace the old navigation.",
                "Replacement requirement: Keep the existing navigation.",
                "Reason: The user chose continuity during Pair Execution.",
                "Confirmed text will be saved in the Plan, its Epic (for an Epic child), and the Work Record.",
            ].join("\n\n"),
        );
    });
});

test("record_plan_deviation is durable and idempotent after reload", async () => {
    await withTempProject(async (projectRoot) => {
        await makePlan(projectRoot);
        const first = makeSession(projectRoot, [{ outcome: "accepted", value: true }]);
        await executeDeviation(createPlanDeviationTool({ hostedSession: first.session }), "call-1");

        const second = makeSession(projectRoot, [{ outcome: "accepted", value: true }]);
        const result = await executeDeviation(createPlanDeviationTool({ hostedSession: second.session }), "call-1");
        const after = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
        if (!after) throw new Error("Plan disappeared.");

        const entry = after.attrs.planDeviations?.[0];
        if (!entry) throw new Error("Expected one persisted deviation.");
        assertEquals(result.details, {
            decision: "recorded",
            entry,
            alreadyCommitted: true,
        });
        assertEquals(after.attrs.planDeviations?.length, 1);
        assertEquals(second.requests.length, 0);
    });
});

test("record_plan_deviation cancellation and unsupported capability do not write", async () => {
    await withTempProject(async (projectRoot) => {
        await makePlan(projectRoot);
        const canceled = makeSession(projectRoot, [{ outcome: "canceled" }]);
        const canceledResult = await executeDeviation(
            createPlanDeviationTool({ hostedSession: canceled.session }),
            "call-cancel",
        );
        const unsupported = makeSession(projectRoot, [], false);
        const unsupportedResult = await executeDeviation(
            createPlanDeviationTool({ hostedSession: unsupported.session }),
            "call-unsupported",
        );
        const after = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
        if (!after) throw new Error("Plan disappeared.");

        assertEquals(canceledResult.details, { decision: "canceled", reason: "deviation_confirmation_canceled" });
        assertEquals(unsupportedResult.details, {
            decision: "unsupported",
            reason: "plan_deviation_confirmation_unavailable",
        });
        assertEquals(unsupportedResult.terminate, true);
        assertEquals(after.attrs.planDeviations, undefined);
    });
});

test("record_plan_deviation writes nothing when Pair execution stops after confirmation", async () => {
    await withTempProject(async (projectRoot) => {
        await makePlan(projectRoot);
        const fixture = makeSession(projectRoot, [{ outcome: "accepted", value: true }]);
        fixture.session.setInteractionAdapter({
            supportsInteraction: (type) => type === "plan_deviation_confirmation",
            requestInteraction: (request) => {
                fixture.requests.push(request);
                const workflow = fixture.session.getActiveExecutionWorkflow();
                if (workflow) fixture.session.setActiveExecutionWorkflow({ ...workflow, pairStopRequested: true });
                return Promise.resolve({ outcome: "accepted", value: true });
            },
        });

        const result = await executeDeviation(createPlanDeviationTool({ hostedSession: fixture.session }), "call-stop");
        const after = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
        if (!after) throw new Error("Plan disappeared.");

        assertEquals(result.details, { decision: "stale", reason: "execution_context_changed" });
        assertEquals(after.attrs.planDeviations, undefined);
    });
});

test("record_plan_deviation stale revision writes nothing", async () => {
    await withTempProject(async (projectRoot) => {
        await makePlan(projectRoot);
        const fixture = makeSession(projectRoot, [{ outcome: "accepted", value: true }]);
        fixture.session.setInteractionAdapter({
            supportsInteraction: (type) => type === "plan_deviation_confirmation",
            requestInteraction: async (request) => {
                fixture.requests.push(request);
                const current = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
                if (!current) throw new Error("Plan disappeared.");
                await fsWriteFile(current.path, `${current.markdown}\n<!-- concurrent edit -->\n`);
                return { outcome: "accepted", value: true };
            },
        });

        const result = await executeDeviation(
            createPlanDeviationTool({ hostedSession: fixture.session }),
            "call-stale",
        );
        const after = await checkoutPlanDocuments.open(projectRoot).load("demo-plan");
        if (!after) throw new Error("Plan disappeared.");

        assertEquals(result.details, { decision: "stale", reason: "plan_revision_changed" });
        assertStringIncludes(after.markdown, "<!-- concurrent edit -->");
        assertEquals(after.attrs.planDeviations, undefined);
    });
});

test("record_plan_deviation refuses a different Plan at the confirmed name and revision", async () => {
    const fixture = await packageFixture();
    try {
        const { root, identity } = fixture;
        await createPackageFixture(identity, { name: "demo-plan", planId: "deviation-original" });
        await createPackageFixture(identity, { name: "replacement", planId: "deviation-replacement" });
        const documents = checkoutPlanDocuments.open(root);
        const original = await documents.load("demo-plan");
        const replacement = await documents.load("replacement");
        if (!original || !replacement) throw new Error("Expected both Plans.");
        await checkoutPlanUpdates.saveDefinition(
            root,
            "demo-plan",
            { summary: "Shown Plan" },
            {
                expectedPlanId: original.attrs.planId,
                expectedRevision: original.revision,
            },
        );
        const shown = await documents.load("demo-plan");
        if (!shown) throw new Error("Expected the displayed Plan.");
        const session = makeSession(root, []).session;
        session.setInteractionAdapter({
            supportsInteraction: (type) => type === "plan_deviation_confirmation",
            requestInteraction: async (request) => {
                assertEquals(request._meta?.planId, "deviation-original");
                assertEquals(request._meta?.expectedRevision, shown.revision);
                await renamePlan(root, "deviation-original", "moved", shown.revision);
                await renamePlan(root, "deviation-replacement", "demo-plan", replacement.revision);
                const reused = await documents.load("demo-plan");
                assertEquals(reused?.attrs.planId, "deviation-replacement");
                assertEquals(reused?.revision, shown.revision);
                return { outcome: "accepted", value: true };
            },
        });

        const result = await executeDeviation(createPlanDeviationTool({ hostedSession: session }), "same-revision");
        assertEquals(result.details, { decision: "stale", reason: "plan_revision_changed" });
        const reused = await documents.load("demo-plan");
        assertEquals(reused?.revision, shown.revision);
        assertEquals(reused?.attrs.planDeviations, undefined);
        assertEquals((await documents.load("moved"))?.attrs.planDeviations, undefined);
    } finally {
        await fixture.cleanup();
    }
});

test("record_plan_deviation accepts a genuinely unidentified retained Plan", async () => {
    await withTempProject((root) =>
        withRetainedPlanFixture(root, async () => {
            const path = join(root, "docs/plans/demo-plan.md");
            await fsMkdir(join(root, "docs/plans"), { recursive: true });
            await fsWriteFile(
                path,
                '---\nclassification: "PLANNED_CHANGE"\nstatus: "in_progress"\n---\n# Retained Plan\n',
            );
            const documents = checkoutPlanDocuments.open(root);
            const before = await documents.load("demo-plan");
            assertEquals(before?.attrs.planId, undefined);
            const confirmed = makeSession(root, [{ outcome: "accepted", value: true }]);
            const result = await executeDeviation(
                createPlanDeviationTool({ hostedSession: confirmed.session }),
                "legacy-unidentified",
            );
            assertEquals(result.details.decision, "recorded");
            const after = await documents.load("demo-plan");
            assertEquals(after?.attrs.planId, undefined);
            assertEquals(after?.attrs.planDeviations?.[0].id, "legacy-unidentified");
            if (!after) throw new Error("Retained Plan is unavailable.");
            const identified = after.markdown.replace("---\n", '---\nplanId: "newly-identified"\n');
            await fsWriteFile(path, identified);
            const current = await documents.load("demo-plan");
            if (!current) throw new Error("Identified Plan is unavailable.");
            await assertRejects(
                () =>
                    checkoutPlanUpdates.recordDeviation(
                        root,
                        "demo-plan",
                        {
                            id: "legacy-rebind",
                            supersededRequirement: "Old requirement",
                            replacementRequirement: "Replacement",
                            approvedAt: "2026-12-04T00:00:00.000Z",
                        },
                        { expectedPlanId: undefined, expectedRevision: current.revision },
                    ),
                Error,
                "confirmed Plan identity changed",
            );
            assertEquals((await documents.load("demo-plan"))?.attrs.planDeviations, after.attrs.planDeviations);
        }),
    );
});

test("record_plan_deviation confirms autonomous execution and survives reload", async () => {
    await withTempProject(async (projectRoot) => {
        await makePlan(projectRoot);
        const fixture = makeSession(projectRoot, [{ outcome: "accepted", value: true }]);
        const workflow = fixture.session.getActiveExecutionWorkflow();
        if (!workflow) throw new Error("Expected execution workflow.");
        fixture.session.setActiveExecutionWorkflow({ ...workflow, collaborationStyle: "autonomous" });
        const result = await executeDeviation(createPlanDeviationTool({ hostedSession: fixture.session }), "auto-call");
        assertEquals(result.details.decision, "recorded");
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))?.attrs.planDeviations?.[0].id,
            "auto-call",
        );
    });
});

test("record_plan_deviation rejects missing active Plan context", async () => {
    await withTempProject(async (projectRoot) => {
        await makePlan(projectRoot);
        const fixture = makeSession(projectRoot, []);
        const workflow = fixture.session.getActiveExecutionWorkflow();
        if (!workflow) throw new Error("Expected execution workflow.");
        fixture.session.setActiveExecutionWorkflow({ ...workflow, planName: "", collaborationStyle: "autonomous" });
        const result = await executeDeviation(createPlanDeviationTool({ hostedSession: fixture.session }), "no-plan");
        assertEquals(result.details, { decision: "inactive", reason: "missing_execution_context" });
        assertEquals(fixture.requests.length, 0);
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))?.attrs.planDeviations,
            undefined,
        );
    });
});

test("record_plan_deviation rejects a changed autonomous execution identity", async () => {
    await withTempProject(async (projectRoot) => {
        await makePlan(projectRoot);
        const fixture = makeSession(projectRoot, []);
        const workflow = fixture.session.getActiveExecutionWorkflow();
        if (!workflow) throw new Error("Expected execution workflow.");
        fixture.session.setActiveExecutionWorkflow({ ...workflow, collaborationStyle: "autonomous" });
        fixture.session.setInteractionAdapter({
            supportsInteraction: () => true,
            requestInteraction: () => {
                fixture.session.setActiveExecutionWorkflow({
                    ...workflow,
                    collaborationStyle: "autonomous",
                    worktreeId: "new-attempt",
                });
                return { outcome: "accepted", value: true };
            },
        });
        const result = await executeDeviation(createPlanDeviationTool({ hostedSession: fixture.session }), "changed");
        assertEquals(result.details, { decision: "stale", reason: "execution_context_changed" });
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))?.attrs.planDeviations,
            undefined,
        );
    });
});

for (const supportsConfirmation of [false, true]) {
    test(`record_plan_deviation unsupported autonomous confirmation does not create Pair state (${supportsConfirmation})`, async () => {
        await withTempProject(async (projectRoot) => {
            await makePlan(projectRoot);
            const fixture = makeSession(projectRoot, [{ outcome: "unsupported" }], supportsConfirmation);
            const workflow = fixture.session.getActiveExecutionWorkflow();
            if (!workflow) throw new Error("Expected execution workflow.");
            fixture.session.setActiveExecutionWorkflow({ ...workflow, collaborationStyle: "autonomous" });
            const result = await executeDeviation(
                createPlanDeviationTool({ hostedSession: fixture.session }),
                "unsupported-auto",
            );
            assertEquals(result.details.decision, "unsupported");
            assertEquals(result.terminate, true);
            assertEquals(fixture.session.getActiveExecutionWorkflow()?.pairPauseReason, undefined);
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))?.attrs.planDeviations,
                undefined,
            );
        });
    });
}

test("record_plan_deviation rejects a Session without active execution", async () => {
    await withTempProject(async (projectRoot) => {
        await makePlan(projectRoot);
        const session = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
        const result = await executeDeviation(createPlanDeviationTool({ hostedSession: session }), "inactive");
        assertEquals(result.details, { decision: "inactive", reason: "plan_execution_inactive" });
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))?.attrs.planDeviations,
            undefined,
        );
        session.dispose();
    });
});

async function makeEpicChild(projectRoot: string, type = "epic") {
    await seedPlan(projectRoot, "epic", "# Epic\n\n## Objective\n\nReplace the old navigation.\n", {
        classification: "PROJECT",
        type,
        status: "ready_for_work",
        planId: "parent-epic",
    });
    const child = await makePlan(projectRoot);
    await seedPlan(
        projectRoot,
        "demo-plan",
        child.markdown,
        { ...child.attrs, parentPlan: "epic" },
        { expectedRevision: child.revision },
    );
    return (await checkoutPlanDocuments.open(projectRoot).load("epic"))!;
}

test("confirmed child deviations are projected on the Epic and retries repair a missing projection", async () => {
    await withTempProject(async (projectRoot) => {
        const epicBefore = await makeEpicChild(projectRoot);
        const fixture = makeSession(projectRoot, [{ outcome: "accepted", value: true }]);
        const tool = createPlanDeviationTool({ hostedSession: fixture.session });
        const first = await executeDeviation(tool, "epic-call");
        const projected = (await checkoutPlanDocuments.open(projectRoot).load("epic"))!;
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))?.attrs.parentPlan, "epic");
        assertStringIncludes(projected.body, "### Child Plan Deviations");
        assertStringIncludes(projected.body, "**demo-plan**");
        assertStringIncludes(projected.body, "Superseded requirement: Replace the old navigation.");
        assertStringIncludes(projected.body, "Replacement requirement: Keep the existing navigation.");
        assertStringIncludes(JSON.stringify(first.content), "Also recorded on the Epic");
        assertEquals(projected.attrs, epicBefore.attrs);
        // Simulate interruption after the child save but before the Epic projection.
        await fsWriteFile(projected.path, epicBefore.markdown);
        const retry = await executeDeviation(tool, "epic-call");
        assertEquals(retry.details.decision, "recorded");
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic"))?.markdown, projected.markdown);
        await executeDeviation(tool, "epic-call");
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic"))?.markdown, projected.markdown);
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))?.attrs.planDeviations?.length,
            1,
        );
        assertEquals(fixture.requests.length, 1);
        fixture.session.dispose();
    });
});

for (const outcome of ["canceled", "unsupported", "stale"] as const) {
    test(`unconfirmed child deviation leaves the Epic unchanged (${outcome})`, async () => {
        await withTempProject(async (projectRoot) => {
            const before = await makeEpicChild(projectRoot);
            const fixture = makeSession(projectRoot, []);
            fixture.session.setInteractionAdapter({
                supportsInteraction: () => outcome !== "unsupported",
                requestInteraction: async () => {
                    if (outcome === "stale") {
                        const plan = (await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))!;
                        await fsWriteFile(plan.path, `${plan.markdown}\nConcurrent edit.\n`);
                        return { outcome: "accepted", value: true };
                    }
                    return { outcome: "canceled" };
                },
            });
            const result = await executeDeviation(createPlanDeviationTool({ hostedSession: fixture.session }), outcome);
            assertEquals(result.details.decision, outcome);
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic"))?.markdown, before.markdown);
            fixture.session.dispose();
        });
    });
}

test("a Sequence child's deviation stays on the child", async () => {
    await withTempProject(async (projectRoot) => {
        const before = await makeEpicChild(projectRoot, "sequence");
        const fixture = makeSession(projectRoot, [{ outcome: "accepted", value: true }]);
        const result = await executeDeviation(createPlanDeviationTool({ hostedSession: fixture.session }), "sequence");
        assertEquals(result.details.decision, "recorded");
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic"))?.markdown, before.markdown);
        fixture.session.dispose();
    });
});

test("Epic sync errors do not revoke a recorded child deviation", async () => {
    await withTempProject(async (projectRoot) => {
        const epic = await makeEpicChild(projectRoot);
        const fixture = makeSession(projectRoot, [{ outcome: "accepted", value: true }]);
        await executeDeviation(createPlanDeviationTool({ hostedSession: fixture.session }), "sync-error");
        await fsRm(epic.path);
        await fsMkdir(epic.path);
        const result = await executeDeviation(
            createPlanDeviationTool({ hostedSession: fixture.session }),
            "sync-error",
        );
        assertEquals(result.details.decision, "recorded");
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("demo-plan"))?.attrs.planDeviations?.length,
            1,
        );
        assertStringIncludes(JSON.stringify(result.content), "could not be synchronized");
        fixture.session.dispose();
    });
});

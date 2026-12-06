import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { recordPlanEvent, seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../src/testing/assertions.ts";
import { SessionManager, type SessionCompactEvent } from "@earendil-works/pi-coding-agent";
import { codingAgent } from "@runwield/pi-ai/coding-agent";
import {
    createNativePiExtensions,
    type NativePiExtensionOptions,
} from "@runwield/session-runtime/host/native-pi-hooks";
import { HostedSession } from "@runwield/session-runtime/host";
import { getCwd } from "../../../src/constants.ts";
import type { ReviewLedger } from "@runwield/plans/controller-state";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { approvePlanForExecution } from "../../../src/shared/testing/ready-plan-fixture.ts";

import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";

interface ContextResult {
    messages?: AgentMessage[];
}
interface Harness {
    compact: (event?: { willRetry?: boolean; reason?: string }) => Promise<void>;
    /** Drive one provider request and return the messages it would carry. */
    context: (messages?: AgentMessage[]) => Promise<AgentMessage[]>;
    /** Text of the last message a `context` request carried, or "" when nothing was injected. */
    injected: (messages?: AgentMessage[]) => Promise<string>;
}

function setup(options: Pick<NativePiExtensionOptions, "agentName" | "hostedSession">, systemPrompt = ""): Harness {
    const cwd = options.hostedSession?.cwd ?? getCwd();
    const resources = codingAgent.loadResources({
        cwd,
        agentDir: cwd,
        noExtensions: true,
        noContextFiles: true,
        noPromptTemplates: true,
        noSkills: true,
        extensionFactories: createNativePiExtensions({
            ...options,
            sessionManager: SessionManager.inMemory(cwd),
            snipEnabled: false,
        }),
    });

    const require = async (event: string) => {
        const { extensions, errors } = (await resources).getExtensions();
        assertEquals(errors, []);
        const handlers = extensions.flatMap((extension) => extension.handlers.get(event) ?? []);
        assertEquals(handlers.length, 1, `re-anchor should register one "${event}" handler`);
        return handlers[0];
    };

    const context = async (messages: AgentMessage[] = [baseMessage()]): Promise<AgentMessage[]> => {
        const handle = await require("context");
        const result = (await handle({ type: "context", messages }, { getSystemPrompt: () => systemPrompt })) as
            ContextResult | undefined;
        return result?.messages ?? messages;
    };

    return {
        compact: async (event = {}) => {
            const handle = await require("session_compact");
            await handle({
                type: "session_compact",
                willRetry: false,
                ...event,
            } as SessionCompactEvent);
        },
        context,
        injected: async (messages = [baseMessage()]) => {
            const returned = await context(messages);
            if (returned.length === messages.length) return "";
            const last = returned[returned.length - 1] as { role?: string; content?: string };
            assertEquals(last.role, "user", "the re-anchor must arrive as a user-role message");
            return last.content ?? "";
        },
    };
}

function baseMessage(): Extract<AgentMessage, { role: "user" }> {
    return { role: "user", content: "Original request", timestamp: 1 };
}

test("compacted context gets the active system reminder without changing saved history", async () => {
    const summary = {
        role: "compactionSummary" as const,
        summary: "Keep the task decisions.",
        tokensBefore: 100,
        timestamp: 1,
    };
    const source = [summary, baseMessage()];
    const guide = setup(
        { agentName: "guide" },
        "Guide instructions\n\n## Compaction reminder\n\nGuide reminder.\n\n## Tools\nUnrelated tool instructions.",
    );
    const engineer = setup(
        { agentName: "engineer" },
        "Engineer instructions\n\n## Compaction reminder\n\nEngineer reminder.",
    );
    const expected = [
        { ...summary, summary: "Keep the task decisions.\n\n## Compaction reminder\n\nGuide reminder." },
        source[1],
    ];

    // A restored summary needs no session_compact event to recover the reminder.
    assertEquals(await guide.context(source), expected);
    assertEquals(await guide.context(source), expected);
    await guide.compact();
    assertEquals(await guide.context(source), expected);
    assertEquals(await engineer.context(source), [
        { ...summary, summary: "Keep the task decisions.\n\n## Compaction reminder\n\nEngineer reminder." },
        source[1],
    ]);
    assertEquals(summary.summary, "Keep the task decisions.");
    assertEquals(await guide.context([baseMessage()]), [baseMessage()]);
    assertEquals(await setup({ agentName: "guide" }, "Replacement role without a reminder.").context(source), source);
    const overridden = setup(
        { agentName: "guide" },
        "## Compaction reminder\nOld reminder.\n\n## Compaction reminder\nProject reminder.\n\n# Other instructions\nUnrelated.",
    );
    assertEquals(await overridden.context(source), [
        { ...summary, summary: "Keep the task decisions.\n\n## Compaction reminder\n\nProject reminder." },
        source[1],
    ]);
    const disabled = setup(
        { agentName: "guide" },
        "## Compaction reminder\nOld reminder.\n\n## Compaction reminder\n\n## Other instructions\nUnrelated.",
    );
    assertEquals(await disabled.context(source), source);
});

const openSessions: HostedSession[] = [];
const tempProjectRoots: string[] = [];

globalThis.addEventListener("unload", () => {
    for (const session of openSessions) {
        try {
            session.dispose();
        } catch {
            // Best effort; a leftover session must not fail a passing run.
        }
    }
    for (const projectRoot of tempProjectRoots) {
        try {
            rmSync(projectRoot, { recursive: true });
        } catch {
            // Best effort test cleanup.
        }
    }
});

/**
 * A real HostedSession carrying real workflow state.
 *
 * The Plan pointer is RunWield's own state, not an external boundary, so these
 * tests store it through `setActiveExecutionWorkflow` and `setWorkflowPlanName`
 * and read it back through the same accessors the extension calls. A stand-in
 * returning literals would happily hand back a `docs/plans/x.md` shape that
 * `setWorkflowPlanName` normalizes away, and the precedence assertions would
 * prove nothing about the object the extension actually gets.
 */
async function hostedSession(
    active: { planName: string; reviewLedger?: ReviewLedger } | null,
    recordedPlanName: string | null = null,
): Promise<HostedSession> {
    const projectRoot = mkdtempSync(join(tmpdir(), "runwield-re-anchor-"));
    tempProjectRoots.push(projectRoot);
    const session = new HostedSession({ id: `re-anchor-${crypto.randomUUID()}`, cwd: projectRoot });
    openSessions.push(session);
    if (recordedPlanName) session.setWorkflowPlanName(recordedPlanName);
    if (active) {
        await seedPlan(
            projectRoot,
            active.planName,
            `# Approved body for ${active.planName}\n\n## Verification Plan\n\nRun tests.`,
            { summary: "SECRET FRONT MATTER", classification: "PLANNED_CHANGE" },
        );
        await approvePlanForExecution(projectRoot, active.planName);
        const execution = await checkoutPlanAccess.withWorkflow(projectRoot, active.planName, async () => {
            await checkoutWorkflowPreparation.reserveExecution(active.planName, { executionMode: "non_git_in_place" });
            return await checkoutPlanAccess.captureExecutionContext(active.planName);
        });
        session.setActiveExecutionWorkflow({
            ...execution,
            planName: active.planName,
            triageMeta: {},
            executionAgent: "engineer",
            projectRoot,
            ...(active.reviewLedger ? { reviewLedger: active.reviewLedger } : {}),
        });
    }
    return session;
}

test("no compaction means no injection", async () => {
    const harness = setup({
        agentName: "plan-engineer",
        hostedSession: await hostedSession({ planName: "some-plan" }),
    });

    assertEquals(await harness.injected(), "");
});

test("a settled compaction injects the Plan body without Front Matter", async () => {
    const harness = setup({
        agentName: "plan-engineer",
        hostedSession: await hostedSession({ planName: "some-plan" }),
    });
    await harness.compact({ reason: "threshold" });

    const text = await harness.injected();

    assertStringIncludes(text, "# Approved body for some-plan");
    assertStringIncludes(text, "Verification Plan");
    assert(!text.includes("SECRET FRONT MATTER"));
    assert(!text.includes("worktreeId"));
});

test("execution re-anchor keeps the reviewed documents after the live Plan changes", async () => {
    const session = await hostedSession({ planName: "frozen-plan" });
    const before = await checkoutPlanDocuments.open(session.cwd).load("frozen-plan");
    assert(before);
    await checkoutPlanUpdates.saveProse(session.cwd, "frozen-plan", "# Later unreviewed body", before.revision);
    const harness = setup({ agentName: "plan-engineer", hostedSession: session });
    await harness.compact();
    const text = await harness.injected();
    assertStringIncludes(text, "# Approved body for frozen-plan");
    assertStringIncludes(text, "validation.md");
    assert(!text.includes("Later unreviewed body"));
});

test("re-anchor reads a saved Plan without an execution reservation at the admitted revision", async () => {
    const session = await hostedSession(null);
    const planName = "old-plan";
    await seedPlan(session.cwd, planName, "# Saved body");
    const saved = await checkoutPlanAccess.select(session.cwd, planName);
    const before = await checkoutPlanDocuments.open(session.cwd).load(planName);
    assert(saved && before);
    session.setActiveExecutionWorkflow({
        planName,
        packageSelection: JSON.parse(JSON.stringify(saved)),
        triageMeta: {},
        executionAgent: "engineer",
        projectRoot: session.cwd,
    });
    const harness = setup({ agentName: "plan-engineer", hostedSession: session });
    await harness.compact();
    assertStringIncludes(await harness.injected(), "# Saved body");
    assert((await checkoutPlanDocuments.open(session.cwd).load(planName))?.revision === before.revision);

    await recordPlanEvent({ cwd: session.cwd, planName, event: "review_approved", currentStatus: "draft" });
    await harness.compact();
    assertEquals(await harness.injected(), "");
});

test("unfinished retained in-place work can reread its Plan before a report exists", async () => {
    const session = await hostedSession(null);
    await withRetainedPlanFixture(session.cwd, async () => {
        const planName = "old-in-place";
        const planId = crypto.randomUUID();
        await seedPlan(session.cwd, planName, "# Original retained Plan", {
            planId,
            status: "in_progress",
            executionMode: "non_git_in_place",
        });
        const before = await checkoutPlanDocuments.open(session.cwd).load(planName);
        assert(before);
        const workflow = {
            planName,
            triageMeta: { planId, revision: before.revision },
            executionAgent: "engineer" as const,
            projectRoot: session.cwd,
            executionCwd: session.cwd,
            executionStarted: true,
            executionMode: "non_git_in_place" as const,
        };
        session.setActiveExecutionWorkflow(workflow);
        const harness = setup({ agentName: "plan-engineer", hostedSession: session });
        await harness.compact();
        assertStringIncludes(await harness.injected(), "# Original retained Plan");
        assertEquals((await checkoutPlanDocuments.open(session.cwd).load(planName))?.revision, before.revision);

        session.setActiveExecutionWorkflow({ ...workflow, triageMeta: { ...workflow.triageMeta, revision: "old" } });
        await harness.compact();
        assert(!(await harness.injected()).includes("Original retained Plan"));
    });
});

test("a revisionless Session withholds a retained Plan that acquired an in-place attempt", async () => {
    const session = await hostedSession(null);
    await withRetainedPlanFixture(session.cwd, async () => {
        const planName = "new-in-place";
        const planId = crypto.randomUUID();
        await seedPlan(session.cwd, planName, "# New reserved Plan body", { planId, classification: "PLANNED_CHANGE" });
        await approvePlanForExecution(session.cwd, planName);
        workflowExecutionPreferences.rememberNonGitConsent(session.cwd, "featurePlan");
        const plan = await openCheckoutWorkflow({ cwd: session.cwd, planName, planId });
        const bound = (await plan.startOrResume({ executionCheckout: session.cwd })).state;
        assert(bound.inPlaceAttemptId);
        const persisted = await checkoutPlanDocuments.open(session.cwd).load(planName);
        assertEquals(persisted?.attrs.status, "in_progress");
        assertEquals(persisted?.attrs.inPlaceAttemptId, bound.inPlaceAttemptId);
        assertEquals(persisted?.attrs.retainedReviewExecution, undefined);
        session.setActiveExecutionWorkflow({
            planName,
            triageMeta: { planId },
            executionAgent: "engineer",
            projectRoot: session.cwd,
            executionCwd: session.cwd,
            executionStarted: true,
            executionMode: "non_git_in_place",
        });
        const harness = setup({ agentName: "plan-engineer", hostedSession: session });
        await harness.compact();
        assert(!(await harness.injected()).includes("New reserved Plan body"));
        assertEquals((await checkoutPlanDocuments.open(session.cwd).load(planName))?.revision, persisted?.revision);
    });
});

test("the injected message is appended without disturbing existing history", async () => {
    const harness = setup({
        agentName: "plan-engineer",
        hostedSession: await hostedSession({ planName: "some-plan" }),
    });
    const messages: AgentMessage[] = [baseMessage(), fauxAssistantMessage("working")];
    await harness.compact();

    const returned = await harness.context(messages);

    assertEquals(returned.length, messages.length + 1);
    assertEquals(returned.slice(0, messages.length), messages);
});

test("one compaction boundary re-anchors exactly once", async () => {
    const harness = setup({
        agentName: "plan-engineer",
        hostedSession: await hostedSession({ planName: "some-plan" }),
    });
    await harness.compact();

    assert((await harness.injected()) !== "", "the first request after compaction must carry the re-anchor");
    assertEquals(await harness.injected(), "", "the following request must be left alone");
});

test("an overflow-retried compaction does not arm the re-anchor", async () => {
    const harness = setup({
        agentName: "plan-engineer",
        hostedSession: await hostedSession({ planName: "some-plan" }),
    });

    // Overflow recovery compacts, then retries the aborted turn. Only the
    // settled boundary should produce a re-anchor, or one overflow injects twice.
    await harness.compact({ reason: "overflow", willRetry: true });
    assertEquals(await harness.injected(), "");

    await harness.compact({ reason: "overflow", willRetry: false });
    assert((await harness.injected()) !== "");
});

test("the active execution Plan wins over the planning workflow context", async () => {
    const harness = setup({
        agentName: "plan-engineer",
        hostedSession: await hostedSession({ planName: "executing-plan" }, "stale-planning-plan"),
    });
    await harness.compact();

    const text = await harness.injected();

    assertStringIncludes(text, "# Approved body for executing-plan");
    assert(!text.includes("stale-planning-plan"), "the planning context must not override the executing Plan");
});

test("a planning turn re-anchors from the recorded workflow Plan name", async () => {
    const harness = setup({
        agentName: "planner",
        hostedSession: await hostedSession(null, "docs/plans/drafted-plan.md"),
    });
    await harness.compact({ reason: "manual" });

    const text = await harness.injected();

    assertStringIncludes(text, "draft Plan");
    assertStringIncludes(text, "docs/plans/drafted-plan.md");
});

test("an Architect re-anchors on its Epic", async () => {
    const harness = setup({ agentName: "architect", hostedSession: await hostedSession(null, "some-epic") });
    await harness.compact();

    const text = await harness.injected();

    assertStringIncludes(text, "Epic");
    assertStringIncludes(text, "docs/plans/some-epic.md");
});

test("Reviewer-Feedback Engineer carries the open Review Issue Ledger", async () => {
    const ledger: ReviewLedger = {
        sequence: 2,
        items: [
            {
                id: "R1-1",
                openedInRound: 1,
                resolvedInRound: null,
                title: "Seam check never runs",
                requirement: "Verification Plan step 3",
                evidence: "No call site",
            },
            {
                id: "R1-2",
                openedInRound: 1,
                resolvedInRound: 1,
                title: "Already repaired",
                requirement: "",
                evidence: "",
            },
        ],
    };
    const harness = setup({
        agentName: "reviewer-feedback-engineer",
        hostedSession: await hostedSession({ planName: "repairing-plan", reviewLedger: ledger }),
    });
    await harness.compact();

    const text = await harness.injected();

    assertStringIncludes(text, "# Approved body for repairing-plan");
    assertStringIncludes(text, "R1-1");
    assertStringIncludes(text, "Seam check never runs");
    assert(!text.includes("R1-2"), "resolved items must not be reopened by the re-anchor");
});

test("a Delegated Agent Session is never re-anchored", async () => {
    const harness = setup({ agentName: "delegated", hostedSession: await hostedSession({ planName: "some-plan" }) });
    await harness.compact();

    assertEquals(await harness.injected(), "");
});

test("agents without a durable Plan artifact are not re-anchored", async () => {
    for (const agentName of ["reviewer", "slicer", "router", "guide"]) {
        const harness = setup({ agentName, hostedSession: await hostedSession({ planName: "some-plan" }) });
        await harness.compact();

        assertEquals(await harness.injected(), "", `${agentName} must not receive a Plan pointer`);
    }
});

test("no resolvable Plan name means no injection", async () => {
    const harness = setup({ agentName: "plan-engineer", hostedSession: await hostedSession(null, null) });
    await harness.compact();

    assertEquals(await harness.injected(), "");
});

test("a missing hostedSession leaves the request untouched", async () => {
    const harness = setup({ agentName: "plan-engineer", hostedSession: null });
    await harness.compact();

    assertEquals(await harness.injected(), "");
});

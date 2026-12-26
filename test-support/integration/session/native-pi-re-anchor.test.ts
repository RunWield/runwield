import { projects } from "@runwield/projects";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { planTriage, type ReviewLedger } from "@runwield/workflow/state";
import { after, test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { SessionManager, type SessionCompactEvent } from "@earendil-works/pi-coding-agent";
import { codingAgent } from "@runwield/pi-ai/coding-agent";
import {
    createNativePiExtensions,
    type NativePiExtensionOptions,
} from "@runwield/session-runtime/host/native-pi-hooks";
import { HostedSession } from "@runwield/session-runtime/host";
import { getCwd } from "@runwield/resources/home";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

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

after(() => {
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
        const project = await projects.open(projectRoot);
        const { plans } = openPlanStore(project);
        const draft = await plans.write({
            name: active.planName,
            body: `# Approved body for ${active.planName}

## Verification Plan

Run tests.`,
            settings: { summary: "SECRET FRONT MATTER" },
        });
        await plans.approve(draft.id, approvalHash(draft.body));
        const writer = await plans.lock(draft.id, "test execution");
        const plan = await plans.start(writer, undefined, { mode: "non_git_in_place" });
        await plans.unlock(writer);
        session.setActiveExecutionWorkflow({
            project,
            executionId: plan.state.executionId,
            planName: plan.name,
            triageMeta: planTriage(plan),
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

test("execution re-anchor withholds Plan text after the approved body changes", async () => {
    const session = await hostedSession({ planName: "edited-plan" });
    const project = await projects.open(session.cwd);
    const { plans } = openPlanStore(project);
    const plan = await plans.get("edited-plan");
    const harness = setup({ agentName: "plan-engineer", hostedSession: session });
    await harness.compact();
    assertStringIncludes(await harness.injected(), "# Approved body for edited-plan");

    writeFileSync(join(project.path, "plans", plan.name, "body.md"), "# Later unreviewed body");
    await harness.compact();
    assertEquals(await harness.injected(), "");
});

test("execution re-anchor requires the current execution ID", async () => {
    const session = await hostedSession({ planName: "active-plan" });
    const workflow = session.getActiveExecutionWorkflow();
    assert(workflow);
    const harness = setup({ agentName: "plan-engineer", hostedSession: session });
    for (const executionId of [undefined, crypto.randomUUID()]) {
        session.setActiveExecutionWorkflow({ ...workflow, executionId });
        await harness.compact();
        assertEquals(await harness.injected(), "");
    }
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
        hostedSession: await hostedSession(null, "drafted-plan"),
    });
    await harness.compact({ reason: "manual" });

    const text = await harness.injected();

    assertStringIncludes(text, "draft Plan");
    assertStringIncludes(text, "`drafted-plan`");
});

test("an Architect re-anchors on its Epic", async () => {
    const harness = setup({ agentName: "architect", hostedSession: await hostedSession(null, "some-epic") });
    await harness.compact();

    const text = await harness.injected();

    assertStringIncludes(text, "Epic");
    assertStringIncludes(text, "`some-epic`");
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
                status: "new",
                rejectionReason: "",
            },
            {
                id: "R1-2",
                openedInRound: 1,
                resolvedInRound: 1,
                title: "Already repaired",
                requirement: "",
                evidence: "",
                status: "fix_confirmed",
                rejectionReason: "",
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

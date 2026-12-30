import { workflowMetrics } from "@runwield/workflow/metrics";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { makeValidationProjectRoot } from "./validation-test-helpers.ts";
import type { ValidationLocalCIResult } from "@runwield/workflow/host-contract";
import { mkdir as fsMkdir, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { assertEquals, assertExists, assertStringIncludes } from "../../assertions.ts";
import {
    fauxAssistantMessage,
    fauxText,
    fauxToolCall,
    getCurrentSystemPrompt,
    getCurrentTools,
    type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { git } from "../../git-test-fixture.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import { listPendingTaskCompletions } from "@runwield/workflow/completion-outbox";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { RuntimeEventTypes, type SessionRuntimeEvent } from "@runwield/session-runtime/events";
import type { RuntimeInteractionRequest, RuntimeInteractionResponse } from "@runwield/session-runtime/interactions";
import { dispatchPostTriage, type DispatchPostTriageArgs } from "@runwield/session-runtime/host/interactive-workflow";
import { readLatestTriageOutcome } from "@runwield/session-runtime/host/workflow-results";
import { WORKFLOW_TOOL_EVENT_CUSTOM_TYPE, workflowEvents } from "@runwield/workflow/events";
import type { LocalCIPort } from "@runwield/session-runtime/mechanical-validation";

interface SessionFixture {
    events: SessionRuntimeEvent[];
    hostedSession: HostedSession;
    sessionManager: SessionManager;
}

interface LocalCIFixture {
    calls: string[];
    port: LocalCIPort;
}

type InteractionHandler = (request: RuntimeInteractionRequest) => RuntimeInteractionResponse;

function createSessionFixture(projectRoot: string, interaction?: InteractionHandler): SessionFixture {
    const sessionManager = SessionManager.inMemory(projectRoot);
    const hostedSession = new HostedSession({
        id: `orchestrator-${crypto.randomUUID()}`,
        cwd: projectRoot,
        interactionAdapter: {
            requestInteraction: (request) =>
                interaction?.(request) ?? { outcome: "canceled", message: "Fixture supplied no interaction answer." },
        },
    });
    hostedSession.setRootSessionManager(sessionManager);
    const events: SessionRuntimeEvent[] = [];
    hostedSession.setEventSink((event: SessionRuntimeEvent) => events.push(event));
    return { events, hostedSession, sessionManager };
}

function defineLocalCIFixture(results: ValidationLocalCIResult[] = []): LocalCIFixture {
    const remaining = [...results];
    const calls: string[] = [];
    return {
        calls,
        port: {
            run: ({ cwd }) => {
                calls.push(cwd);
                const result = remaining.shift();
                if (!result) throw new Error("Local CI fixture was called unexpectedly or exhausted");
                return Promise.resolve(result);
            },
        },
    };
}

function taskCompleted(summary: string, noRepoChanges?: boolean): ReturnType<typeof fauxAssistantMessage> {
    return fauxAssistantMessage(
        fauxToolCall("task_completed", {
            message: summary,
            ...(noRepoChanges ? { noRepoChanges: true } : {}),
        }),
    );
}

function publishPlanOutcome(
    hostedSession: HostedSession,
    outcome: "approved_execute" | "approved_decompose",
    planName: string,
): void {
    workflowEvents(hostedSession).publish({
        toolCallId: `plan-${crypto.randomUUID()}`,
        kind: "plan_review",
        payload: { outcome, planName },
    });
}

function triageToolResult(
    details: DispatchPostTriageArgs["triage"],
): ToolResultMessage<DispatchPostTriageArgs["triage"]> {
    return {
        role: "toolResult",
        toolCallId: crypto.randomUUID(),
        toolName: "triage_report",
        content: [{ type: "text", text: "Triage recorded." }],
        details,
        isError: false,
        timestamp: Date.now(),
    };
}

async function initializeGitProject(projectRoot: string): Promise<void> {
    await git(projectRoot, ["init", "-b", "main"]);
    await git(projectRoot, ["config", "user.email", "test@example.com"]);
    await git(projectRoot, ["config", "user.name", "RunWield Test"]);
    await fsWriteFile(`${projectRoot}/README.md`, "fixture\n");
    await git(projectRoot, ["add", "."]);
    await git(projectRoot, ["commit", "-m", "fixture: initial project"]);
}

test("readLatestTriageOutcome normalizes the latest current-turn report", () => {
    const messages: AgentMessage[] = [
        triageToolResult({
            routingIntent: "QUICK_FIX",
            complexity: "LOW",
            summary: "old",
        }),
        triageToolResult({
            routingIntent: "PLANNED_CHANGE",
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            summary: "current",
            sessionName: "current feature",
        }),
    ];

    assertEquals(readLatestTriageOutcome(messages, 1), {
        routingIntent: "PLANNED_CHANGE",
        classification: "PLANNED_CHANGE",
        complexity: "MEDIUM",
        summary: "current",
        sessionName: "current feature",
    });
});

test("readLatestTriageOutcome normalizes a report without affectedPaths", () => {
    const messages: AgentMessage[] = [
        triageToolResult({
            routingIntent: "PLANNED_CHANGE",
            classification: "PLANNED_CHANGE",
            complexity: "HIGH",
            summary: "planned without paths",
            sessionName: "plan without paths",
        }),
    ];

    assertEquals(readLatestTriageOutcome(messages), {
        routingIntent: "PLANNED_CHANGE",
        classification: "PLANNED_CHANGE",
        complexity: "HIGH",
        summary: "planned without paths",
        sessionName: "plan without paths",
    });
});

test("readLatestTriageOutcome ignores reports before the current turn", () => {
    const messages: AgentMessage[] = [
        triageToolResult({
            classification: "OPERATION",
            complexity: "LOW",
            summary: "old operation",
        }),
        fauxAssistantMessage(fauxText("No triage report this turn.")),
    ];

    assertEquals(readLatestTriageOutcome(messages, 1), null);
});

test("dispatchPostTriage routes conversational intents through real Agent sessions", async () => {
    await withRuntimeCommandFixture("orchestrator-conversation-", async ({ projectRoot, setModelMessages }) => {
        await setCustomSetting("workflowMetrics", true, "project", projectRoot);
        setModelMessages([
            fauxAssistantMessage(fauxText("Guide answer.")),
            fauxAssistantMessage(fauxText("Ideator response.")),
        ]);
        const guide = createSessionFixture(projectRoot);
        const ideator = createSessionFixture(projectRoot);
        const ci = defineLocalCIFixture();

        await dispatchPostTriage({
            hostedSession: guide.hostedSession,
            triage: {
                routingIntent: "INQUIRY",
                complexity: "LOW",
                summary: "answer a question",
            },
            userRequest: "Where is routing configured?",
            images: [],
            sessionManager: guide.sessionManager,
            localCI: ci.port,
        });
        await dispatchPostTriage({
            hostedSession: ideator.hostedSession,
            triage: {
                routingIntent: "IDEATION",
                complexity: "LOW",
                summary: "explore an idea",
            },
            userRequest: "Explore provider options.",
            images: [],
            sessionManager: ideator.sessionManager,
            localCI: ci.port,
        });

        assertEquals(
            [guide.hostedSession.getRootAgentName(), ideator.hostedSession.getRootAgentName()],
            ["guide", "ideator"],
        );
        assertEquals(ci.calls, []);
        const metrics = (await fsReadFile(workflowMetrics.projects.journalPath(projectRoot), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        assertEquals(
            metrics.filter((metric) => metric.event === "dispatch_selected").map((metric) => metric.agentName),
            ["guide", "ideator"],
        );
        await guide.hostedSession.dispose();
        await ideator.hostedSession.dispose();
    });
});

test("OPERATION completion stays with Operator without validation", async () => {
    await withRuntimeCommandFixture("orchestrator-operation-", async ({ projectRoot, setModelMessages }) => {
        setModelMessages([taskCompleted("Repository status inspected.")]);
        const fixture = createSessionFixture(projectRoot);
        const ci = defineLocalCIFixture();

        await dispatchPostTriage({
            hostedSession: fixture.hostedSession,
            triage: {
                routingIntent: "OPERATION",
                complexity: "LOW",
                summary: "show status",
            },
            userRequest: "Show git status.",
            images: [],
            sessionManager: fixture.sessionManager,
            localCI: ci.port,
        });

        assertEquals(fixture.hostedSession.getRootAgentName(), "operator");
        assertEquals(ci.calls, []);
        const records = fixture.hostedSession.getWorkflowEventJournalReader()?.read(WORKFLOW_TOOL_EVENT_CUSTOM_TYPE);
        assertExists(records);
        const accepted = records.find(
            (entry) => entry.state === "accepted" && "kind" in entry && entry.kind === "task_completed",
        );
        assertExists(accepted);
        const completionId = "eventId" in accepted ? accepted.eventId : undefined;
        assertEquals(typeof completionId, "string");
        assertEquals(
            records.some((entry) => entry.state === "settled" && "eventId" in entry && entry.eventId === completionId),
            true,
        );
        await fixture.hostedSession.dispose();
    });
});

test("QUICK_FIX completion runs real Mechanical Validation around the CI port", async () => {
    await withRuntimeCommandFixture("orchestrator-quick-fix-", async ({ projectRoot, setModelMessages }) => {
        await initializeGitProject(projectRoot);
        await workflowExecutionPreferences.update(projectRoot, "project", {
            key: "generateManualQaChecklist",
            enabled: true,
        });
        setModelMessages([
            taskCompleted("Updated the settings save action."),
            fauxAssistantMessage(
                fauxToolCall("manual_qa_completed", {
                    checklistMarkdown: "Manual verification steps\n- [ ] Save settings and reload.",
                }),
            ),
        ]);
        const fixture = createSessionFixture(projectRoot);
        const ci = defineLocalCIFixture([
            { kind: "completed", check: { coverage: "full" }, exitCode: 0, output: "ok" },
        ]);

        await dispatchPostTriage({
            hostedSession: fixture.hostedSession,
            triage: {
                routingIntent: "QUICK_FIX",
                complexity: "LOW",
                summary: "small fix",
                sessionName: "settings-save",
            },
            userRequest: "Fix settings persistence.",
            images: [],
            sessionManager: fixture.sessionManager,
            localCI: ci.port,
        });

        assertEquals(ci.calls, [projectRoot]);
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.triageMeta?.classification, "QUICK_FIX");
        assertEquals(fixture.hostedSession.getRootAgentName(), "engineer");
        assertEquals(listPendingTaskCompletions(fixture.hostedSession), []);
        assertEquals(
            fixture.sessionManager
                .getBranch()
                .some((entry) => entry.type === "custom" && entry.customType === "runwield.manual_qa_checklist"),
            true,
        );
        await fixture.hostedSession.dispose();
    });
});

test("QUICK_FIX routing preserves an unfinished Mechanical Validation repair", async () => {
    await withRuntimeCommandFixture("orchestrator-quick-fix-repair-", async ({ projectRoot, setModelMessages }) => {
        await initializeGitProject(projectRoot);
        setModelMessages([
            taskCompleted("Updated the settings save action."),
            fauxAssistantMessage(fauxText("Repair blocked by a missing dependency.")),
        ]);
        const fixture = createSessionFixture(projectRoot);
        const ci = defineLocalCIFixture([
            { kind: "completed", check: { coverage: "full" }, exitCode: 1, output: "dependency missing" },
        ]);
        try {
            await dispatchPostTriage({
                hostedSession: fixture.hostedSession,
                triage: {
                    routingIntent: "QUICK_FIX",
                    complexity: "LOW",
                    summary: "settings persistence",
                    sessionName: "settings-save",
                },
                userRequest: "Fix settings persistence.",
                sessionManager: fixture.sessionManager,
                localCI: ci.port,
            });

            const active = fixture.hostedSession.getActiveExecutionWorkflow();
            assertEquals(ci.calls, [projectRoot]);
            assertEquals(active?.validationContinuation, true);
            assertEquals(active?.triageMeta.summary, "settings persistence");
            assertEquals(active?.manualQaName, "settings-save");
            assertStringIncludes(active?.manualQaContext ?? "", "Fix settings persistence.");
            assertEquals(listPendingTaskCompletions(fixture.hostedSession), []);
        } finally {
            await fixture.hostedSession.dispose();
        }
    });
});

for (const routingIntent of ["OPERATION", "QUICK_FIX"] as const) {
    test(`${routingIntent} does not claim an earlier completion when the fresh turn stops without a report`, async () => {
        await withRuntimeCommandFixture("orchestrator-stale-completion-", async ({ projectRoot, setModelMessages }) => {
            await initializeGitProject(projectRoot);
            setModelMessages([fauxAssistantMessage(fauxText("I did not complete the new request."))]);
            const fixture = createSessionFixture(projectRoot);
            const ci = defineLocalCIFixture();
            if (routingIntent === "QUICK_FIX") fixture.hostedSession.beginTurn("shared-runtime-turn");
            const existing = workflowEvents(fixture.hostedSession).publish({
                toolCallId: "earlier-call",
                kind: "task_completed",
                payload: {
                    outcome: "task_completed",
                    agentName: routingIntent === "OPERATION" ? "operator" : "engineer",
                    message: "The earlier request was completed.",
                },
            });

            await dispatchPostTriage({
                hostedSession: fixture.hostedSession,
                triage: { routingIntent, complexity: "LOW", summary: "distinct request" },
                userRequest: "Handle a different request.",
                images: [],
                sessionManager: fixture.sessionManager,
                localCI: ci.port,
            });

            const [pending] = workflowEvents(fixture.hostedSession).pending();
            assertEquals(pending?.eventId, existing.eventId);
            assertEquals(pending?.claimed, false);
            assertEquals(ci.calls, []);
            await fixture.hostedSession.dispose();
        });
    });
}

test("QUICK_FIX keeps its real workflow when Engineer stops before task_completed", async () => {
    await withRuntimeCommandFixture("orchestrator-quick-fix-paused-", async ({ projectRoot, setModelMessages }) => {
        await initializeGitProject(projectRoot);
        setModelMessages([fauxAssistantMessage(fauxText("I need another turn."))]);
        const fixture = createSessionFixture(projectRoot);
        const ci = defineLocalCIFixture();

        await dispatchPostTriage({
            hostedSession: fixture.hostedSession,
            triage: {
                routingIntent: "QUICK_FIX",
                complexity: "LOW",
                summary: "small fix",
            },
            userRequest: "Fix settings persistence.",
            images: [],
            sessionManager: fixture.sessionManager,
            localCI: ci.port,
        });

        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.planName, "quick-fix");
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.executionAgent, "engineer");
        assertEquals(ci.calls, []);
        const statusMessages = fixture.events
            .filter((event) => event.type === RuntimeEventTypes.SYSTEM_STATUS)
            .map((event) => event.message);
        assertEquals(statusMessages, []);
        await fixture.hostedSession.dispose();
    });
});

test("OPERATION emits no blocker status when Operator ends a turn without task_completed", async () => {
    await withRuntimeCommandFixture("orchestrator-operation-prose-exit-", async ({ projectRoot, setModelMessages }) => {
        await initializeGitProject(projectRoot);
        setModelMessages([fauxAssistantMessage(fauxText("Please confirm before I proceed."))]);
        const fixture = createSessionFixture(projectRoot);
        const ci = defineLocalCIFixture();

        await dispatchPostTriage({
            hostedSession: fixture.hostedSession,
            triage: {
                routingIntent: "OPERATION",
                complexity: "LOW",
                summary: "Update local config",
            },
            userRequest: "Update my model preset.",
            images: [],
            sessionManager: fixture.sessionManager,
            localCI: ci.port,
        });

        assertEquals(ci.calls, []);
        assertEquals(fixture.hostedSession.getRootAgentName(), "operator");
        const assistantText = fixture.events
            .filter((event) => event.type === RuntimeEventTypes.ASSISTANT_TEXT_DELTA)
            .map((event) => event.delta)
            .join("");
        assertStringIncludes(assistantText, "Please confirm before I proceed.");
        const statusMessages = fixture.events
            .filter((event) => event.type === RuntimeEventTypes.SYSTEM_STATUS)
            .map((event) => event.message);
        assertEquals(statusMessages, []);
        await fixture.hostedSession.dispose();
    });
});

test("QUICK_FIX skips Mechanical Validation when noRepoChanges is true and rearms for later edits", async () => {
    await withRuntimeCommandFixture("orchestrator-quick-fix-no-repo-", async ({ projectRoot, setModelMessages }) => {
        await initializeGitProject(projectRoot);
        await setCustomSetting(
            "verification_command",
            process.platform === "win32"
                ? `"${process.execPath}" ${"--eval"} "process.exit(0)"`
                : `'${process.execPath.replaceAll("'", "'\"'\"'")}' ${"--eval"} 'process.exit(0)'`,
            "project",
            projectRoot,
        );
        setModelMessages([taskCompleted("Built gitignored HTML artifact.", true)]);
        const fixture = createSessionFixture(projectRoot);
        const ci = defineLocalCIFixture();

        await dispatchPostTriage({
            hostedSession: fixture.hostedSession,
            triage: {
                routingIntent: "QUICK_FIX",
                complexity: "LOW",
                summary: "Create graph artifact",
                sessionName: "menu-graph",
            },
            userRequest: "Create an HTML graph under artifacts/.",
            images: [],
            sessionManager: fixture.sessionManager,
            localCI: ci.port,
        });

        const rearmed = fixture.hostedSession.getActiveExecutionWorkflow();
        assertEquals(ci.calls, []);
        assertEquals(rearmed?.triageMeta?.classification, "QUICK_FIX");
        assertEquals(rearmed?.executionStarted, true);
        assertEquals(rearmed?.validationContinuation, undefined);
        assertEquals(fixture.hostedSession.getRootAgentName(), "engineer");
        assertEquals(listPendingTaskCompletions(fixture.hostedSession), []);
        const statusMessages = fixture.events
            .filter((event) => event.type === RuntimeEventTypes.SYSTEM_STATUS)
            .map((event) => event.message);
        assertEquals(
            statusMessages.some((message) => message.includes("Mechanical Validation skipped")),
            true,
        );

        const activeHandler = fixture.hostedSession.getActiveOnMessage();
        assertExists(activeHandler);
        setModelMessages([taskCompleted("Edited repository source.")]);
        await activeHandler("Now edit the code.", [], fixture.sessionManager);
        assertEquals(
            fixture.events.filter((event) => event.type === RuntimeEventTypes.TOOL_START && event.toolName === "bash")
                .length,
            1,
        );
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.triageMeta?.classification, "QUICK_FIX");
        assertEquals(listPendingTaskCompletions(fixture.hostedSession), []);
        await fixture.hostedSession.dispose();
    });
});

test("non-Git Quick Fix requests its own consent when only Plan execution is approved", async () => {
    await withRuntimeCommandFixture("orchestrator-quick-fix-cancel-", async ({ projectRoot }) => {
        workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
        const interactions: RuntimeInteractionRequest[] = [];
        const fixture = createSessionFixture(projectRoot, (request) => {
            interactions.push(request);
            return { outcome: "canceled" };
        });
        const ci = defineLocalCIFixture();

        await dispatchPostTriage({
            hostedSession: fixture.hostedSession,
            triage: {
                routingIntent: "QUICK_FIX",
                complexity: "LOW",
                summary: "small fix",
            },
            userRequest: "Fix settings persistence.",
            images: [],
            sessionManager: fixture.sessionManager,
            localCI: ci.port,
        });

        assertEquals(interactions.length, 1);
        const [approval] = interactions;
        if (approval.type !== "select") throw new Error(`Unexpected approval type ${approval.type}.`);
        assertStringIncludes(approval.prompt, "QUICK_FIX");
        assertEquals(
            approval.options?.map(({ value }) => value),
            ["proceed", "cancel"],
        );
        assertEquals(workflowExecutionPreferences.hasNonGitConsent(projectRoot, "featurePlan"), true);
        assertEquals(workflowExecutionPreferences.hasNonGitConsent(projectRoot, "quickFix"), false);
        assertEquals(fixture.hostedSession.getRootAgentName(), null);
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow(), null);
        assertEquals(ci.calls, []);
        await fixture.hostedSession.dispose();
    });
});

test("planned work with no Plan declaration stays with the real Planner", async () => {
    await withRuntimeCommandFixture("orchestrator-planning-paused-", async ({ projectRoot, setModelMessages }) => {
        setModelMessages([fauxAssistantMessage(fauxText("I need more requirements before writing the Plan."))]);
        const fixture = createSessionFixture(projectRoot);
        const ci = defineLocalCIFixture();

        await dispatchPostTriage({
            hostedSession: fixture.hostedSession,
            triage: {
                routingIntent: "PLANNED_CHANGE",
                classification: "PLANNED_CHANGE",
                complexity: "MEDIUM",
                summary: "plan a feature",
            },
            userRequest: "Build the feature.",
            images: [],
            sessionManager: fixture.sessionManager,
            localCI: ci.port,
        });

        assertEquals(fixture.hostedSession.getRootAgentName(), "planner");
        assertEquals(await openPlanStore(await projects.open(projectRoot)).plans.list(), []);
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow(), null);
        assertEquals(ci.calls, []);
        await fixture.hostedSession.dispose();
    });
});

test("Router-to-Planner dispatch sends Planner system instructions despite Router transcript history", async () => {
    await withRuntimeCommandFixture(
        "orchestrator-planner-prompt-",
        async ({ projectRoot, setModelResponseFactory }) => {
            let systemPrompt = "";
            let modelMessages = "";
            setModelResponseFactory((context) => {
                systemPrompt = getCurrentSystemPrompt(context.messages);
                modelMessages = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("I need more requirements before writing the Plan."));
            });
            const fixture = createSessionFixture(projectRoot);
            fixture.sessionManager.appendMessage({
                role: "assistant",
                content: [{ type: "text", text: "I am the Router. My only job is routing." }],
                api: "runtime-command-faux",
                provider: "runtime-command-fixture",
                model: "fixture-model",
                usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop",
                timestamp: Date.now(),
            });

            try {
                await dispatchPostTriage({
                    hostedSession: fixture.hostedSession,
                    triage: {
                        routingIntent: "PLANNED_CHANGE",
                        classification: "PLANNED_CHANGE",
                        complexity: "MEDIUM",
                        summary: "plan a feature",
                    },
                    userRequest: "Build the feature.",
                    images: [],
                    sessionManager: fixture.sessionManager,
                    localCI: defineLocalCIFixture().port,
                });

                assertStringIncludes(systemPrompt, "You are the Planner");
                assertEquals(systemPrompt.includes("Your ONLY job is to identify the Routing Intent"), false);
                assertStringIncludes(modelMessages, "I am the Router. My only job is routing.");
                assertEquals(modelMessages.includes("You are now Planner."), false);
                assertEquals(modelMessages.includes("## Active RunWield Agent"), false);
                assertStringIncludes(modelMessages, "## Triage Report");
            } finally {
                await fixture.hostedSession.dispose();
            }
        },
    );
});

test("PROJECT approval runs the real readiness transition and Slicer", async () => {
    await withRuntimeCommandFixture("orchestrator-project-", async ({ projectRoot, setModelMessages }) => {
        await makeValidationProjectRoot(
            "epic-a",
            {
                classification: "PROJECT",
                complexity: "HIGH",
                summary: "Epic A",
                affectedPaths: ["src/project.ts"],
                status: "ready_for_decomposition",
            },
            "# Epic A",
            projectRoot,
        );
        const fixture = createSessionFixture(projectRoot, (request) => {
            if (request.type !== "plan_review") return { outcome: "canceled" };
            return {
                outcome: "accepted",
                _meta: { approved: true, approvalAction: "decompose" },
            };
        });
        setModelMessages([
            fauxAssistantMessage(fauxText("Plan submitted for decomposition.")),
            fauxAssistantMessage(fauxText("I am ready to decompose this Epic.")),
        ]);
        publishPlanOutcome(fixture.hostedSession, "approved_decompose", "epic-a");
        const ci = defineLocalCIFixture();

        await dispatchPostTriage({
            hostedSession: fixture.hostedSession,
            triage: {
                routingIntent: "PROJECT",
                classification: "PROJECT",
                complexity: "HIGH",
                summary: "Epic A",
            },
            userRequest: "Design the project.",
            images: [],
            sessionManager: fixture.sessionManager,
            localCI: ci.port,
        });

        assertEquals(
            (await openPlanStore(await projects.open(projectRoot)).plans.get("epic-a")).state.status,
            "ready_for_decomposition",
        );
        assertEquals(fixture.hostedSession.getRootAgentName(), "slicer");
        assertEquals(ci.calls, []);
        await fixture.hostedSession.dispose();
    });
});

test("approved planned work executes through real lifecycle machinery and pauses with Plan Engineer", async () => {
    await withRuntimeCommandFixture("orchestrator-feature-", async ({ projectRoot, setModelMessages }) => {
        await makeValidationProjectRoot(
            "feature-a",
            {
                classification: "PLANNED_CHANGE",
                complexity: "MEDIUM",
                summary: "Feature A",
                affectedPaths: ["src/feature.ts"],
                status: "ready_for_work",
                executionAgent: "engineer",
            },
            "# Feature A",
            projectRoot,
        );
        const interactions: RuntimeInteractionRequest[] = [];
        const fixture = createSessionFixture(projectRoot, (request) => {
            interactions.push(request);
            if (request.type === "plan_review") {
                return { outcome: "accepted", _meta: { approved: true, approvalAction: "run" } };
            }
            if (request.type === "select") return { outcome: "selected", value: "proceed" };
            return { outcome: "canceled" };
        });
        setModelMessages([
            fauxAssistantMessage(fauxText("Plan submitted for execution.")),
            fauxAssistantMessage(fauxText("Execution is paused before completion.")),
        ]);
        publishPlanOutcome(fixture.hostedSession, "approved_execute", "feature-a");
        const ci = defineLocalCIFixture();

        await dispatchPostTriage({
            hostedSession: fixture.hostedSession,
            triage: {
                routingIntent: "PLANNED_CHANGE",
                classification: "PLANNED_CHANGE",
                complexity: "MEDIUM",
                summary: "Feature A",
            },
            userRequest: "Build Feature A.",
            images: [],
            sessionManager: fixture.sessionManager,
            localCI: ci.port,
        });

        const plan = await openPlanStore(await projects.open(projectRoot)).plans.get("feature-a");
        assertEquals(plan.state.status, "in_progress");
        assertEquals(plan.state.execution?.mode, "non_git_in_place");
        assertEquals(fixture.hostedSession.getRootAgentName(), "plan-engineer");
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.planName, "feature-a");
        assertEquals(
            interactions.map((request) => request.type),
            ["select"],
        );
        assertEquals(ci.calls, []);
        await fixture.hostedSession.dispose();
    });
});

test("a Pair checkpoint keeps Plan Engineer active while waiting for feedback", async () => {
    await withRuntimeCommandFixture("orchestrator-pair-", async ({ projectRoot, setModelMessages }) => {
        await makeValidationProjectRoot(
            "feature-a",
            {
                classification: "PLANNED_CHANGE",
                complexity: "MEDIUM",
                summary: "Feature A",
                affectedPaths: ["src/feature.ts"],
                status: "ready_for_work",
                executionAgent: "engineer",
                collaborationRecommendation: "pair",
            },
            "# Feature A",
            projectRoot,
        );
        const interactions: RuntimeInteractionRequest[] = [];
        const fixture = createSessionFixture(projectRoot, (request) => {
            interactions.push(request);
            if (request.type === "plan_review") {
                return { outcome: "accepted", _meta: { approved: true, approvalAction: "run" } };
            }
            if (request.type === "select") return { outcome: "selected", value: "proceed" };
            return { outcome: "canceled" };
        });
        setModelMessages([
            fauxAssistantMessage(fauxText("Plan submitted for execution.")),
            fauxAssistantMessage(fauxToolCall("pair_checkpoint", { action: "report", summary: "Increment ready." })),
        ]);
        publishPlanOutcome(fixture.hostedSession, "approved_execute", "feature-a");
        const ci = defineLocalCIFixture();

        await dispatchPostTriage({
            hostedSession: fixture.hostedSession,
            triage: {
                routingIntent: "PLANNED_CHANGE",
                classification: "PLANNED_CHANGE",
                complexity: "MEDIUM",
                summary: "Feature A",
            },
            userRequest: "Build Feature A.",
            images: [],
            sessionManager: fixture.sessionManager,
            localCI: ci.port,
        });

        const plan = await openPlanStore(await projects.open(projectRoot)).plans.get("feature-a");
        assertEquals(plan.state.status, "in_progress");
        assertEquals(plan.state.execution?.mode, "non_git_in_place");
        assertEquals(fixture.hostedSession.getRootAgentName(), "plan-engineer");
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.planName, "feature-a");
        assertEquals(
            interactions.map((request) => request.type),
            ["select"],
        );
        assertEquals(fixture.hostedSession.getActiveExecutionWorkflow()?.pairCheckpointCount, 1);
        assertEquals(ci.calls, []);
        await fixture.hostedSession.dispose();
    });
});

for (const enabled of [false, true]) {
    test(`a standalone Plan delivers with Manual QA ${enabled ? "on" : "unset"}`, async () => {
        await withRuntimeCommandFixture(
            "orchestrator-feature-validated-",
            async ({ projectRoot, setModelResponseFactories }) => {
                await fsMkdir(`${projectRoot}/.wld`, { recursive: true });
                await fsWriteFile(
                    `${projectRoot}/.wld/settings.json`,
                    JSON.stringify({
                        codereview: "none",
                        workRecords: { autoGenerateOnPlanCompletion: !enabled },
                        ...(enabled ? { generateManualQaChecklist: true } : {}),
                    }),
                );
                await makeValidationProjectRoot(
                    "feature-validated",
                    {
                        classification: "PLANNED_CHANGE",
                        complexity: "MEDIUM",
                        summary: "Validated Feature",
                        collaborationRecommendation: "autonomous",
                        affectedPaths: ["implemented.txt"],
                        status: "ready_for_work",
                        executionAgent: "engineer",
                    },
                    "# Validated Feature",
                    projectRoot,
                );
                const fixture = createSessionFixture(projectRoot, (request) => {
                    if (request.type === "plan_review") {
                        return { outcome: "accepted", _meta: { approved: true, approvalAction: "run" } };
                    }
                    if (request.type === "select") return { outcome: "selected", value: "proceed" };
                    return { outcome: "canceled" };
                });
                let qaPrompts = 0;
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxText("Plan submitted for execution.")),
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("write", {
                                path: "implemented.txt",
                                content: "implemented\n",
                            }),
                        ),
                    () => taskCompleted("Implemented and checked the fixture feature."),
                    () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
                    ({ messages }) => {
                        if (getCurrentTools(messages).some(({ name }) => name === "manual_qa_completed")) {
                            qaPrompts++;
                            return fauxAssistantMessage(
                                fauxToolCall("manual_qa_completed", {
                                    checklistMarkdown: "Manual verification steps\n- [ ] Inspect implemented.txt.",
                                }),
                            );
                        }
                        return fauxAssistantMessage(
                            fauxToolCall("work_record_completed", {
                                title: "Validated Feature",
                                summary: "Delivered implemented.txt after verification.",
                            }),
                        );
                    },
                ]);
                publishPlanOutcome(fixture.hostedSession, "approved_execute", "feature-validated");
                const ci = defineLocalCIFixture([
                    { kind: "completed", check: { coverage: "full" }, exitCode: 0, output: "fixture CI passed" },
                ]);

                const result = await dispatchPostTriage({
                    hostedSession: fixture.hostedSession,
                    triage: {
                        routingIntent: "PLANNED_CHANGE",
                        classification: "PLANNED_CHANGE",
                        complexity: "MEDIUM",
                        summary: "Validated Feature",
                    },
                    userRequest: "Build and validate the feature.",
                    images: [],
                    sessionManager: fixture.sessionManager,
                    localCI: ci.port,
                });

                assertEquals(result?.kind, "verified");
                const { plans, workRecords } = openPlanStore(await projects.open(projectRoot));
                const plan = await plans.get("feature-validated");
                assertEquals(plan.state.status, "verified");
                assertExists(await plans.deliveryReport(plan.id));
                const records = await workRecords.list();
                assertEquals(
                    records.map(({ planIds }) => planIds),
                    enabled ? [] : [[plan.id]],
                );
                assertEquals(qaPrompts, enabled ? 1 : 0);
                const messages = fixture.events.flatMap((event) =>
                    event.type === "system_status" ? [event.message] : [],
                );
                assertEquals(messages.includes("Generating the manual QA test list..."), enabled);
                assertEquals(
                    messages.some((message) => message.includes("could not make the test list")),
                    false,
                );
                assertEquals(await fsReadFile(`${projectRoot}/implemented.txt`, "utf8"), "implemented\n");
                assertEquals(ci.calls, [projectRoot]);
                assertEquals(
                    fixture.sessionManager
                        .getBranch()
                        .some(
                            (entry) => entry.type === "custom" && entry.customType === "runwield.manual_qa_checklist",
                        ),
                    enabled,
                );
                await fixture.hostedSession.dispose();
            },
        );
    });
}

test("Router session names are persisted and emitted before specialist dispatch", async () => {
    await withRuntimeCommandFixture("orchestrator-session-name-", async ({ projectRoot, setModelMessages }) => {
        setModelMessages([fauxAssistantMessage(fauxText("Guide answer."))]);
        const fixture = createSessionFixture(projectRoot);
        const ci = defineLocalCIFixture();

        await dispatchPostTriage({
            hostedSession: fixture.hostedSession,
            triage: {
                routingIntent: "INQUIRY",
                complexity: "LOW",
                summary: "question",
                sessionName: "terminal titles",
            },
            userRequest: "How should titles work?",
            images: [],
            sessionManager: fixture.sessionManager,
            localCI: ci.port,
        });

        assertEquals(fixture.sessionManager.getSessionName(), "terminal titles");
        const renamed = fixture.events.find((event) => event.type === "session_renamed");
        assertEquals(renamed?.type === "session_renamed" ? renamed.name : null, "terminal titles");
        assertEquals(fixture.hostedSession.getRootAgentName(), "guide");
        await fixture.hostedSession.dispose();
    });
});

test("dispatch only mutates the supplied HostedSession", async () => {
    await withRuntimeCommandFixture("orchestrator-session-scope-", async ({ projectRoot, setModelMessages }) => {
        setModelMessages([fauxAssistantMessage(fauxText("Scoped guide answer."))]);
        const target = createSessionFixture(projectRoot);
        const other = createSessionFixture(projectRoot);
        const ci = defineLocalCIFixture();

        await dispatchPostTriage({
            hostedSession: target.hostedSession,
            triage: {
                routingIntent: "INQUIRY",
                complexity: "LOW",
                summary: "question",
            },
            userRequest: "Answer only here.",
            images: [],
            sessionManager: target.sessionManager,
            localCI: ci.port,
        });

        assertEquals(target.hostedSession.getRootAgentName(), "guide");
        assertEquals(other.hostedSession.getRootAgentName(), null);
        await target.hostedSession.dispose();
        await other.hostedSession.dispose();
    });
});

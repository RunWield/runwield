import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { git } from "../../../../test-support/git-test-fixture.ts";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { writeFile, readFile } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio";
import { attachedValidationFixture } from "./validation-test-fixture.ts";
import { CLI_PATH, EVIDENCE, readRecordBytes, withProject } from "./attached-test-fixture.ts";
import { conversation, reviewApi, sendChat } from "./review-chat-test-fixture.ts";

import { readReviewPagePayload } from "../../../../test-support/browser-review/scripted-review-browser.ts";

import type {
    AttachedJsonObject,
    AttachedOperationName,
    AttachedOperationResult,
    AttachedWorkflowView,
} from "@runwield/workflow/attached-operations";

test("cold Attached MCP lists tools and serves instructions without loading native execution or browser review", async () => {
    await withProject(async (root) => {
        const monitor = join(root, "monitor.ts");
        const loads = join(root, "loads");
        await writeFile(
            monitor,
            String.raw`
import { plugin } from "bun";
import { appendFileSync, readFileSync } from "node:fs";
plugin({ name: "guard-cold-attached-imports", setup(build) {
    build.onLoad({ filter: /\/apps\/cli\/cmd\/attached\/mcp\.ts$/ }, ({ path }) => {
        appendFileSync(${JSON.stringify(loads)}, "mcp\n");
        return { contents: readFileSync(path, "utf8"), loader: "ts" };
    });
    const forbidden = /\/(?:packages\/browser-review\/review-launcher\.ts|packages\/session-runtime\/(?:hosted-session|native-session|native-agent-turns|claude-cli\/host)\.ts|node_modules\/@earendil-works\/(?:pi-coding-agent|pi-agent-core)\/.*\.js)$/;
    build.onLoad({ filter: forbidden }, ({ path }) => {
        appendFileSync(${JSON.stringify(loads)}, path + "\n");
        throw new Error("Cold Attached MCP loaded " + path);
    });
} });
`,
        );
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: ["--preload", monitor, CLI_PATH, "attached", "mcp"],
            cwd: root,
            stderr: "inherit",
        });
        const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
        try {
            await client.connect(transport);
            assertEquals(client.getServerVersion()?.name, "runwield-attached");
            const { tools } = await client.listTools();
            assert(tools.some(({ name }) => name === "get_role_instructions"));
            const response = await client.callTool({
                name: "get_role_instructions",
                arguments: { role: "guide" },
            });
            assertEquals(response.isError ?? false, false);
            assertStringIncludes(JSON.stringify(response.structuredContent), "You are the Guide");
            assertEquals(await readFile(loads, "utf8"), "mcp\n");
        } finally {
            await client.close().catch(() => {});
            await transport.close().catch(() => {});
        }
    });
});

test("whole Attached delivery starts zero Core model sessions and excludes private host text from durable outcomes", async () => {
    const fixture = await attachedValidationFixture({ attrs: { workKind: "FEATURE", humanReviewMode: "always" } });
    const privateHostConversation = "PRIVATE_CLAUDE_CONVERSATION_8d25aacd";
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    let transport: StdioClientTransport | undefined;
    try {
        const marker = join(fixture.parent, "core-model-turns");
        const hosted = fileURLToPath(
            new URL("../../../../packages/session-runtime/hosted-session.ts", import.meta.url),
        );
        const nativeTurns = fileURLToPath(
            new URL("../../../../packages/session-runtime/native-agent-turns.ts", import.meta.url),
        );
        const nativeBuilders = fileURLToPath(
            new URL("../../../../packages/session-runtime/native-session.ts", import.meta.url),
        );
        const claudeBackend = fileURLToPath(
            new URL("../../../../packages/session-runtime/claude-cli/host.ts", import.meta.url),
        );
        const monitor = join(fixture.parent, "monitor.ts");
        await writeFile(marker, "");
        await writeFile(
            monitor,
            String.raw`
import { plugin } from "bun";
import { readFileSync } from "node:fs";
const signatures = new Map(${JSON.stringify([
                [hosted, [["HostedSession", "constructor(options: HostedSessionOptions) {"]]],
                [
                    nativeTurns,
                    [
                        [
                            "isolated Agent entry",
                            "export async function runIsolatedAgentSession(opts: RunIsolatedAgentSessionOptions): Promise<AgentMessage[]> {",
                        ],
                        ["in-memory Guide entry", "): Promise<InMemoryGuideResult> {"],
                    ],
                ],
                [
                    nativeBuilders,
                    [
                        ["Pi Session admission", "}: BuildAgentSessionOptions): Promise<BuildAgentSessionResult> {"],
                        [
                            "isolated Agent",
                            "export async function runIsolatedAgentSession(opts: RunIsolatedAgentSessionOptions): Promise<AgentMessage[]> {",
                        ],
                        ["in-memory Guide", "): Promise<InMemoryGuideResult> {"],
                    ],
                ],
                [claudeBackend, [["Claude CLI admission", "): Promise<ClaudeCliExecutionSession> {"]]],
            ])});
plugin({ name: "count-core-model-sessions", setup(build) {
    build.onLoad({ filter: /\/(?:packages\/session-runtime\/(?:hosted-session|native-agent-turns|native-session|claude-cli\/host))\.ts$/ }, ({path}) => {
        const probes = signatures.get(path);
        let source = readFileSync(path, "utf8");
        if (!probes) return { contents: source, loader: "ts" };
        for (const [label, signature] of probes) {
            if (!source.includes(signature)) throw new Error("Core turn monitor signature changed for " + label);
            source = source.replace(signature, signature + ' recordCoreTurn(' + ${JSON.stringify(JSON.stringify(marker))} + ', ' + JSON.stringify(label + "\n") + ');');
        }
        return { contents: 'import { appendFileSync as recordCoreTurn } from "node:fs";\n' + source, loader: "ts" };
    });
} });
`,
        );
        transport = new StdioClientTransport({
            command: process.execPath,
            args: ["--preload", monitor, CLI_PATH, "attached", "mcp"],
            cwd: fixture.root,
            env: { ...process.env, PATH: `${fixture.bin}:${process.env["PATH"] || ""}`, BROWSER: "true" },
            stderr: "inherit",
        });
        await client.connect(transport);
        const call = async (
            operation: AttachedOperationName,
            workflow: AttachedWorkflowView,
            payload: AttachedJsonObject = {},
            conversation?: string,
        ): Promise<AttachedOperationResult & { review?: { url: string } }> => {
            const response = await client.callTool({
                name: operation,
                _meta: { hostConversation: privateHostConversation },
                arguments:
                    operation === "status"
                        ? { workflowId: workflow.workflowId }
                        : {
                              workflowId: workflow.workflowId,
                              expectedRevision: workflow.revision,
                              operationId: crypto.randomUUID(),
                              payload,
                              ...(conversation ? { transcript: conversation } : {}),
                          },
            });
            return JSON.parse(JSON.stringify(response.structuredContent));
        };
        const pendingTurn = async (workflow: AttachedWorkflowView) => {
            const action = workflow.nextAction;
            assert(action.kind === "review" || action.kind === "code_review");
            const response = await client.callTool({
                name: "get_pending_chat",
                arguments: {
                    workflowId: workflow.workflowId,
                    actionId: "actionId" in action ? action.actionId : workflow.review?.actionId,
                },
            });
            const content: { ok: boolean; chat: { turnId: string; message: string } } = JSON.parse(
                JSON.stringify(response.structuredContent),
            );
            assert(content.ok);
            assertEquals(content.chat.message, privateHostConversation);
            return content.chat;
        };
        const activated = await client.callTool({
            name: "activate",
            arguments: {
                operationId: "plan-chat-workflow",
                payload: { requestText: "Review a selector Plan", hostRequestId: "plan-chat" },
            },
        });
        let planResult: AttachedOperationResult & { review?: { url: string } } = JSON.parse(
            JSON.stringify(activated.structuredContent),
        );
        assert(planResult.ok && planResult.workflow.nextAction.kind === "triage");
        planResult = await call("triage_report", planResult.workflow, {
            actionId: planResult.workflow.nextAction.actionId,
            outcome: {
                routingIntent: "PLANNED_CHANGE",
                workKind: "FEATURE",
                complexity: "MEDIUM",
                summary: "Add a selector",
            },
        });
        assert(planResult.ok && planResult.workflow.nextAction.kind === "plan");
        planResult = await call("start_planning", planResult.workflow, {
            actionId: planResult.workflow.nextAction.actionId,
        });
        assert(planResult.ok && planResult.workflow.nextAction.kind === "plan");
        planResult = await call("plan_written", planResult.workflow, {
            actionId: planResult.workflow.nextAction.actionId,
            planName: "chat-plan",
            contextMarkdown: "# Selector\n\nAdd a selector.",
        });
        assert(planResult.ok && planResult.review);
        const planPage = planResult.review.url;
        const planWorkflowId = planResult.workflow.workflowId;
        await sendChat(planPage, privateHostConversation);
        planResult = await call("status", planResult.workflow);
        assert(planResult.ok);
        planResult = await call("review_reply", planResult.workflow, {
            turnId: (await pendingTurn(planResult.workflow)).turnId,
            text: `Plan answer ${privateHostConversation}`,
        });
        assert(planResult.ok);
        assertStringIncludes((await conversation(planPage)).events[0].delta, privateHostConversation);
        const { documentRevision, reviewRevision } = await readReviewPagePayload(planPage);
        assert(documentRevision);
        const planApproved = await fetch(reviewApi(planPage, "decision"), {
            method: "POST",
            body: JSON.stringify({
                approvalAction: "run",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                reviewRevision,
                documentRevision,
            }),
        });
        assertEquals(planApproved.status, 200, await planApproved.text());
        const rejectedTranscript = await call("start_validation", await fixture.status(), {}, privateHostConversation);
        assert(!rejectedTranscript.ok);
        assertEquals(rejectedTranscript.rejection.code, "transcript_field");
        await writeFile(join(fixture.cwd, "marker"), "pass");
        let result = await call("start_validation", await fixture.status());
        assert(result.ok && result.workflow.nextAction.kind === "validation", JSON.stringify(result));
        const reviewer = result.workflow.nextAction;
        assert(reviewer.request.kind === "reviewer");
        result = await call("review_diff", result.workflow, {
            actionId: reviewer.actionId,
            command: "list",
            scope: "full",
        });
        assert(result.ok && result.diff);
        const paths = [...result.diff.text.matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1]);
        assert(paths.length > 0);
        for (const path of paths) {
            result = await call("review_diff", result.workflow, {
                actionId: reviewer.actionId,
                command: "show",
                scope: "full",
                path,
                maxBytes: 65536,
            });
            assert(result.ok);
        }
        result = await call("review_complete", result.workflow, { actionId: reviewer.actionId, approved: true });
        assert(result.ok && result.workflow.nextAction.kind === "code_review", JSON.stringify(result));
        assert(result.review);
        const codePage = result.review.url;
        await sendChat(codePage, privateHostConversation);
        result = await call("status", result.workflow);
        assert(result.ok);
        result = await call("review_reply", result.workflow, {
            turnId: (await pendingTurn(result.workflow)).turnId,
            text: `Code answer ${privateHostConversation}`,
        });
        assert(result.ok && result.workflow.nextAction.kind === "code_review");
        assertStringIncludes((await conversation(codePage)).events[0].delta, privateHostConversation);
        assertEquals((await fixture.checkpointBytes()).includes(privateHostConversation), false);
        assertEquals(JSON.stringify(await fixture.plan()).includes(privateHostConversation), false);
        result = await call("validation_decision", result.workflow, {
            actionId: result.workflow.nextAction.actionId,
            answer: { outcome: "feedback", message: "Export value 3." },
        });
        assert(
            result.ok &&
                result.workflow.nextAction.kind === "validation" &&
                result.workflow.nextAction.request.kind === "repair",
            JSON.stringify(result),
        );
        await writeFile(join(fixture.cwd, "implementation.ts"), "export const value = 3;\n");
        result = await call("task_completed", result.workflow, {
            actionId: result.workflow.nextAction.actionId,
            message: "- Exported value 3 as requested.",
        });
        assert(
            result.ok &&
                result.workflow.nextAction.kind === "validation" &&
                result.workflow.nextAction.request.kind === "reviewer",
        );
        const verifier = result.workflow.nextAction;
        assert(verifier.request.kind === "reviewer");
        const scope = verifier.request.requiredScope;
        result = await call("review_diff", result.workflow, { actionId: verifier.actionId, command: "list", scope });
        assert(result.ok && result.diff);
        const remaining = [...result.diff.text.matchAll(/^\| `([^`]+)` \|/gm)].map((match) => match[1]);
        assert(remaining.length > 0);
        for (const path of remaining) {
            result = await call("review_diff", result.workflow, {
                actionId: verifier.actionId,
                command: "show",
                scope,
                path,
                maxBytes: 65536,
            });
            assert(result.ok);
        }
        result = await call("review_complete", result.workflow, { actionId: verifier.actionId, approved: true });
        assert(result.ok && result.workflow.nextAction.kind === "code_review", JSON.stringify(result));
        result = await call("validation_decision", result.workflow, {
            actionId: result.workflow.nextAction.actionId,
            answer: { outcome: "approved" },
        });
        assert(result.ok && result.workflow.nextAction.kind === "recorder", JSON.stringify(result));
        // The fake external Recorder receives the actual adapter handoff. Echoing
        // leaked text makes an adapter that forwards the conversation fail here.
        const recorderResponse = await client.callTool({
            name: "get_instructions",
            arguments: { workflowId: result.workflow.workflowId, actionId: result.workflow.nextAction.actionId },
        });
        const recorder: { ok: boolean; instructions: { text: string } } = JSON.parse(
            JSON.stringify(recorderResponse.structuredContent),
        );
        assert(recorder.ok);
        const publication = (await fixture.plan()).state.publication;
        assert(publication.status === "published");
        const recorderInput =
            recorder.instructions.text +
            "\n" +
            (await git(fixture.root, ["show", `${publication.commit}:implementation.ts`]));
        assertStringIncludes(recorderInput, "value = 3");
        assertEquals(recorderInput.includes(privateHostConversation), false);
        const recorderSummary = recorderInput.includes(privateHostConversation)
            ? privateHostConversation
            : "The implementation exports value 3.";
        result = await call("work_record_completed", result.workflow, {
            actionId: result.workflow.nextAction.actionId,
            title: "Value outcome",
            summary: recorderSummary,
        });
        assert(result.ok && result.workflow.nextAction.kind === "delivered", JSON.stringify(result));
        const delivered = await fixture.status();
        assert(delivered.nextAction.kind === "delivered");
        assertEquals(result.workflow.nextAction.completionMode, delivered.nextAction.completionMode);
        assertEquals(result.workflow.nextAction.workRecord, delivered.nextAction.workRecord);
        assertEquals(await readFile(marker, "utf8"), "");
        const { plans, workRecords } = openPlanStore(await projects.open(fixture.root));
        const records = await workRecords.list();
        assertEquals(records.length, 1);
        assertStringIncludes(records[0].body, "value 3");
        for (const artifact of [
            records[0].body,
            await readRecordBytes(fixture.root, fixture.workflowId),
            await readRecordBytes(fixture.root, planWorkflowId),
            (await plans.get("chat-plan")).body,
            await fixture.metrics(),
            JSON.stringify(await fixture.plan()),
        ])
            assertEquals(artifact.includes(privateHostConversation), false);
    } finally {
        await client.close().catch(() => {});
        await transport?.close().catch(() => {});
        await fixture.close();
    }
});

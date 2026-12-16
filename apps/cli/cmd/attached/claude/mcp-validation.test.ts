import { openAttachedReviewRound, saveAttachedReviewChat } from "@runwield/connect";
import { runtimeSourceArgs } from "../../../../../test-support/runtime-source-args.ts";
import { test } from "node:test";
import { mkdir as fsMkdir, writeFile as fsWriteFile, readFile as fsReadFile, rm as fsRm } from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../../test-support/assertions.ts";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio";
import { attachedValidationFixture } from "../validation-test-fixture.ts";
import { inspectSemantic } from "../delivery-test-fixture.ts";
import { getWorktreeReviewDiff } from "@runwield/projects";
import { parseDiffFiles, readReviewDiff } from "@runwield/workflow/review";
import { loadAttachedWorkflowRecord, locateAttachedWorkflows } from "@runwield/workflow/attached-record-store";
import {
    CLI_PATH,
    DENO_CONFIG_PATH,
    EVIDENCE,
    projectFixture,
    spawnAttachedCli,
    submitReview,
} from "../attached-test-fixture.ts";
import { type AttachedJsonObject, type AttachedOperationResult } from "@runwield/workflow/attached-operations";

import process from "node:process";

for (const host of [
    { id: "claude-code", name: EVIDENCE.host, version: EVIDENCE.hostVersion },
    { id: "codex", name: "codex-mcp-client", version: "0.164.0-alpha.11.1" },
]) {
    test(`${host.name} repair worker reads full diff through MCP without satisfying independent review coverage`, async () => {
        const fixture = await attachedValidationFixture();
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: runtimeSourceArgs(["run", CLI_PATH, "attached", "mcp", ...(host.id === "codex" ? ["codex"] : [])]),
            cwd: fixture.root,
            env: Object.fromEntries(
                Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
            ),
            stderr: "pipe",
        });
        const worker = new Client(host);
        try {
            await fsWriteFile(join(fixture.cwd, "marker"), "pass");
            const started = await fixture.call("start_validation", await fixture.status());
            assert(started.ok);
            const inspected = await inspectSemantic(fixture, started.workflow);
            const rejected = await fixture.call("review_complete", inspected.workflow, {
                actionId: inspected.actionId,
                approved: false,
                findings: [
                    { title: "Wrong value", requirement: "Implement value", evidence: "value is 1", status: "new" },
                ],
            });
            assert(rejected.ok && rejected.workflow.nextAction.kind === "validation");
            const action = rejected.workflow.nextAction;
            assert(action.request.kind === "repair");
            assertStringIncludes(action.request.prompt, "Wrong value");

            // A separate host process restores the already-pending repair; no new request fields are required.
            await worker.connect(transport);
            const status = await worker.callTool({ name: "status", arguments: { workflowId: fixture.workflowId } });
            assertStringIncludes(JSON.stringify(status.structuredContent), '"diffTool":"review_diff"');
            const instructions = await worker.callTool({
                name: "get_instructions",
                arguments: { workflowId: fixture.workflowId, actionId: action.actionId },
            });
            const text = JSON.stringify(instructions.structuredContent);
            assertStringIncludes(
                text,
                "get_instructions, get_artifact, read_plan, work_record_search, work_record_read, and review_diff are allowed",
            );
            assertStringIncludes(text, "latest workflow revision");
            assertEquals(text.includes("Only the reviewer may call"), false);

            let workflow = await fixture.status();
            const read = async (payload: AttachedJsonObject) => {
                const response = await worker.callTool({
                    name: "review_diff",
                    arguments: {
                        workflowId: workflow.workflowId,
                        expectedRevision: workflow.revision,
                        operationId: crypto.randomUUID(),
                        payload: { actionId: action.actionId, ...payload },
                    },
                });
                const result: AttachedOperationResult = JSON.parse(JSON.stringify(response.structuredContent));
                assert(result.ok && result.diff, JSON.stringify(result));
                assertEquals(result.workflow.revision, workflow.revision + 1);
                assertEquals(result.diff.coverage, undefined);
                workflow = result.workflow;
                return result.diff;
            };
            const full = await getWorktreeReviewDiff(fixture.cwd, "main");
            const listed = await read({ command: "list", scope: "full" });
            assertEquals(listed, readReviewDiff({ full }, { command: "list", scope: "full" }));
            let pages = 0;
            for (const file of parseDiffFiles(full)) {
                let offsetBytes = 0;
                while (offsetBytes < file.byteLength) {
                    const params = { command: "show", scope: "full", path: file.path, offsetBytes, maxBytes: 128 };
                    const page = await read(params);
                    const expected = readReviewDiff({ full }, params);
                    delete expected.coverage;
                    assertEquals(page, expected);
                    assert(page.details.nextOffsetBytes! > offsetBytes);
                    offsetBytes = page.details.nextOffsetBytes!;
                    pages++;
                }
            }
            assert(pages > parseDiffFiles(full).length, "The worker must exercise truncated diff pages.");
            const saved = await loadAttachedWorkflowRecord(locateAttachedWorkflows(fixture.root), fixture.workflowId);
            assert(saved.status === "found");
            assertEquals(saved.record.validation?.coverage, []);

            const wrongRole = await fixture.call("review_complete", workflow, {
                actionId: action.actionId,
                approved: true,
            });
            assert(!wrongRole.ok && wrongRole.rejection.code === "action_superseded");
            await fsWriteFile(join(fixture.cwd, "implementation.ts"), "export const value = 2;\n");
            const changed = await read({ command: "show", path: "implementation.ts" });
            assertStringIncludes(changed.text, "+export const value = 2;");
            const repaired = await fixture.call("task_completed", workflow, {
                actionId: action.actionId,
                message: "- Fixed the value finding and checked the implementation.",
            });
            assert(repaired.ok && repaired.workflow.nextAction.kind === "validation");
            const next = repaired.workflow.nextAction;
            assert(next.request.kind === "reviewer");
            const stale = await fixture.call("review_diff", repaired.workflow, {
                actionId: action.actionId,
                command: "list",
            });
            assert(!stale.ok && stale.rejection.code === "action_superseded");
            const unread = await fixture.call("review_complete", repaired.workflow, {
                actionId: next.actionId,
                approved: true,
            });
            assert(!unread.ok);
            assertEquals(unread.rejection.code, "action_superseded");
            assertStringIncludes(unread.rejection.message, "Review is incomplete");
        } finally {
            await worker.close().catch(() => {});
            await transport.close().catch(() => {});
            await fixture.close();
        }
    });
}

test("MCP status is compact by default and workers fetch complete current instructions", async () => {
    const fixture = await attachedValidationFixture();
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: runtimeSourceArgs([
            "run",
            "-A",
            "--quiet",
            "--no-check",
            "--config",
            DENO_CONFIG_PATH,
            CLI_PATH,
            "attached",
            "mcp",
        ]),
        cwd: fixture.root,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    const policy = "Exact home reviewer policy marker: preserve every instruction byte-for-byte.";
    try {
        const practice = join(getHomeDir(), ".wld/agents/shared-practice/review-practice.md");
        await fsMkdir(join(getHomeDir(), ".wld/agents/shared-practice"), { recursive: true });
        await fsWriteFile(practice, `---\nname: MCP reviewer policy\n---\n\n${policy}\n`);
        await fsWriteFile(join(fixture.cwd, "marker"), "pass");
        const started = await fixture.call("start_validation", await fixture.status());
        assert(started.ok && started.workflow.nextAction.kind === "validation");
        assert(started.workflow.nextAction.request.kind === "reviewer");
        const requestPrompt = started.workflow.nextAction.request.prompt;
        await client.connect(transport);
        const plan = await submitReview(fixture.root);
        const planPoll = await client.callTool({
            name: "status",
            arguments: { workflowId: plan.workflowId },
        });
        const compactPlan: CompactStatus = JSON.parse(JSON.stringify(planPoll.structuredContent));
        assert(compactPlan.ok);
        assertEquals(compactPlan.workflow.nextAction.kind, "review");
        assertEquals(compactPlan.workflow.revision, plan.revision);
        assertEquals(compactPlan.workflow.originHost, EVIDENCE.host);
        assertEquals(compactPlan.workflow.requestSummary, "Add a dark mode toggle");
        assertEquals(Object.keys(JSON.parse(JSON.stringify(planPoll.structuredContent))).sort(), [
            "ok",
            "operation",
            "review",
            "workflow",
        ]);
        const planPollText = JSON.stringify(planPoll.structuredContent);
        const planNextAction = JSON.parse(planPollText).workflow.nextAction;
        assertEquals(Object.keys(planNextAction).sort(), ["actionId", "chatPending", "kind", "planName", "round"]);
        assert(
            planPollText.length < 5_000,
            `Compact Plan status returned ${planPollText.length} serialized characters`,
        );
        const fullPlanResponse = await client.callTool({ name: "status", arguments: { workflowId: plan.workflowId } });
        const fullPlan: AttachedOperationResult = JSON.parse(JSON.stringify(fullPlanResponse.structuredContent));
        assert(fullPlan.ok && fullPlan.workflow.nextAction.kind === "review");
        assertEquals(fullPlan.workflow.review?.status, "pending");

        assert(plan.review);
        const opened = await openAttachedReviewRound(fixture.root, plan.workflowId);
        assert(opened.kind === "opened");
        await saveAttachedReviewChat(
            fixture.root,
            plan.workflowId,
            plan.review.actionId,
            { feedback: "Pending parity question" },
            opened.basis.displayedVersion,
        );
        const chatArguments = { workflowId: plan.workflowId, actionId: plan.review.actionId };
        const pendingResponse = await client.callTool({ name: "get_pending_chat", arguments: chatArguments });
        const pendingCli = await spawnAttachedCli("get_pending_chat", fixture.root, {
            ...chatArguments,
            evidence: EVIDENCE,
        });
        assertEquals(pendingCli.code, 0, pendingCli.stderr);
        assert(pendingCli.result.ok && "chat" in pendingCli.result);
        assertEquals(pendingCli.result.chat.message, "Pending parity question");
        assertEquals(pendingCli.result.operation, "get_pending_chat");
        assertEquals(pendingCli.result, pendingResponse.structuredContent);

        const compactResponse = await client.callTool({
            name: "status",
            arguments: { workflowId: fixture.workflowId },
        });
        type CompactStatus = {
            ok: boolean;
            operation: string;
            workflow: {
                workflowId: string;
                originHost: string;
                requestSummary: string;
                revision: number;
                state: string;
                nextAction: { kind: string; actionId: string | null; round: number | null; chatPending: boolean };
                review: { round: number; status: string; outcome: string | null } | null;
            };
        };
        const compact: CompactStatus = JSON.parse(JSON.stringify(compactResponse.structuredContent));
        assert(compact.ok);
        assertEquals(compact.operation, "status");
        assertEquals(compact.workflow.workflowId, fixture.workflowId);
        assertEquals(compact.workflow.revision, started.workflow.revision);
        assertEquals(compact.workflow.originHost, EVIDENCE.host);
        assertEquals(compact.workflow.requestSummary, "Implement the value");
        assertEquals(compact.workflow.nextAction.kind, "validation");
        assertEquals(compact.workflow.nextAction.chatPending, false);
        assertEquals(Object.keys(JSON.parse(JSON.stringify(compactResponse.structuredContent))).sort(), [
            "ok",
            "operation",
            "workflow",
        ]);
        assertEquals(Object.keys(compact.workflow).sort(), [
            "nextAction",
            "originHost",
            "plan",
            "requestSummary",
            "review",
            "revision",
            "state",
            "workflowId",
        ]);
        assertEquals(Object.keys(compact.workflow.nextAction).sort(), [
            "actionId",
            "chatPending",
            "instructionsAvailable",
            "kind",
            "request",
            "round",
        ]);
        const compactText = JSON.stringify(compactResponse.structuredContent);
        const contentText = JSON.stringify(compactResponse.content);
        assertStringIncludes(contentText, "workflowId");
        assertEquals(contentText.includes(policy), false);
        assert(compactText.length < 5_000, `Compact status returned ${compactText.length} serialized characters`);

        const instructionsResponse = await client.callTool({
            name: "get_instructions",
            arguments: { workflowId: fixture.workflowId, actionId: started.workflow.nextAction.actionId },
        });
        const instructions: { ok: boolean; workflowId: string; actionId: string; instructions: { text: string } } =
            JSON.parse(JSON.stringify(instructionsResponse.structuredContent));
        assert(instructions.ok);
        assertEquals(instructions.workflowId, fixture.workflowId);
        assertStringIncludes(instructions.instructions.text, policy);
        assertStringIncludes(instructions.instructions.text, requestPrompt);
        const artifactResponse = await client.callTool({
            name: "get_artifact",
            arguments: {
                workflowId: fixture.workflowId,
                actionId: started.workflow.nextAction.actionId,
                artifact: "prompt",
                maxBytes: 64,
            },
        });
        const artifact: { ok: boolean; content: string; truncated: boolean; nextOffsetBytes: number } = JSON.parse(
            JSON.stringify(artifactResponse.structuredContent),
        );
        assert(artifact.ok && artifact.truncated);
        assertEquals(artifact.content, requestPrompt.slice(0, 64));
        assertEquals(artifact.nextOffsetBytes, 64);
        for (const [operation, arguments_, response] of [
            [
                "get_instructions",
                { workflowId: fixture.workflowId, actionId: started.workflow.nextAction.actionId },
                instructionsResponse,
            ],
            [
                "get_artifact",
                {
                    workflowId: fixture.workflowId,
                    actionId: started.workflow.nextAction.actionId,
                    artifact: "prompt",
                    maxBytes: 64,
                },
                artifactResponse,
            ],
        ] as const) {
            const read = await spawnAttachedCli(operation, fixture.root, { ...arguments_, evidence: EVIDENCE });
            assertEquals(read.code, 0, read.stderr);
            assertEquals(read.result, response.structuredContent);
            assertEquals(read.result.operation, operation);
        }
        const cli = await spawnAttachedCli("status", fixture.root, {
            workflowId: fixture.workflowId,
            evidence: EVIDENCE,
        });
        assert(cli.result.ok);
        assertEquals(cli.result, compactResponse.structuredContent);
        assertEquals("instructions" in cli.result, false);
        assertEquals(JSON.stringify(cli.result).includes("fullDiff"), false);
        assertEquals(JSON.stringify(cli.result).includes("repairDiff"), false);
        assertEquals(await fixture.ciCount(), 1);
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        await fixture.close();
    }
});

test("MCP returns reviewer artifact references and pages the canonical diff", async () => {
    const fixture = await attachedValidationFixture();
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: runtimeSourceArgs([
            "run",
            "-A",
            "--quiet",
            "--no-check",
            "--config",
            DENO_CONFIG_PATH,
            CLI_PATH,
            "attached",
            "mcp",
        ]),
        cwd: fixture.root,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    try {
        await fsWriteFile(join(fixture.cwd, "marker"), "pass");
        const workflow = await fixture.status();
        const args = {
            operationId: "validation-parity",
            workflowId: workflow.workflowId,
            expectedRevision: workflow.revision,
            payload: {},
        };
        const cli = await spawnAttachedCli("start_validation", fixture.root, { ...args, evidence: EVIDENCE });
        const mcp = await client
            .connect(transport)
            .then(() => client.callTool({ name: "start_validation", arguments: args }));
        const received: AttachedOperationResult = JSON.parse(JSON.stringify(mcp.structuredContent));
        assert(received.ok && received.workflow.nextAction.kind === "validation");
        const action = received.workflow.nextAction;
        assert(action.request.kind === "reviewer");
        assert(cli.result.ok && cli.result.workflow.nextAction.kind === "validation");
        assertEquals(cli.result, received);
        const handoffText = JSON.stringify(mcp.structuredContent);
        assertEquals(handoffText.includes("fullDiff"), false);
        assertEquals(handoffText.includes("repairDiff"), false);
        assertEquals("prompt" in action.request, false);
        assertStringIncludes(handoffText, "review_diff");
        const listed = await client.callTool({
            name: "review_diff",
            arguments: {
                ...args,
                operationId: "diff-list-parity",
                expectedRevision: received.workflow.revision,
                payload: { actionId: action.actionId, command: "list" },
            },
        });
        const listResult: AttachedOperationResult = JSON.parse(JSON.stringify(listed.structuredContent));
        assert(listResult.ok && listResult.diff);
        assertEquals(listResult.diff.coverage, undefined);
        const listCli = await spawnAttachedCli("review_diff", fixture.root, {
            ...args,
            evidence: EVIDENCE,
            operationId: "diff-list-parity",
            expectedRevision: received.workflow.revision,
            payload: { actionId: action.actionId, command: "list" },
        });
        assert(listCli.result.ok && listCli.result.diff);
        assertEquals(listCli.result.diff, listResult.diff);
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        await fixture.close();
    }
});

test("MCP actions and status do not inline oversized review artifacts", async () => {
    const oversizedPlanMarker = "oversized-plan-body-marker-".repeat(3000);
    const fixture = await attachedValidationFixture({ planMarkdown: `# Approved Plan\n\n${oversizedPlanMarker}` });
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: runtimeSourceArgs([
            "run",
            "-A",
            "--quiet",
            "--no-check",
            "--config",
            DENO_CONFIG_PATH,
            CLI_PATH,
            "attached",
            "mcp",
        ]),
        cwd: fixture.root,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    try {
        await fsWriteFile(join(fixture.cwd, "marker"), "pass");
        await fsWriteFile(
            join(fixture.cwd, "implementation.ts"),
            `export const value = 2;\n// ${oversizedPlanMarker}\n`,
        );
        const before = await fixture.status();
        await client.connect(transport);
        const started = await client.callTool({
            name: "start_validation",
            arguments: {
                operationId: "oversized-review-start",
                workflowId: fixture.workflowId,
                expectedRevision: before.revision,
                payload: {},
            },
        });
        const startPayload = JSON.stringify({ content: started.content, structuredContent: started.structuredContent });
        assertEquals(
            startPayload.includes(oversizedPlanMarker),
            false,
            "start_validation inlined the Plan/diff payload",
        );
        assert(startPayload.length < 12_000, `start_validation returned ${startPayload.length} serialized characters`);

        const startResult: AttachedOperationResult = JSON.parse(JSON.stringify(started.structuredContent));
        assert(startResult.ok && startResult.workflow.nextAction.kind === "validation");
        assert(startResult.workflow.nextAction.request.kind === "reviewer");
        const diffList = await client.callTool({
            name: "review_diff",
            arguments: {
                operationId: "oversized-diff-list",
                workflowId: fixture.workflowId,
                expectedRevision: startResult.workflow.revision,
                payload: { actionId: startResult.workflow.nextAction.actionId, command: "list" },
            },
        });
        const listed: AttachedOperationResult = JSON.parse(JSON.stringify(diffList.structuredContent));
        assert(listed.ok && listed.diff);
        const diffPage = await client.callTool({
            name: "review_diff",
            arguments: {
                operationId: "oversized-diff-page",
                workflowId: fixture.workflowId,
                expectedRevision: listed.workflow.revision,
                payload: {
                    actionId: startResult.workflow.nextAction.actionId,
                    command: "show",
                    path: "implementation.ts",
                    maxBytes: 1024,
                },
            },
        });
        const paged: AttachedOperationResult = JSON.parse(JSON.stringify(diffPage.structuredContent));
        assert(paged.ok && paged.diff);
        assertEquals(paged.diff.details.truncated, true);
        assertEquals(paged.diff.details.nextOffsetBytes, 1024);

        const status = await client.callTool({ name: "status", arguments: { workflowId: fixture.workflowId } });
        const statusPayload = JSON.stringify({ content: status.content, structuredContent: status.structuredContent });
        assertEquals(
            statusPayload.includes(oversizedPlanMarker),
            false,
            "default status inlined the Plan/diff payload",
        );
        assert(statusPayload.length < 12_000, `status returned ${statusPayload.length} serialized characters`);
        const cliStatus = await spawnAttachedCli("status", fixture.root, {
            workflowId: fixture.workflowId,
            evidence: EVIDENCE,
        });
        assertEquals(cliStatus.result, status.structuredContent);
        assertEquals(JSON.stringify(cliStatus.result).includes(oversizedPlanMarker), false);
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        await fixture.close();
    }
});

test("MCP status waits for a browser decision without polling full workflow content", async () => {
    const root = await projectFixture.checkout({ prefix: "runwield-mcp-review-wait-" });
    const workflow = await submitReview(root);
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: runtimeSourceArgs([
            "run",
            "-A",
            "--quiet",
            "--no-check",
            "--config",
            DENO_CONFIG_PATH,
            CLI_PATH,
            "attached",
            "mcp",
        ]),
        cwd: root,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    try {
        await client.connect(transport);
        const initialResponse = await client.callTool({
            name: "status",
            arguments: { workflowId: workflow.workflowId },
        });
        const initial: {
            workflow: { revision: number; state: string };
            review: { url: string };
        } = JSON.parse(JSON.stringify(initialResponse.structuredContent));
        const timeoutResponse = await client.callTool({
            name: "status",
            arguments: { workflowId: workflow.workflowId, waitForRevision: initial.workflow.revision, timeoutMs: 20 },
        });
        const timedOut: { workflow: { revision: number } } = JSON.parse(
            JSON.stringify(timeoutResponse.structuredContent),
        );
        assertEquals(timedOut.workflow.revision, initial.workflow.revision);

        const waiting = client.callTool({
            name: "status",
            arguments: {
                workflowId: workflow.workflowId,
                waitForRevision: initial.workflow.revision,
                timeoutMs: 10_000,
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        const url = new URL(initial.review.url);
        const html = await (await fetch(url)).text();
        const embedded = html.match(/<script[^>]*data-review-payload[^>]*>([\s\S]*?)<\/script>/)?.[1];
        assert(embedded, "Expected browser review revision payload");
        const { reviewRevision, documentRevision } = JSON.parse(embedded);
        const decision = await fetch(new URL(`/api/review/decision${url.search}`, url), {
            method: "POST",
            body: JSON.stringify({
                approvalAction: "run",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                reviewRevision,
                documentRevision,
            }),
        });
        assertEquals(decision.status, 200);
        await decision.text();
        const decisionAcknowledgedAt = Date.now();
        const completed = await waiting;
        const result: { workflow: { revision: number; state: string; nextAction: { kind: string } } } = JSON.parse(
            JSON.stringify(completed.structuredContent),
        );
        assert(result.workflow.revision > initial.workflow.revision);
        assertEquals(result.workflow.state, "plan_ready");
        assertEquals(result.workflow.nextAction.kind, "plan_ready");
        assert(Date.now() - decisionAcknowledgedAt < 5000, "Long-poll did not return soon after the browser decision.");
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        await fsRm(root, { recursive: true });
    }
});

test("Claude validation command requires fresh workers, direct MCP inspection, and no publication", async () => {
    const text = (
        await fsReadFile(new URL("../../../../../plugins/claude/commands/validate.md", import.meta.url), "utf8")
    ).replace(/\s+/g, " ");
    for (const required of [
        "fresh",
        "review_diff",
        "review_complete",
        "task_completed",
        "validation_decision",
        "MCP_TOOL_TIMEOUT=600000",
        "code_review",
        "recorder",
        "work_record_completed",
        "delivered",
        "Do not claim Verified",
        "Do not map or reinterpret fields",
        "another fresh reviewer",
        "get_instructions",
        "get_pending_chat",
        "waitForRevision",
        "timeoutMs",
        "show the exact Core prompt",
        "before submitting any answer",
        "Do not guess",
        "chatPending",
    ]) {
        assertStringIncludes(text, required);
    }
    assertStringIncludes(text, "do not fabricate read receipts");
});

type PluginServerConfig = { timeout: number };
type PluginServersConfig = { runwield: PluginServerConfig };
type PluginMcpConfig = { mcpServers: PluginServersConfig };
test("the plugin backs up validation keep-alive with a long server timeout", async () => {
    const config: PluginMcpConfig = JSON.parse(
        await fsReadFile(new URL("../../../../../plugins/claude/.mcp.json", import.meta.url), "utf8"),
    );
    assert(
        config.mcpServers.runwield.timeout >= 600_000,
        "The server must allow the documented ten-minute tool timeout.",
    );
});

for (const carrier of ["CLI", "MCP"] as const) {
    for (const operation of ["review_complete", "task_completed", "validation_decision"] as const) {
        test(`${carrier} executes ${operation} through Core instead of replaying a cached receipt`, async () => {
            const fixture = await attachedValidationFixture(
                operation === "validation_decision" ? { command: null } : {},
            );
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: runtimeSourceArgs([
                    "run",
                    "-A",
                    "--quiet",
                    "--no-check",
                    "--config",
                    DENO_CONFIG_PATH,
                    CLI_PATH,
                    "attached",
                    "mcp",
                ]),
                cwd: fixture.root,
                env: Object.fromEntries(
                    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
                ),
                stderr: "pipe",
            });
            const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
            try {
                if (operation !== "task_completed") await fsWriteFile(join(fixture.cwd, "marker"), "pass");
                const started = await fixture.call("start_validation", await fixture.status());
                assert(started.ok && started.workflow.nextAction.kind === "validation");
                const action = started.workflow.nextAction;
                const position =
                    operation === "review_complete"
                        ? (await inspectSemantic(fixture, started.workflow)).workflow
                        : started.workflow;
                const payload: AttachedJsonObject =
                    operation === "review_complete"
                        ? { actionId: action.actionId, approved: true }
                        : operation === "task_completed"
                          ? { actionId: action.actionId, message: "- Added the marker to fix CI." }
                          : { actionId: action.actionId, answer: { outcome: "text", value: "sh verify.sh" } };
                if (operation === "task_completed") await fsWriteFile(join(fixture.cwd, "marker"), "fixed");
                const args = {
                    operationId: `execute-${carrier}-${operation}`,
                    workflowId: fixture.workflowId,
                    expectedRevision: position.revision,
                    payload,
                };
                let result: AttachedOperationResult;
                if (carrier === "CLI") {
                    result = (await spawnAttachedCli(operation, fixture.root, { ...args, evidence: EVIDENCE })).result;
                } else {
                    await client.connect(transport);
                    const response = await client.callTool({ name: operation, arguments: args });
                    result = JSON.parse(JSON.stringify(response.structuredContent));
                }
                assert(result.ok, JSON.stringify(result));
                assertEquals(result.operation, operation);
                if (operation === "review_complete") {
                    assertEquals(result.workflow.nextAction.kind, "code_review");
                } else {
                    assert(result.workflow.nextAction.kind === "validation");
                    assertEquals(result.workflow.nextAction.request.kind, "reviewer");
                    assertStringIncludes(JSON.stringify(result), "review_diff");
                }
                const handoff = JSON.stringify(result);
                assertEquals(handoff.includes("fullDiff"), false);
                assertEquals(handoff.includes("repairDiff"), false);
                assert(result.workflow.revision > position.revision);
                assertEquals(await fixture.ciCount(), operation === "task_completed" ? 2 : 1);
            } finally {
                await client.close().catch(() => {});
                await transport.close().catch(() => {});
                await fixture.close();
            }
        });
    }
}

test("compact recovery status preserves Core guidance and the next recovery action", async () => {
    const fixture = await attachedValidationFixture({ command: null });
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: runtimeSourceArgs([
            "run",
            "-A",
            "--quiet",
            "--no-check",
            "--config",
            DENO_CONFIG_PATH,
            CLI_PATH,
            "attached",
            "mcp",
        ]),
        cwd: fixture.root,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    try {
        const started = await fixture.call("start_validation", await fixture.status());
        assert(started.ok && started.workflow.nextAction.kind === "validation");
        const canceled = await fixture.call("validation_decision", started.workflow, {
            actionId: started.workflow.nextAction.actionId,
            answer: { outcome: "canceled" },
        });
        assert(canceled.ok && canceled.workflow.nextAction.kind === "validation_recovery");
        const expected = canceled.workflow.nextAction;
        await client.connect(transport);
        const response = await client.callTool({ name: "status", arguments: { workflowId: fixture.workflowId } });
        const status: AttachedOperationResult = JSON.parse(JSON.stringify(response.structuredContent));
        assert(status.ok && status.workflow.nextAction.kind === "validation_recovery");
        assertEquals(status.workflow.nextAction.guidance, expected.guidance);
        assertEquals(status.workflow.nextAction.resultKind, expected.resultKind);
        assertEquals(status.workflow.nextAction.recovery, expected.recovery);
        assertEquals(await fixture.ciCount(), 0);
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        await fixture.close();
    }
});

test("MCP read tools return invalid_input for malformed or extra arguments", async () => {
    const fixture = await attachedValidationFixture();
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: runtimeSourceArgs([
            "run",
            "-A",
            "--quiet",
            "--no-check",
            "--config",
            DENO_CONFIG_PATH,
            CLI_PATH,
            "attached",
            "mcp",
        ]),
        cwd: fixture.root,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    try {
        await client.connect(transport);
        for (const [name, arguments_] of [
            ["get_instructions", { workflowId: fixture.workflowId }],
            ["get_artifact", { workflowId: fixture.workflowId, actionId: "current-action", artifact: "invalid" }],
            [
                "get_artifact",
                {
                    workflowId: fixture.workflowId,
                    actionId: "current-action",
                    artifact: "prompt",
                    maxBytes: "64",
                },
            ],
            ["get_pending_chat", { workflowId: fixture.workflowId, actionId: "current-action", unexpected: true }],
        ] as const) {
            const response = await client.callTool({ name, arguments: arguments_ });
            const rejected = JSON.parse(JSON.stringify(response.structuredContent));
            assertEquals(response.isError, true);
            assertEquals(rejected.rejection.code, "invalid_input");
            assertEquals(rejected.operation, name);
        }
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        await fixture.close();
    }
});

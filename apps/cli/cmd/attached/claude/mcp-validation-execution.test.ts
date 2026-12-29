import { bunRunArgs } from "../../../../../test-support/runtime-source-args.ts";
import { test } from "node:test";
import { writeFile as fsWriteFile } from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../../test-support/assertions.ts";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio";
import { attachedValidationFixture } from "../validation-test-fixture.ts";
import { inspectSemantic } from "../delivery-test-fixture.ts";
import { CLI_PATH, EVIDENCE, spawnAttachedCli } from "../attached-test-fixture.ts";
import { type AttachedJsonObject, type AttachedOperationResult } from "@runwield/workflow/attached-operations";
import process from "node:process";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";

function createMcpClient(cwd: string) {
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: bunRunArgs(CLI_PATH, "attached", "mcp"),
        cwd,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    return { transport, client };
}

for (const carrier of ["CLI", "MCP"] as const) {
    for (const operation of ["review_complete", "task_completed", "validation_decision"] as const) {
        test(`${carrier} executes ${operation} through Core instead of replaying a cached receipt`, async () => {
            const fixture = await attachedValidationFixture(
                operation === "validation_decision" ? { command: null } : {},
            );
            const mcp = carrier === "MCP" ? createMcpClient(fixture.root) : null;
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
                if (!mcp) {
                    result = (await spawnAttachedCli(operation, fixture.root, { ...args, evidence: EVIDENCE })).result;
                } else {
                    await mcp.client.connect(mcp.transport);
                    const response = await mcp.client.callTool({ name: operation, arguments: args });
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
                await mcp?.client.close().catch(() => {});
                await mcp?.transport.close().catch(() => {});
                await fixture.close();
            }
        });
    }
}

test("compact recovery status preserves Core guidance and the next recovery action", async () => {
    const fixture = await attachedValidationFixture({ command: null });
    const { transport, client } = createMcpClient(fixture.root);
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
    const { transport, client } = createMcpClient(fixture.root);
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

test("CORE-VAL-16: Claude Code reaches AI review when checks are off and no command is configured", async () => {
    const fixture = await attachedValidationFixture({ command: null });
    const { transport, client } = createMcpClient(fixture.root);
    try {
        setExactProjectCustomSetting("mechanicalValidation", "off", fixture.root);
        const position = await fixture.status();
        await client.connect(transport);
        const response = await client.callTool({ name: "start_validation", arguments: {
            operationId: "claude-checks-off", workflowId: fixture.workflowId, expectedRevision: position.revision, payload: {},
        } });
        const result: AttachedOperationResult = JSON.parse(JSON.stringify(response.structuredContent));
        assert(result.ok && result.workflow.nextAction.kind === "validation", JSON.stringify(result));
        assertEquals(result.workflow.nextAction.request.kind, "reviewer");
        assertEquals(await fixture.ciCount(), 0);
    } finally {
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
        await fixture.close();
    }
});

test("Connect resumes validation instead of replaying a stale command question when checks turn off", async () => {
    const fixture = await attachedValidationFixture({ command: null });
    try {
        const first = await fixture.call("start_validation", await fixture.status());
        assert(first.ok && first.workflow.nextAction.kind === "validation");
        assertEquals(first.workflow.nextAction.request.kind, "decision");
        setExactProjectCustomSetting("mechanicalValidation", "off", fixture.root);
        const next = await fixture.call("start_validation", await fixture.status());
        assert(next.ok && next.workflow.nextAction.kind === "validation", JSON.stringify(next));
        assertEquals(next.workflow.nextAction.request.kind, "reviewer");
        assertEquals(await fixture.ciCount(), 0);
    } finally {
        await fixture.close();
    }
});

import { bunRunArgs } from "../../../../../test-support/runtime-source-args.ts";
import { test } from "node:test";
import { readFile, writeFile as fsWriteFile } from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../../test-support/assertions.ts";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio";
import { attachedValidationFixture } from "../validation-test-fixture.ts";
import { inspectSemantic, toDelivery } from "../delivery-test-fixture.ts";
import { CLI_PATH, EVIDENCE, spawnAttachedCli } from "../attached-test-fixture.ts";
import { type AttachedJsonObject, type AttachedOperationResult } from "@runwield/workflow/attached-operations";
import process from "node:process";
import { git } from "../../../../../test-support/git-test-fixture.ts";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";

function createMcpClient(cwd: string, hostId: "claude-code" | "codex" = "claude-code") {
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: bunRunArgs(CLI_PATH, "attached", "mcp", ...(hostId === "codex" ? ["codex"] : [])),
        cwd,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client(
        hostId === "codex"
            ? { name: "codex-mcp-client", version: "0.164.0-alpha.11.1" }
            : { name: EVIDENCE.host, version: EVIDENCE.hostVersion },
    );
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

for (const actionKind of ["code_review", "publication_repair"] as const) {
    test(`start_validation replaces a cached ${actionKind} request after execution edits`, async () => {
        const fixture = await attachedValidationFixture({ deliveryBranch: "main" });
        try {
            if (actionKind === "publication_repair") {
                setExactProjectCustomSetting("worktree_setup_command", "true", fixture.root);
                await fsWriteFile(join(fixture.root, "implementation.ts"), "export const value = 2; // landing\n");
                await git(fixture.root, ["commit", "-am", "Advance landing"]);
            }
            const delivery = await toDelivery(fixture);
            assert(delivery.ok && delivery.workflow.nextAction.kind === "code_review");
            let waiting = delivery.workflow;
            if (actionKind === "publication_repair") {
                const repairing = await fixture.call("validation_decision", waiting, {
                    actionId: delivery.workflow.nextAction.actionId,
                    answer: { outcome: "approved" },
                });
                assert(repairing.ok && repairing.workflow.nextAction.kind === "validation", JSON.stringify(repairing));
                assertEquals(repairing.workflow.nextAction.request.kind, "repair");
                waiting = repairing.workflow;
            }
            const stale = waiting.nextAction;
            assert(stale.kind === "code_review" || stale.kind === "validation");
            await fsWriteFile(join(fixture.cwd, "implementation.ts"), "export const value = 3; // changed candidate\n");
            if (actionKind === "publication_repair") {
                const diff = await fixture.call("review_diff", waiting, { actionId: stale.actionId, command: "list" });
                assert(!diff.ok);
                assertEquals(diff.rejection.code, "action_superseded");
            }
            const retry = await fixture.call("start_validation", waiting);
            assert(retry.ok && retry.workflow.nextAction.kind === "validation", JSON.stringify(retry));
            assertEquals(retry.workflow.nextAction.request.kind, "reviewer");
            assert(retry.workflow.nextAction.actionId !== stale.actionId);
            assertEquals(await fixture.ciCount(), 2);
        } finally {
            await fixture.close();
        }
    });
}

for (const host of ["claude-code", "codex"] as const) {
    for (const drift of [false, true]) {
        const scenario = drift
            ? "CORE-VAL-24: task_completed after drift returns the next reviewer action"
            : "CORE-PUB-25: a rejected repair seal returns the next repair to the host";
        test(`${scenario} (${host})`, async () => {
            const fixture = await attachedValidationFixture({ deliveryBranch: "main" });
            const { client, transport } = createMcpClient(fixture.root, host);
            try {
                setExactProjectCustomSetting("worktree_setup_command", "true", fixture.root);
                await fsWriteFile(join(fixture.root, "implementation.ts"), "export const value = 2; // landing\n");
                await git(fixture.root, ["commit", "-am", "Advance landing"]);
                const delivery = await toDelivery(fixture);
                assert(delivery.ok && delivery.workflow.nextAction.kind === "code_review");
                const repairing = await fixture.call("validation_decision", delivery.workflow, {
                    actionId: delivery.workflow.nextAction.actionId,
                    answer: { outcome: "approved" },
                });
                assert(repairing.ok && repairing.workflow.nextAction.kind === "validation", JSON.stringify(repairing));
                const action = repairing.workflow.nextAction;
                assert(action.request.kind === "repair");
                await fsWriteFile(
                    join(action.request.cwd, "implementation.ts"),
                    "export const value = 3; // resolution\n",
                );
                await git(action.request.cwd, ["add", "implementation.ts"]);
                if (drift) {
                    await fsWriteFile(
                        join(fixture.cwd, "implementation.ts"),
                        "export const value = 4; // new candidate\n",
                    );
                } else {
                    const hooks = join(fixture.root, ".git", "hooks");
                    await git(fixture.root, ["config", "core.hooksPath", hooks]);
                    await fsWriteFile(join(hooks, "pre-commit"), "#!/bin/sh\necho seal-hook-stderr >&2\nexit 1\n", {
                        mode: 0o755,
                    });
                }
                await client.connect(transport);
                const response = await client.callTool({
                    name: "task_completed",
                    arguments: {
                        workflowId: fixture.workflowId,
                        expectedRevision: repairing.workflow.revision,
                        operationId: "finish-conflict-repair",
                        payload: { actionId: action.actionId, message: "Staged the resolution." },
                    },
                });
                const result: AttachedOperationResult = JSON.parse(JSON.stringify(response.structuredContent));
                assert(result.ok && result.workflow.nextAction.kind === "validation", JSON.stringify(result));
                const next = result.workflow.nextAction;
                assert(next.actionId !== action.actionId);
                assertEquals(next.request.kind, drift ? "reviewer" : "repair");
                assertEquals(await fixture.ciCount(), drift ? 2 : 1);
                if (!drift) {
                    const instructions = await client.callTool({
                        name: "get_instructions",
                        arguments: { workflowId: fixture.workflowId, actionId: next.actionId },
                    });
                    assertStringIncludes(JSON.stringify(instructions.structuredContent), "seal-hook-stderr");
                }
            } finally {
                await client.close();
                await fixture.close();
            }
        });
    }
}

test("CORE-VAL-24: Connect consumes a superseded reviewer submission without using its approval", async () => {
    const fixture = await attachedValidationFixture();
    try {
        await fsWriteFile(join(fixture.cwd, "marker"), "pass");
        const started = await fixture.call("start_validation", await fixture.status());
        assert(started.ok && started.workflow.nextAction.kind === "validation");
        const stale = started.workflow.nextAction;
        assertEquals(stale.request.kind, "reviewer");
        const inspected = await inspectSemantic(fixture, started.workflow);
        await fsWriteFile(join(fixture.cwd, "implementation.ts"), "export const value = 3; // new candidate\n");
        const reply = await fixture.call("review_complete", inspected.workflow, {
            actionId: stale.actionId,
            approved: true,
        });
        assert(reply.ok && reply.workflow.nextAction.kind === "validation", JSON.stringify(reply));
        const next = reply.workflow.nextAction;
        assert(next.request.kind === "reviewer");
        assert(next.actionId !== stale.actionId);
        assertStringIncludes(next.request.fullDiff, "new candidate");
        assertEquals(await fixture.ciCount(), 2);
    } finally {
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
        const response = await client.callTool({
            name: "start_validation",
            arguments: {
                operationId: "claude-checks-off",
                workflowId: fixture.workflowId,
                expectedRevision: position.revision,
                payload: {},
            },
        });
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

test("CORE-PUB-26: Connect reports the saved staging files in the delivery warning", async () => {
    const fixture = await attachedValidationFixture({ deliveryBranch: "main" });
    try {
        await workflowExecutionPreferences.update(fixture.root, "project", {
            key: "autoGenerateWorkRecords",
            enabled: false,
        });
        const delivery = await toDelivery(fixture);
        assert(delivery.ok && delivery.workflow.nextAction.kind === "code_review");
        assertEquals(await fixture.ciCount(), 1);
        const hooks = join(fixture.root, ".git", "hooks");
        await git(fixture.root, ["config", "core.hooksPath", hooks]);
        await fsWriteFile(join(hooks, "post-checkout"), "#!/bin/sh\nprintf 'checkout file\\n' > hook-stray\n", {
            mode: 0o755,
        });
        const completed = await fixture.call("validation_decision", delivery.workflow, {
            actionId: delivery.workflow.nextAction.actionId,
            answer: { outcome: "approved" },
        });
        assert(completed.ok, JSON.stringify(completed));
        assert(completed.workflow.closure?.reason === "delivered");
        const path = completed.workflow.closure?.warning?.match(/Leftover files were saved at (.+)\./)?.[1];
        assert(path);
        assertStringIncludes(path, `/staging-preserved/${fixture.planId}/`);
        assertEquals(await readFile(join(path, "hook-stray"), "utf8"), "checkout file\n");
        assertEquals(await git(fixture.root, ["ls-tree", "main", "hook-stray"]), "");
        assertStringIncludes(await git(fixture.root, ["show", "main:implementation.ts"]), "value = 1");
        assertEquals((await fixture.plan()).validationCounts?.ciRuns, 1);
    } finally {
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

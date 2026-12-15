import { openPlanStore } from "@runwield/plan-store";
import { openRegistry, projects, projectGit } from "@runwield/projects";
import { runtimeSourceArgs } from "../../../../../test-support/runtime-source-args.ts";
import { mkdir as fsMkdir, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { spawnNativeProcess } from "@runwield/resources/process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../../test-support/assertions.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio";
import {
    CLI_PATH,
    DENO_CONFIG_PATH,
    EVIDENCE,
    planWrittenInput,
    readRecordBytes,
    runOperation,
    submitReview,
    withProject,
} from "../attached-test-fixture.ts";
import { executionInput } from "../execution-test-fixture.ts";
import type { AttachedReadResult } from "@runwield/connect";
import { loadAttachedWorkflowRecord, locateAttachedWorkflows } from "@runwield/workflow/attached-record-store";
import {
    ATTACHED_IMPLEMENTER_CONTRACT_VERSION,
    type AttachedJsonObject,
    type AttachedOperationName,
    type AttachedOperationResult,
} from "@runwield/workflow/attached-operations";
import { type HostedAttachedReview } from "../review-host.ts";

import { readReviewPagePayload } from "../../../../../test-support/browser-review/scripted-review-browser.ts";

import process from "node:process";

type McpReviewResult = AttachedOperationResult & { review?: HostedAttachedReview };

async function connect(root: string, crashMarker?: string) {
    const bin = join(root, ".fixture-bin");
    await fsMkdir(bin, { recursive: true });
    for (const name of ["open", "xdg-open"]) {
        await fsWriteFile(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const args = runtimeSourceArgs([
        "run",
        "-A",
        "--quiet",
        "--no-check",
        "--config",
        DENO_CONFIG_PATH,
        CLI_PATH,
        "attached",
        "mcp",
    ]);
    if (crashMarker) {
        args.splice(
            args.indexOf(CLI_PATH),
            0,
            "--preload",
            fileURLToPath(new URL("./review-crash-fixture.ts", import.meta.url)),
        );
    }
    const transport = new StdioClientTransport({
        command: process.execPath,
        args,
        cwd: root,
        env: {
            ...{ ...process.env },
            PATH: `${bin}:${process.env["PATH"]}`,
            ...(crashMarker && { RUNWIELD_TEST_REVIEW_CRASH_MARKER: crashMarker }),
        },
        stderr: "pipe",
    });
    const client = new Client({ name: "claude-code", version: EVIDENCE.hostVersion });
    await client.connect(transport);
    return client;
}

async function call(client: Client, name: AttachedOperationName, input: AttachedJsonObject): Promise<McpReviewResult> {
    const { evidence: _evidence, ...args } = input;
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse(JSON.stringify(result.structuredContent));
}

test("fresh MCP status restores the same pending round and transport close stops its endpoint", async () => {
    await withProject(async (root) => {
        const workflow = await submitReview(root);
        const first = await connect(root);
        let original = "";
        try {
            const tools = await first.listTools();
            assertEquals(tools.tools.find(({ name }) => name === "status")?.inputSchema.required, []);
            const status = await call(first, "status", {});
            assert(status.ok && status.review);
            assertEquals(status.workflow.review?.actionId, workflow.review?.actionId);
            assertEquals(status.workflow.review?.status, workflow.review?.status);
            assertEquals(status.review.round, 1);
            original = status.review.url;
            const again = await call(first, "status", { workflowId: workflow.workflowId });
            assertEquals(again.review?.url, original);
        } finally {
            await first.close();
        }
        await assertRejects(() => fetch(original));
        const restored = await connect(root);
        try {
            const status = await call(restored, "status", {});
            assert(status.ok && status.review);
            assertEquals(status.workflow.review?.actionId, workflow.review?.actionId);
            assertEquals(status.workflow.review?.status, workflow.review?.status);
            assert(status.review.url !== original);
            const url = new URL(status.review.url);
            const html = await (await fetch(url)).text();
            const embedded = html.match(/<script[^>]*data-review-payload[^>]*>([\s\S]*?)<\/script>/)?.[1];
            assert(embedded, "Expected browser review revision payload");
            const { reviewRevision, documentRevision } = JSON.parse(embedded);
            const posted = await fetch(new URL(`/api/review/deny${url.search}`, url), {
                method: "POST",
                body: JSON.stringify({ feedback: "Use a selector.", reviewRevision, documentRevision }),
            });
            assertEquals(posted.status, 200);
            await posted.text();
        } finally {
            await restored.close();
        }
        const retrieval = await connect(root);
        try {
            const status = await call(retrieval, "status", {});
            assert(status.ok && status.workflow.nextAction.kind === "plan");
            assertEquals(status.workflow.nextAction.feedback, undefined);
            assertEquals(status.workflow.review?.status, "applied");
            assertEquals(status.review, undefined);
            assertEquals(status.instructions, undefined);
            const fetched = await retrieval.callTool({
                name: "get_instructions",
                arguments: { workflowId: workflow.workflowId, actionId: status.workflow.nextAction.actionId },
            });
            const content: { ok: boolean; instructions: { role: string }; context: { feedback: string } } = JSON.parse(
                JSON.stringify(fetched.structuredContent),
            );
            assert(content.ok);
            assertEquals(content.instructions.role, "planner");
            assertEquals(content.context.feedback, "Use a selector.");
            const prepared = await call(retrieval, "start_planning", {
                operationId: "prepare-round-two",
                workflowId: workflow.workflowId,
                expectedRevision: status.workflow.revision,
                payload: { actionId: status.workflow.nextAction.actionId },
            });
            assert(prepared.ok);
            const submitted = await call(
                retrieval,
                "plan_written",
                planWrittenInput({
                    workflowId: workflow.workflowId,
                    actionId: status.workflow.nextAction.actionId,
                    expectedRevision: prepared.workflow.revision,
                    operationId: "round-two",
                }),
            );
            assert(submitted.ok && submitted.review);
            assertEquals(submitted.review.round, 2);
        } finally {
            await retrieval.close();
        }
        const status = await runOperation("status", root, { workflowId: workflow.workflowId });
        assert(status.ok);
        assertEquals(status.workflow.review?.round, 2);
        assertEquals(status.workflow.review?.status, "pending");
    });
});

for (const approvalAction of ["run", "later"] as const) {
    test(`fresh Claude MCP restores Approve ${approvalAction} after the review host dies before settlement`, async () => {
        await withProject(async (root) => {
            const submitted = await submitReview(root);
            const { workflowId } = submitted;
            const project = await projects.open(root);
            const { plans } = openPlanStore(project);
            const planId = submitted.plan!.planId;
            const crashMarker = join(root, ".fixture-bin", "review-crash");
            const browserHost = await connect(root, crashMarker);
            try {
                const status = await call(browserHost, "status", { workflowId });
                assert(status.ok && status.review, JSON.stringify(status));
                const url = new URL(status.review.url);
                const { documentRevision, reviewRevision } = await readReviewPagePayload(url);
                assert(documentRevision !== undefined && reviewRevision !== undefined);
                await assertRejects(() =>
                    fetch(new URL(`/api/review/decision${url.search}`, url), {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({
                            documentRevision,
                            reviewRevision,
                            approvalAction,
                            executionAgent: "engineer",
                            collaborationRecommendation: "autonomous",
                        }),
                        signal: AbortSignal.timeout(5000),
                    }),
                );
                assertEquals(await fsReadFile(crashMarker, "utf8"), submitted.plan?.planId);
            } finally {
                await browserHost.close();
            }

            const location = locateAttachedWorkflows(root);
            const interrupted = await loadAttachedWorkflowRecord(location, workflowId);
            assert(interrupted.status === "found" && interrupted.record.review?.status === "pending");
            assertEquals(interrupted.record.review.submission?.planId, submitted.plan?.planId);
            assertEquals((await plans.get(planId)).state.status, "ready_for_work");
            const beforeInspection = await readRecordBytes(root, workflowId);

            const restored = await connect(root);
            try {
                const inspected = await call(restored, "status", { workflowId, inspectOnly: true });
                assert(inspected.ok);
                assertEquals(inspected.workflow.state, "awaiting_review");
                assertEquals(inspected.workflow.originHost, EVIDENCE.host);
                assertEquals(await readRecordBytes(root, workflowId), beforeInspection);
                assertEquals((await plans.get(planId)).state.status, "ready_for_work");

                const recovered = await call(restored, "status", { workflowId });
                assert(recovered.ok, JSON.stringify(recovered));
                assertEquals(recovered.workflow.plan?.planId, submitted.plan?.planId);
                assertEquals(recovered.workflow.review?.outcome, "approved");
                assertEquals(recovered.review, undefined);
                assertEquals((await plans.get(planId)).state.status, "ready_for_work");
                assertEquals(await openRegistry(project).get(planId), undefined);

                const action = recovered.workflow.nextAction;
                if (approvalAction === "later") {
                    assert(action.kind === "plan_saved", JSON.stringify(action));
                    assertStringIncludes(action.guidance, "saved for later");
                    const unchanged = await call(restored, "status", { workflowId });
                    assert(unchanged.ok);
                    assertEquals(unchanged.workflow, recovered.workflow);
                    assertEquals(await openRegistry(project).get(planId), undefined);
                    return;
                }

                assert(action.kind === "plan_ready", JSON.stringify(action));
                const input = executionInput(recovered.workflow, "resume-browser-approval");
                const started = await call(restored, "start_execution", input);
                assert(started.ok && started.workflow.nextAction.kind === "implementation", JSON.stringify(started));
                const handoff = started.workflow.nextAction;
                assertEquals(handoff.role, "engineer");
                assertEquals(handoff.contractVersion, ATTACHED_IMPLEMENTER_CONTRACT_VERSION);
                assert(handoff.executionCwd !== root && handoff.worktreeBranch);
                assert(started.instructions?.text);

                const resumed = await call(restored, "status", { workflowId });
                assert(resumed.ok);
                assertEquals(resumed.workflow.nextAction, handoff);
                const response = await restored.callTool({
                    name: "get_instructions",
                    arguments: { workflowId, actionId: handoff.actionId },
                });
                const instructions: AttachedReadResult = JSON.parse(JSON.stringify(response.structuredContent));
                assert(instructions.ok && "instructions" in instructions);
                assertEquals(instructions.instructions, started.instructions);
                const replayed = await call(restored, "start_execution", input);
                assert(replayed.ok);
                assertEquals(replayed.workflow.nextAction, handoff);
                const issued = await loadAttachedWorkflowRecord(location, workflowId);
                assert(issued.status === "found" && issued.record.execution?.worktreeId);
                assertEquals((await projectGit.worktree(project, planId))?.id, issued.record.execution.worktreeId);
            } finally {
                await restored.close();
            }
        });
    });
}

for (const closeBeforeStatus of [false, true]) {
    test(
        closeBeforeStatus
            ? "stdin EOF during status cannot create a late browser daemon"
            : "stdin EOF stops MCP-hosted review without a process signal",
        async () => {
            await withProject(async (root) => {
                await submitReview(root);
                const setup = await connect(root);
                await setup.close();
                const bin = join(root, ".fixture-bin");
                const child = spawnNativeProcess(process.execPath, {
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
                    env: { ...{ ...process.env }, PATH: `${bin}:${process.env["PATH"]}` },
                    stdin: "piped",
                    stdout: "piped",
                    stderr: "null",
                });
                const writer = child.stdin.getWriter();
                const reader = child.stdout.getReader();
                const messages = [
                    {
                        jsonrpc: "2.0",
                        id: 1,
                        method: "initialize",
                        params: {
                            protocolVersion: "2025-11-25",
                            capabilities: {},
                            clientInfo: { name: "claude-code", version: EVIDENCE.hostVersion },
                        },
                    },
                    { jsonrpc: "2.0", method: "notifications/initialized" },
                    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "status", arguments: {} } },
                ];
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                    for (const message of messages) {
                        await writer.write(new TextEncoder().encode(JSON.stringify(message) + "\n"));
                    }
                    let buffer = "";
                    let url = "";
                    if (closeBeforeStatus) await writer.close();
                    while (!closeBeforeStatus && !url) {
                        const chunk = await reader.read();
                        assert(!chunk.done);
                        buffer += new TextDecoder().decode(chunk.value);
                        let newline;
                        while ((newline = buffer.indexOf("\n")) !== -1) {
                            const response = JSON.parse(buffer.slice(0, newline));
                            buffer = buffer.slice(newline + 1);
                            if (response.id === 2) {
                                url = response.result.structuredContent.review.url;
                                break;
                            }
                        }
                    }
                    if (!closeBeforeStatus) await writer.close();
                    const status = await Promise.race([
                        child.status,
                        new Promise<never>((_resolve, reject) => {
                            timer = setTimeout(
                                () => reject(new Error("MCP kept its browser server alive after stdin EOF")),
                                10000,
                            );
                        }),
                    ]);
                    assertEquals(status.code, 0);
                    if (url) await assertRejects(() => fetch(url));
                } finally {
                    clearTimeout(timer);
                    await writer.close().catch(() => {});
                    await reader.cancel().catch(() => {});
                    try {
                        child.kill("SIGTERM");
                    } catch {
                        /* Already exited. */
                    }
                    await child.status;
                }
            });
        },
    );
}

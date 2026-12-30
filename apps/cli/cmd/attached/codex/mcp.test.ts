import { test } from "node:test";
import { ok as assert, strictEqual as equal, deepStrictEqual } from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio";
import { bunRunArgs } from "../../../../../test-support/runtime-source-args.ts";
import {
    CLI_PATH,
    EVIDENCE,
    activateInput,
    readRecordBytes,
    submitReview,
    withProject,
} from "../attached-test-fixture.ts";
import { attachedValidationFixture } from "../validation-test-fixture.ts";
import type { AttachedCarrierResult } from "@runwield/connect";
import type { AttachedWorkflowRecord } from "@runwield/workflow/attached-record-store";
import { setCustomSetting } from "@runwield/pi-ai/settings";

function processEnvironment(): Record<string, string> {
    return Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
}

test("Codex MCP carries saved dispatch preferences across fresh servers and refreshed compact status", async () => {
    await withProject(async (root) => {
        await setCustomSetting(
            "connect",
            { codex: { roles: { router: { model: "native-router", thinkingLevel: "high" } } } },
            "project",
            root,
        );
        let workflowId = "";
        let actionId = "";
        for (const fresh of [false, true]) {
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: bunRunArgs(CLI_PATH, "attached", "mcp", "codex"),
                cwd: root,
                env: processEnvironment(),
                stderr: "pipe",
            });
            const client = new Client({ name: "codex-mcp-client", version: "0.164.0-alpha.11.1" });
            try {
                await client.connect(transport);
                const called = await client.callTool({
                    name: fresh ? "status" : "activate",
                    arguments: fresh ? { workflowId, inspectOnly: true } : activateInput(),
                });
                const result: AttachedCarrierResult = JSON.parse(JSON.stringify(called.structuredContent));
                assert(result.ok && result.workflow && result.workflow.nextAction.kind === "triage");
                workflowId = result.workflow.workflowId;
                if (fresh) equal(result.workflow.nextAction.actionId, actionId);
                actionId = result.workflow.nextAction.actionId;
                const expected = {
                    host: "codex",
                    role: "router",
                    status: "ready",
                    model: fresh ? "inherit" : "native-router",
                    thinkingLevel: "high",
                };
                deepStrictEqual(result.workflow.nextAction.dispatch, expected);
                const fetched = await client.callTool({
                    name: "get_instructions",
                    arguments: { workflowId, actionId },
                });
                const content: AttachedCarrierResult = JSON.parse(JSON.stringify(fetched.structuredContent));
                assert(content.ok && "instructions" in content && content.instructions);
                deepStrictEqual(content.instructions.dispatch, expected);
                await setCustomSetting(
                    "connect",
                    { codex: { roles: { router: { model: "inherit", thinkingLevel: "high" } } } },
                    "project",
                    root,
                );
            } finally {
                await client.close().catch(() => undefined);
                await transport.close().catch(() => undefined);
            }
        }
    });
});

test("MCP inspection names a pending review without hosting it or changing the record", async () => {
    await withProject(async (root) => {
        const workflow = await submitReview(root);
        const before = await readRecordBytes(root, workflow.workflowId);
        const bin = join(root, "browser-bin");
        await mkdir(bin);
        for (const name of ["open", "xdg-open"])
            await writeFile(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: bunRunArgs(CLI_PATH, "attached", "mcp", "codex"),
            cwd: root,
            env: { ...processEnvironment(), PATH: `${bin}:${process.env.PATH}` },
            stderr: "pipe",
        });
        const client = new Client({ name: "codex-mcp-client", version: "0.164.0-alpha.11.1" });
        try {
            await client.connect(transport);
            const called = await client.callTool({ name: "status", arguments: { inspectOnly: true } });
            const result: AttachedCarrierResult = JSON.parse(JSON.stringify(called.structuredContent));
            assert(result.ok && result.workflow);
            equal(result.workflow.plan?.planName, "dark-mode-toggle");
            equal(result.workflow.originHost, "claude-code");
            equal(result.workflow.nextAction.kind, "review");
            equal("review" in result, false);
            equal(await readRecordBytes(root, workflow.workflowId), before);
        } finally {
            await client.close().catch(() => undefined);
            await transport.close().catch(() => undefined);
        }
    });
});

for (const clientName of ["codex-mcp-client", "claude-code", "codex", "unrelated-client"]) {
    test(`the Codex carrier derives host identity from MCP initialization (${clientName})`, async () => {
        await withProject(async (root) => {
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: bunRunArgs(
                    CLI_PATH,
                    "attached",
                    "mcp",
                    "codex",
                    "--adapter-version",
                    "9.7.5",
                    "--adapter-contract",
                    "1",
                ),
                cwd: root,
                env: { ...processEnvironment(), RUNWIELD_ATTACHED_PLUGIN_ROOT: "/not-a-codex-plugin-root" },
                stderr: "pipe",
            });
            const client = new Client({ name: clientName, version: "0.164.0-alpha.11.1" });
            try {
                await client.connect(transport);
                // Deliberately include hostile model-supplied evidence; transport evidence must win.
                const called = await client.callTool({
                    name: "activate",
                    arguments: {
                        ...activateInput(),
                        evidence: {
                            host: "codex",
                            hostVersion: "99.0.0",
                            adapterVersion: "spoofed",
                            adapterContract: 99,
                        },
                    },
                });
                const result: AttachedCarrierResult = JSON.parse(JSON.stringify(called.structuredContent));
                if (clientName !== "codex-mcp-client") {
                    assert(!result.ok);
                    equal(result.rejection.code, "unsupported_host");
                    return;
                }
                assert(result.ok && result.workflow && result.instructions);
                equal(result.compatibility, undefined);

                assert(result.instructions.text.includes("RunWield in Codex"));
                const record: AttachedWorkflowRecord = JSON.parse(
                    await readRecordBytes(root, result.workflow.workflowId),
                );
                equal(record.evidence.host, "codex");
                equal(record.evidence.hostVersion, "0.164.0-alpha.11.1");
                equal(record.evidence.adapterVersion, "9.7.5");
                equal(record.evidence.adapterContract, 1);
                equal(record.evidence.compatibility?.status, "compatible");
                const status = await client.callTool({ name: "status", arguments: {} });
                const restored: AttachedCarrierResult = JSON.parse(JSON.stringify(status.structuredContent));
                assert(restored.ok && restored.workflow);
                equal(restored.workflow.workflowId, result.workflow.workflowId);
                equal(restored.instructions, undefined);
            } finally {
                await client.close().catch(() => undefined);
                await transport.close().catch(() => undefined);
            }
        });
    });
}

for (const adapterContract of [0, 2]) {
    test(`the Codex carrier rejects installed adapter contract ${adapterContract}`, async () => {
        await withProject(async (root) => {
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: bunRunArgs(
                    CLI_PATH,
                    "attached",
                    "mcp",
                    "codex",
                    "--adapter-version",
                    "8.0.0",
                    "--adapter-contract",
                    String(adapterContract),
                ),
                cwd: root,
                env: processEnvironment(),
                stderr: "pipe",
            });
            const client = new Client({ name: "codex-mcp-client", version: "0.164.0-alpha.11.1" });
            try {
                await client.connect(transport);
                const called = await client.callTool({ name: "activate", arguments: activateInput() });
                const result: AttachedCarrierResult = JSON.parse(JSON.stringify(called.structuredContent));
                assert(!result.ok);
                equal(result.rejection.code, "incompatible_adapter");
                assert(result.rejection.message.includes(adapterContract === 2 ? "Update RunWield Core" : "Codex"));
                const status = await client.callTool({ name: "status", arguments: {} });
                const restored: AttachedCarrierResult = JSON.parse(JSON.stringify(status.structuredContent));
                assert(!restored.ok);
                equal(restored.rejection.code, "workflow_not_found");
            } finally {
                await client.close().catch(() => undefined);
                await transport.close().catch(() => undefined);
            }
        });
    });
}

test("CORE-VAL-16: Codex reaches AI review when checks are off and no command is configured", async () => {
    const version = "0.164.0-alpha.11.1";
    const fixture = await attachedValidationFixture(
        { command: null },
        { ...EVIDENCE, host: "codex", hostVersion: version },
    );
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: bunRunArgs(CLI_PATH, "attached", "mcp", "codex"),
        cwd: fixture.root,
        env: processEnvironment(),
        stderr: "pipe",
    });
    const client = new Client({ name: "codex-mcp-client", version });
    try {
        await setCustomSetting("mechanicalValidation", "off", "project", fixture.root);
        const position = await fixture.status();
        await client.connect(transport);
        const response = await client.callTool({
            name: "start_validation",
            arguments: {
                operationId: "codex-checks-off",
                workflowId: fixture.workflowId,
                expectedRevision: position.revision,
                payload: {},
            },
        });
        const result: AttachedCarrierResult = JSON.parse(JSON.stringify(response.structuredContent));
        assert(result.ok && result.workflow?.nextAction.kind === "validation", JSON.stringify(result));
        equal(result.workflow.nextAction.request.kind, "reviewer");
        equal(await fixture.ciCount(), 0);
    } finally {
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
        await fixture.close();
    }
});

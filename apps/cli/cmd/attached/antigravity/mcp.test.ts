import { test } from "node:test";
import { ok as assert, strictEqual as equal, deepStrictEqual, rejects } from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types";
import { bunRunArgs } from "../../../../../test-support/runtime-source-args.ts";
import { CLI_PATH, activateInput, readRecordBytes, submitReview, withProject } from "../attached-test-fixture.ts";
import type { AttachedCarrierResult } from "@runwield/connect";
import type { AttachedWorkflowRecord } from "@runwield/workflow/attached-record-store";
import { setCustomSetting } from "@runwield/pi-ai/settings";

function processEnvironment(): Record<string, string> {
    return Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
}

test("Antigravity MCP carries saved dispatch preferences across fresh servers and refreshed compact status", async () => {
    await withProject(async (root) => {
        await setCustomSetting("connect", { antigravity: { roles: { router: { model: "pro" } } } }, "project", root);
        let workflowId = "";
        let actionId = "";
        for (const fresh of [false, true]) {
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: bunRunArgs(CLI_PATH, "attached", "mcp", "antigravity"),
                cwd: root,
                env: processEnvironment(),
                stderr: "pipe",
            });
            const client = new Client({ name: "antigravity-client", version: "v1.0.0" });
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
                    host: "antigravity",
                    role: "router",
                    status: "ready",
                    model: fresh ? "inherit" : "pro",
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
                    { antigravity: { roles: { router: { model: "inherit" } } } },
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
            args: bunRunArgs(CLI_PATH, "attached", "mcp", "antigravity"),
            cwd: root,
            env: { ...processEnvironment(), PATH: `${bin}:${process.env.PATH}` },
            stderr: "pipe",
        });
        const client = new Client({ name: "antigravity-client", version: "v1.0.0" });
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

for (const clientName of ["antigravity-client", "claude-code", "codex-mcp-client", "unrelated-client"]) {
    test(`the Antigravity carrier derives host identity from MCP initialization (${clientName})`, async () => {
        await withProject(async (root) => {
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: bunRunArgs(
                    CLI_PATH,
                    "attached",
                    "mcp",
                    "antigravity",
                    "--adapter-version",
                    "9.7.5",
                    "--adapter-contract",
                    "1",
                ),
                cwd: root,
                env: { ...processEnvironment(), RUNWIELD_ATTACHED_PLUGIN_ROOT: "/not-an-antigravity-plugin-root" },
                stderr: "pipe",
            });
            const client = new Client({ name: clientName, version: "1.5.12" });
            try {
                await client.connect(transport);
                // Deliberately include hostile model-supplied evidence; transport evidence must win.
                const called = await client.callTool({
                    name: "activate",
                    arguments: {
                        ...activateInput(),
                        evidence: {
                            host: "antigravity",
                            hostVersion: "99.0.0",
                            adapterVersion: "spoofed",
                            adapterContract: 99,
                        },
                    },
                });
                const result: AttachedCarrierResult = JSON.parse(JSON.stringify(called.structuredContent));
                if (clientName !== "antigravity-client") {
                    assert(!result.ok);
                    equal(result.rejection.code, "unsupported_host");
                    return;
                }
                assert(result.ok && result.workflow && result.instructions);
                equal(result.compatibility, undefined);

                assert(result.instructions.text.includes("RunWield in Antigravity"));
                assert(result.instructions.text.includes("## Attached planning worker"));
                const record: AttachedWorkflowRecord = JSON.parse(
                    await readRecordBytes(root, result.workflow.workflowId),
                );
                equal(record.evidence.host, "antigravity");
                equal(record.evidence.hostVersion, "1.5.12");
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
    test(`the Antigravity carrier rejects installed adapter contract ${adapterContract}`, async () => {
        await withProject(async (root) => {
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: bunRunArgs(
                    CLI_PATH,
                    "attached",
                    "mcp",
                    "antigravity",
                    "--adapter-version",
                    "8.0.0",
                    "--adapter-contract",
                    String(adapterContract),
                ),
                cwd: root,
                env: processEnvironment(),
                stderr: "pipe",
            });
            const client = new Client({ name: "antigravity-client", version: "1.5.12" });
            try {
                await client.connect(transport);
                const called = await client.callTool({ name: "activate", arguments: activateInput() });
                const result: AttachedCarrierResult = JSON.parse(JSON.stringify(called.structuredContent));
                assert(!result.ok);
                equal(result.rejection.code, "incompatible_adapter");
                assert(
                    result.rejection.message.includes(adapterContract === 2 ? "Update RunWield Core" : "Antigravity"),
                );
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

test("Antigravity MCP resolves projectRoot from valid local roots while preserving matching cwd", async () => {
    await withProject(async (root) => {
        const otherCwd = await mkdtemp(join(tmpdir(), "agy-other-cwd-"));
        const bin = join(otherCwd, "browser-bin");
        await mkdir(bin);
        for (const name of ["open", "xdg-open"])
            await writeFile(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        try {
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: bunRunArgs(CLI_PATH, "attached", "mcp", "antigravity"),
                cwd: otherCwd,
                env: { ...processEnvironment(), PATH: `${bin}:${process.env.PATH}` },
                stderr: "pipe",
            });
            const client = new Client(
                { name: "antigravity-client", version: "1.5.12" },
                { capabilities: { roots: {} } },
            );
            client.setRequestHandler(ListRootsRequestSchema, () => ({
                roots: [{ uri: "file://remotehost/ignored" }, { uri: pathToFileURL(root).href }],
            }));
            try {
                await client.connect(transport);
                const activated = await client.callTool({ name: "activate", arguments: activateInput() });
                const active: AttachedCarrierResult = JSON.parse(JSON.stringify(activated.structuredContent));
                assert(active.ok && active.workflow);
                const saved = await readRecordBytes(root, active.workflow.workflowId);
                assert(saved.includes(active.workflow.workflowId));
                const otherEntries = await readdir(otherCwd);
                deepStrictEqual(otherEntries, ["browser-bin"]);
                const reviewed = await submitReview(root);
                const statusResult = await client.callTool({
                    name: "status",
                    arguments: { workflowId: reviewed.workflowId },
                });
                const hosted: AttachedCarrierResult & { review?: { url: string } } = JSON.parse(
                    JSON.stringify(statusResult.structuredContent),
                );
                assert(hosted.ok && hosted.workflow && hosted.review?.url);
                equal(hosted.workflow.workflowId, reviewed.workflowId);
                equal(hosted.workflow.plan?.planName, "dark-mode-toggle");
            } finally {
                await client.close().catch(() => undefined);
                await transport.close().catch(() => undefined);
            }
        } finally {
            await rm(otherCwd, { recursive: true, force: true });
        }
    });

    await withProject(async (root) => {
        await withProject(async (otherRoot) => {
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: bunRunArgs(CLI_PATH, "attached", "mcp", "antigravity"),
                cwd: root,
                env: processEnvironment(),
                stderr: "pipe",
            });
            const client = new Client(
                { name: "antigravity-client", version: "1.5.12" },
                { capabilities: { roots: {} } },
            );
            client.setRequestHandler(ListRootsRequestSchema, () => ({
                roots: [{ uri: pathToFileURL(otherRoot).href }, { uri: pathToFileURL(root).href }],
            }));
            try {
                await client.connect(transport);
                const activated = await client.callTool({ name: "activate", arguments: activateInput() });
                const active: AttachedCarrierResult = JSON.parse(JSON.stringify(activated.structuredContent));
                assert(active.ok && active.workflow);
                const saved = await readRecordBytes(root, active.workflow.workflowId);
                assert(saved.includes(active.workflow.workflowId));
                await rejects(() => readRecordBytes(otherRoot, active.workflow.workflowId));
            } finally {
                await client.close().catch(() => undefined);
                await transport.close().catch(() => undefined);
            }
        });
    });
});

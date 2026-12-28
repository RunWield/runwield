import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio";
import type { AttachedCarrierResult } from "@runwield/connect";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import type { AttachedJsonObject, AttachedJsonValue } from "@runwield/workflow/attached-operations";
import { bunRunArgs } from "../../../../test-support/runtime-source-args.ts";
import { CLI_PATH, EVIDENCE, preparePlanning, reachPlanning, withProject } from "./attached-test-fixture.ts";

function schemaObject(value: AttachedJsonValue | undefined): AttachedJsonObject {
    assert(value && typeof value === "object" && !Array.isArray(value));
    return value;
}

for (const host of ["claude", "codex", "antigravity"] as const) {
    test(`${host} MCP advertises cleanup and accepts it with current Planner authority`, async () => {
        await withProject(async (root) => {
            const { planning } = await reachPlanning(root);
            const ready = await preparePlanning(root, planning);
            const project = await projects.open(root);
            const draft = await openPlanStore(project).plans.write({ name: "obsolete", body: "Unused" });
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: bunRunArgs(CLI_PATH, "attached", "mcp", ...(host === "claude" ? [] : [host])),
                cwd: root,
                env: Object.fromEntries(
                    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
                ),
                stderr: "pipe",
            });
            const client = new Client(
                host === "claude"
                    ? { name: EVIDENCE.host, version: EVIDENCE.hostVersion }
                    : host === "codex"
                      ? { name: "codex-mcp-client", version: "0.164.0-alpha.11.1" }
                      : { name: "antigravity-client", version: "1.5.12" },
            );
            try {
                await client.connect(transport);
                const { tools } = await client.listTools();
                const tool = tools.find(({ name }) => name === "write_plan");
                assert(tool);
                const schema: AttachedJsonObject = JSON.parse(JSON.stringify(tool.inputSchema));
                const payload = schemaObject(schemaObject(schema.properties).payload);
                const fields = schemaObject(payload.properties);
                assert.deepEqual(schemaObject(fields.mode).enum, ["review", "delete", "archive", "verify_and_archive"]);
                assert.equal(schemaObject(fields.id).type, "string");
                assert.equal(schemaObject(fields.userVerificationNote).pattern, "\\S");
                assert.deepEqual(payload.required, ["actionId"]);
                const fetched = await client.callTool({
                    name: "get_instructions",
                    arguments: { workflowId: ready.workflowId, actionId: ready.actionId },
                });
                const instructions: AttachedCarrierResult = JSON.parse(JSON.stringify(fetched.structuredContent));
                assert(instructions.ok && "instructions" in instructions && instructions.instructions);
                assert.match(instructions.instructions.text, /`mode: delete`, `archive`, or `verify_and_archive`/);
                assert.match(instructions.instructions.text, /userVerificationNote.*explicitly confirms/);

                const called = await client.callTool({
                    name: "write_plan",
                    arguments: {
                        workflowId: ready.workflowId,
                        operationId: "host-cleanup",
                        expectedRevision: ready.expectedRevision,
                        payload: { actionId: ready.actionId, mode: "delete", id: draft.id },
                    },
                });
                const result: AttachedCarrierResult = JSON.parse(JSON.stringify(called.structuredContent));
                assert(
                    result.ok && "cleanup" in result && result.workflow?.nextAction.kind === "plan",
                    JSON.stringify(result),
                );
                assert.deepEqual(result.cleanup, { mode: "delete", id: draft.id, affectedIds: [draft.id] });
                await assert.rejects(openPlanStore(project).plans.getById(draft.id), /not found/);
            } finally {
                await client.close();
                await transport.close();
            }
        });
    });
}

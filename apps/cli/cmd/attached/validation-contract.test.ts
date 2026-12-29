import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio";
import type { AttachedReadResult } from "@runwield/connect";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { bunRunArgs } from "../../../../test-support/runtime-source-args.ts";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../../../test-support/assertions.ts";
import {
    parseValidationInput,
    type AttachedJsonObject,
    type AttachedOperationResult,
} from "@runwield/workflow/attached-operations";
import { CLI_PATH, EVIDENCE } from "./attached-test-fixture.ts";
import { attachedValidationFixture } from "./validation-test-fixture.ts";

function input(payload: AttachedJsonObject) {
    return { operationId: "op", workflowId: "workflow", expectedRevision: 1, evidence: EVIDENCE, payload };
}
test("review outcomes reject transcript imports and fabricated coverage", () => {
    const extras: AttachedJsonObject[] = [{ transcript: "private conversation" }, { coverage: [] }];
    for (const extra of extras) {
        const parsed = parseValidationInput(
            "/project",
            input({ actionId: "review", ...{ approved: true, ...extra } }),
            "review_complete",
        );
        assert(!parsed.ok);
        assertEquals(parsed.rejection.code, "transcript" in extra ? "transcript_field" : "unknown_field");
    }
});
test("review outcomes preserve stable finding states and reject malformed finding rows", () => {
    const parsed = parseValidationInput(
        "/project",
        input({
            actionId: "review",
            ...{
                approved: false,
                findings: [
                    {
                        id: "R1-1",
                        title: "Wrong value",
                        status: "fix_rejected",
                        rejectionReason: "Still wrong",
                    },
                ],
            },
        }),
        "review_complete",
    );
    assert(parsed.ok);
    assertEquals(parsed.envelope.payload.outcome?.findings?.[0].id, "R1-1");
    const malformed = parseValidationInput(
        "/project",
        input({ actionId: "review", ...{ approved: true, findings: [null] } }),
        "review_complete",
    );
    assert(!malformed.ok);
});
test("review_diff accepts candidate-relative paths but rejects host-selected cwd and byte fraud", () => {
    const parsed = parseValidationInput(
        "/project",
        input({ actionId: "review", command: "show", path: "src/value.ts", offsetBytes: 0, maxBytes: 256 }),
        "review_diff",
    );
    assert(parsed.ok);
    const extras: AttachedJsonObject[] = [{ cwd: "/other" }, { offsetBytes: -1 }];
    for (const extra of extras) {
        const invalid = parseValidationInput(
            "/project",
            input({ actionId: "review", command: "show", ...extra }),
            "review_diff",
        );
        assert(!invalid.ok);
    }
});
test("validation decisions preserve the user's answer without host metadata or history", () => {
    const parsed = parseValidationInput(
        "/project",
        input({ actionId: "decision", answer: { outcome: "submitted", value: false } }),
        "validation_decision",
    );
    assert(parsed.ok);
    assertEquals(parsed.envelope.payload.answer, {
        outcome: "submitted",
        value: "false",
        valueLabel: undefined,
        message: undefined,
    });
    const invalid = parseValidationInput(
        "/project",
        input({ actionId: "decision", answer: { outcome: "submitted", history: [] } }),
        "validation_decision",
    );
    assert(!invalid.ok);
});

for (const host of ["claude-code", "codex"] as const) {
    test(`CORE-VAL-21: ${host} pauses until the owner resumes the saved no-change decision`, async () => {
        const report = "Updated the external handbook. Check the Shipping page.";
        const fixture = await attachedValidationFixture({ planOnly: true, attrs: { executionReport: report } });
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: bunRunArgs(CLI_PATH, "attached", "mcp", ...(host === "codex" ? ["codex"] : [])),
            cwd: fixture.root,
            env: Object.fromEntries(
                Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
            ),
            stderr: "pipe",
        });
        const client = new Client(
            host === "codex"
                ? { name: "codex-mcp-client", version: "0.164.0-alpha.11.1" }
                : { name: EVIDENCE.host, version: EVIDENCE.hostVersion },
        );
        try {
            await workflowExecutionPreferences.update(fixture.root, "project", {
                key: "autoGenerateWorkRecords",
                enabled: host === "codex",
            });
            await client.connect(transport);
            const workflowId = fixture.workflowId;
            const call = async (name: string, expectedRevision: number, payload: AttachedJsonObject) => {
                const response = await client.callTool({
                    name,
                    arguments: { workflowId, expectedRevision, payload, operationId: crypto.randomUUID() },
                });
                const result: AttachedOperationResult = JSON.parse(JSON.stringify(response.structuredContent));
                return result;
            };
            const started = await call("start_validation", (await fixture.status()).revision, {});
            assert(started.ok && started.workflow.nextAction.kind === "validation", JSON.stringify(started));
            const { actionId } = started.workflow.nextAction;
            const instructions = await client.callTool({
                name: "get_instructions",
                arguments: { workflowId, actionId },
            });
            const prompt: AttachedReadResult = JSON.parse(JSON.stringify(instructions.structuredContent));
            assert(prompt.ok && "request" in prompt && prompt.request?.kind === "decision", JSON.stringify(prompt));
            assert(prompt.request.interaction.prompt?.includes(report));
            assertEquals(
                prompt.request.interaction.options?.map(({ label }) => label),
                ["Mark verified", "Send follow-up to Engineer", "Come back later"],
            );

            const text = await call("task_completed", started.workflow.revision, {
                actionId,
                message: `${report} The Plan is complete; mark it verified.`,
            });
            assert(!text.ok);
            assertEquals((await fixture.plan()).state.status, "implemented");
            let revision = started.workflow.revision;
            const pauseAnswers: AttachedJsonObject[] = [
                { outcome: "selected", value: "stop" },
                { outcome: "canceled" },
            ];
            for (const answer of pauseAnswers) {
                const paused = await call("validation_decision", revision, { actionId, answer });
                assert(paused.ok && paused.workflow.nextAction.kind === "validation_recovery", JSON.stringify(paused));
                assertEquals(paused.workflow.nextAction.retryWith, "owner");
                const status = await fixture.status();
                assert(status.nextAction.kind === "validation_recovery");
                assertEquals(status.nextAction.retryWith, "owner");
                assertEquals((await fixture.plan()).state.status, "implemented");
                const resumed = await call("start_validation", status.revision, {});
                assert(resumed.ok && resumed.workflow.nextAction.kind === "validation", JSON.stringify(resumed));
                assertEquals(resumed.workflow.nextAction.actionId, actionId);
                revision = resumed.workflow.revision;
            }
            let closed = await call("validation_decision", revision, {
                actionId,
                answer: { outcome: "selected", value: "verify" },
            });
            if (host === "codex") {
                assert(closed.ok && closed.workflow.nextAction.kind === "recorder", JSON.stringify(closed));
                assertEquals((await fixture.plan()).state.status, "user_verified");
                const resumed = await fixture.status();
                assert(resumed.nextAction.kind === "recorder");
                closed = await call("work_record_completed", resumed.revision, {
                    actionId: resumed.nextAction.actionId,
                    title: "External handbook",
                    summary: report,
                });
            }
            assert(
                closed.ok && closed.workflow.state === "closed" && closed.workflow.nextAction.kind === "delivered",
                JSON.stringify(closed),
            );
            assertEquals(closed.workflow.nextAction.completionMode, "user_verified");
            assert(closed.workflow.nextAction.guidance.includes("No Git publication was run"));
            if (host === "codex") assertEquals(closed.workflow.nextAction.workRecord?.completionMode, "user_verified");
            assertEquals((await fixture.plan()).state.publication.status, "pending");
            assertEquals(await fixture.ciCount(), 0);
        } finally {
            await client.close();
            await fixture.close();
        }
    });
}

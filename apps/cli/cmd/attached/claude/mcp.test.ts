import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../../../test-support/integration/plans/testing/plan-state-fixture.ts";

import { readReviewPagePayload } from "../../../../../test-support/browser-review/scripted-review-browser.ts";

import { runtimeSourceArgs } from "../../../../../test-support/runtime-source-args.ts";
import { test } from "node:test";
import { rm as fsRm, mkdtemp as fsMkdtemp, mkdir as fsMkdir, writeFile as fsWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../../../../test-support/assertions.ts";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio";
import {
    activateInput,
    CLI_PATH,
    DENO_CONFIG_PATH,
    EVIDENCE,
    pendingTriage,
    planWrittenInput,
    projectFixture,
    readRecordBytes,
    spawnAttachedCli,
    triageReportInput,
} from "../attached-test-fixture.ts";
import {
    type AttachedJsonObject,
    type AttachedJsonValue,
    type AttachedLifecycleOperationName,
    type AttachedOperationResult,
} from "@runwield/workflow/attached-operations";
import type { AttachedReadResult } from "@runwield/connect";
import { type AttachedWorkflowRecord } from "@runwield/workflow/attached-record-store";

import process from "node:process";

type Carrier = (
    operation: AttachedLifecycleOperationName,
    input: AttachedJsonObject,
) => Promise<AttachedOperationResult>;

function schemaObject(value: AttachedJsonValue | undefined): AttachedJsonObject {
    assert(value !== null && typeof value === "object" && !Array.isArray(value));
    return value;
}

/** Assert the schema that a real MCP client receives, not a locally constructed descriptor. */
function assertReviewPayloadSchema(schema: AttachedJsonObject) {
    const payload = schemaObject(schemaObject(schema.properties).payload);
    const properties = schemaObject(payload.properties);
    const finding = schemaObject(schemaObject(properties.findings).items);
    assertEquals(finding.additionalProperties, false);
    assertEquals(finding.required, ["title"]);
    assertEquals(finding.properties, {
        id: { type: "string", minLength: 1, maxLength: 200 },
        title: { type: "string", minLength: 1, maxLength: 4096 },
        requirement: { type: "string", minLength: 1, maxLength: 4096 },
        evidence: { type: "string", minLength: 1, maxLength: 4096 },
        status: { type: "string", enum: ["new", "fix_confirmed", "fix_rejected"] },
        resolved: { type: "boolean" },
        rejectionReason: { type: "string", minLength: 1, maxLength: 4096 },
        origin: { type: "string", enum: ["missed_original", "repair_regression"] },
    });
    const advisory = schemaObject(schemaObject(properties.advisories).items);
    assertEquals(advisory.additionalProperties, false);
    assertEquals(advisory.required, ["title"]);
    assertEquals(advisory.properties, {
        title: { type: "string", minLength: 1, maxLength: 4096 },
        detail: { type: "string", minLength: 1, maxLength: 4096 },
    });
    const note = schemaObject(schemaObject(properties.integrationNotes).items);
    assertEquals(note.additionalProperties, false);
    assertEquals(note.required, ["check"]);
    assertEquals(note.properties, {
        check: { type: "string", minLength: 1, maxLength: 4096 },
        where: { type: "string", minLength: 1, maxLength: 4096 },
    });
}

/** Each project generates its own workflow and action IDs; compare everything else. */
function withoutGeneratedIds(results: AttachedOperationResult[], workflowId: string) {
    const actionIds = results.flatMap((result) => {
        const action = result.workflow?.nextAction;
        return action && "actionId" in action ? [action.actionId] : [];
    });
    return results.map((result) => {
        let text = JSON.stringify(result).replaceAll(workflowId, "<workflowId>");
        for (const actionId of actionIds) text = text.replaceAll(actionId, "<actionId>");
        return JSON.parse(text);
    });
}

async function runJourney(carrier: Carrier) {
    const activated = await carrier("activate", activateInput());
    const ids = pendingTriage(activated);
    const steps = [
        activated,
        await carrier("triage_report", triageReportInput({ ...ids, expectedRevision: 2, operationId: "op-stale" })),
        await carrier("triage_report", triageReportInput(ids)),
        await carrier("triage_report", triageReportInput(ids)),
    ];
    return withoutGeneratedIds(steps, ids.workflowId).map((result) => {
        const action = result.workflow?.nextAction;
        return {
            ok: result.ok,
            operation: result.operation,
            workflowId: result.workflow?.workflowId,
            state: result.workflow?.state,
            revision: result.workflow?.revision,
            nextAction: action && { kind: action.kind, actionId: "actionId" in action ? action.actionId : undefined },
        };
    });
}

test("the CLI and MCP agree on lifecycle results and MCP opens a saved Sequence by ID", async () => {
    const cliProject = await projectFixture.checkout({ prefix: "runwield-attached-parity-cli-" });
    const mcpProject = await projectFixture.checkout({ prefix: "runwield-attached-parity-mcp-" });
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
        cwd: mcpProject,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    try {
        await client.connect(transport);
        const tools = await client.listTools();
        assertEquals(
            tools.tools.map((tool) => tool.name),
            [
                "get_role_instructions",
                "start_planning",
                "activate",
                "open_sequence_review",
                "triage_report",
                "review_reply",
                "status",
                "plan_written",
                "start_execution",
                "task_completed",
                "start_validation",
                "review_diff",
                "review_complete",
                "validation_decision",
                "work_record_completed",
                "get_instructions",
                "get_artifact",
                "get_pending_chat",
                "read_plan",
                "work_record_read",
                "work_record_search",
            ],
        );
        for (const tool of tools.tools) {
            assertEquals(tool.inputSchema.required?.includes("evidence"), false);
            assertEquals(Object.hasOwn(tool.inputSchema.properties ?? {}, "evidence"), false);
        }

        const sequence = tools.tools.find((tool) => tool.name === "open_sequence_review");
        assert(sequence);
        assertEquals(sequence.inputSchema.required, ["operationId", "payload"]);
        const sequenceSchema: AttachedJsonObject = JSON.parse(JSON.stringify(sequence.inputSchema));
        const sequencePayload = schemaObject(schemaObject(sequenceSchema.properties).payload);
        assertEquals(sequencePayload.required, ["planId"]);
        assertEquals(sequencePayload.additionalProperties, false);

        const review = tools.tools.find((tool) => tool.name === "review_complete");
        assert(review);
        const reviewSchema: AttachedJsonObject = JSON.parse(JSON.stringify(review.inputSchema));
        assertReviewPayloadSchema(reviewSchema);
        const status = tools.tools.find((tool) => tool.name === "status");
        assert(status);
        const statusSchema: AttachedJsonObject = JSON.parse(JSON.stringify(status.inputSchema));
        assertEquals(schemaObject(schemaObject(statusSchema.properties).waitForRevision).type, "integer");
        assertEquals(schemaObject(schemaObject(statusSchema.properties).timeoutMs).maximum, 30_000);

        const decision = tools.tools.find((tool) => tool.name === "validation_decision");
        assert(decision);
        const decisionSchema: AttachedJsonObject = JSON.parse(JSON.stringify(decision.inputSchema));
        const decisionPayload = schemaObject(schemaObject(decisionSchema.properties).payload);
        const answerSchema = schemaObject(schemaObject(decisionPayload.properties).answer);
        assertEquals(answerSchema.additionalProperties, false);
        const outcomeSchema = schemaObject(schemaObject(answerSchema.properties).outcome);
        assertEquals(outcomeSchema.enum, ["text", "selected", "canceled", "approved", "feedback"]);
        assertEquals(
            outcomeSchema.description,
            "Match the current interaction type: text for text questions, selected for option choices, canceled for a canceled interaction, and approved or feedback for code-review decisions.",
        );

        const viaCli = await runJourney(
            async (operation, input) => (await spawnAttachedCli(operation, cliProject, input)).result,
        );
        const viaMcp = await runJourney(async (operation, input) => {
            const { evidence: _evidence, ...withoutEvidence } = input;
            const called = await client.callTool({ name: operation, arguments: withoutEvidence });
            const result: AttachedOperationResult = JSON.parse(JSON.stringify(called.structuredContent));
            return result;
        });
        assertEquals(viaMcp, viaCli);

        await seedPlan(mcpProject, "saved-sequence", "# Saved Sequence\n", {
            classification: "PROJECT",
            type: "sequence",
        });
        await seedPlan(mcpProject, "saved-sequence/child", "# Child\n", {
            classification: "PLANNED_CHANGE",
            parentPlan: "saved-sequence",
            order: 1,
            dependencies: [],
            executionAgent: "engineer",
            collaborationRecommendation: "autonomous",
        });
        const saved = await checkoutPlanDocuments.open(mcpProject).load("saved-sequence");
        assert(saved?.attrs.planId);
        const openRequest = {
            name: "open_sequence_review",
            arguments: { operationId: "test-open-saved-sequence", payload: { planId: saved.attrs.planId } },
        };
        const opened = await client.callTool(openRequest);
        assert(!opened.isError, JSON.stringify(opened.structuredContent));
        const result: AttachedJsonObject = JSON.parse(JSON.stringify(opened.structuredContent));
        const workflow = schemaObject(result.workflow);
        assertEquals(schemaObject(schemaObject(workflow.sequence).parent).planId, saved.attrs.planId);
        assertEquals(schemaObject(workflow.nextAction).kind, "review");
        assertEquals(result.sequenceDocuments, undefined);
        const { url } = schemaObject(result.review);
        assert(typeof url === "string");
        const page = await readReviewPagePayload(url);
        assertEquals(
            page.sequenceDocuments?.map(({ planName }) => planName),
            ["saved-sequence", "saved-sequence/child"],
        );
        const browser = new URL(url);
        const approved = await fetch(new URL(`/api/review/decision${browser.search}`, browser), {
            method: "POST",
            body: JSON.stringify({
                approvalAction: "later",
                documentRevision: page.documentRevision,
                reviewRevision: page.reviewRevision,
                documents: page.sequenceDocuments?.map(({ planId, plan }) => ({ planId, plan })),
            }),
        });
        assertEquals(approved.status, 200, await approved.text());
        const retried = await client.callTool(openRequest);
        assert(!retried.isError, JSON.stringify(retried.structuredContent));
        const replay: AttachedJsonObject = JSON.parse(JSON.stringify(retried.structuredContent));
        const settled = schemaObject(replay.workflow);
        assertEquals(settled.workflowId, workflow.workflowId);
        assertEquals(schemaObject(settled.nextAction).kind, "plan_saved");
        assertEquals(replay.review, undefined);
    } finally {
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
        await fsRm(cliProject, { recursive: true }).catch(() => undefined);
        await fsRm(mcpProject, { recursive: true }).catch(() => undefined);
    }
});

for (const adapterContract of [undefined, 0, 1])
    test(
        adapterContract === undefined
            ? "MCP reports update guidance for a legacy plugin without a descriptor and keeps status available"
            : adapterContract === 0
              ? "MCP rejects the stale contract from the loaded plugin instead of using the bundled contract"
              : "MCP submits a Plan and records client and loaded plugin evidence without model-supplied versions",
        async () => {
            const projectRoot = await projectFixture.checkout({ prefix: "runwield-attached-mcp-plan-" });
            const pluginRoot = await fsMkdtemp(join(tmpdir(), "runwield-attached-plugin-"));
            await fsMkdir(join(pluginRoot, ".claude-plugin"));
            await fsWriteFile(join(pluginRoot, ".claude-plugin", "plugin.json"), JSON.stringify({ version: "9.8.7" }));
            if (adapterContract !== undefined)
                await fsWriteFile(join(pluginRoot, "runwield-adapter.json"), JSON.stringify({ adapterContract }));
            const bin = join(pluginRoot, "bin");
            await fsMkdir(bin);
            for (const opener of ["open", "xdg-open"]) {
                await fsWriteFile(join(bin, opener), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
            }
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
                cwd: projectRoot,
                env: {
                    ...{ ...process.env },
                    RUNWIELD_ATTACHED_PLUGIN_ROOT: pluginRoot,
                    PATH: `${bin}:${process.env["PATH"]}`,
                },
                stderr: "pipe",
            });
            const client = new Client({ name: "claude-code", version: EVIDENCE.hostVersion });
            async function call(
                name: AttachedLifecycleOperationName,
                input: AttachedJsonObject,
            ): Promise<AttachedOperationResult> {
                const { evidence: _evidence, ...argumentsWithoutEvidence } = input;
                const result = await client.callTool({ name, arguments: argumentsWithoutEvidence });
                return JSON.parse(JSON.stringify(result.structuredContent));
            }
            try {
                await client.connect(transport);
                const activation = await call("activate", {
                    ...activateInput(),
                    evidence: { ...EVIDENCE, adapterContract: 1 },
                });
                if (adapterContract !== 1) {
                    assert(!activation.ok);
                    assertEquals(activation.rejection.code, "incompatible_adapter");
                    const status = await call("status", {});
                    assert(!status.ok);
                    assertEquals(status.rejection.code, "workflow_not_found");
                    return;
                }
                const ids = pendingTriage(activation);
                const triaged = await call("triage_report", triageReportInput(ids));
                assert(triaged.ok && triaged.workflow.nextAction.kind === "plan");
                await seedPlan(projectRoot, "dark-mode-toggle", "# Toggle\n", {
                    status: "draft",
                    classification: "PLANNED_CHANGE",
                });
                const result = await call(
                    "plan_written",
                    planWrittenInput({
                        workflowId: ids.workflowId,
                        actionId: triaged.workflow.nextAction.actionId,
                        expectedRevision: triaged.workflow.revision,
                    }),
                );
                assert(result.ok);
                assertEquals(result.workflow.state, "awaiting_review");
                const record: AttachedWorkflowRecord = JSON.parse(await readRecordBytes(projectRoot, ids.workflowId));
                for (const accepted of Object.values(record.acceptedOperations)) {
                    assertEquals(accepted.evidence.host, "claude-code");
                    assertEquals(accepted.evidence.hostVersion, EVIDENCE.hostVersion);
                    assertEquals(accepted.evidence.adapterVersion, "9.8.7");
                    assertEquals(accepted.evidence.adapterContract, 1);
                }
            } finally {
                await client.close().catch(() => undefined);
                await transport.close().catch(() => undefined);
                await fsRm(pluginRoot, { recursive: true });
                await fsRm(projectRoot, { recursive: true });
            }
        },
    );

for (const hostVersion of [EVIDENCE.hostVersion, "2.1.302"]) {
    test(`MCP supplies current host ${hostVersion} evidence on action reads and diagnostic status`, async () => {
        const root = await projectFixture.checkout({ prefix: "runwield-attached-mcp-read-" });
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
        const client = new Client({ name: "claude-code", version: hostVersion });
        try {
            const activated = await spawnAttachedCli("activate", root, activateInput());
            const ids = pendingTriage(activated.result);
            const before = await readRecordBytes(root, ids.workflowId);
            await client.connect(transport);
            const response = await client.callTool({ name: "get_instructions", arguments: ids });
            const read: AttachedReadResult = JSON.parse(JSON.stringify(response.structuredContent));
            if (hostVersion === EVIDENCE.hostVersion) {
                assert(read.ok && "instructions" in read);
                assertEquals(read.instructions.role, "router");
            } else {
                assert(!read.ok);
                assertEquals(read.rejection.code, "unsupported_host_version");
                assertEquals("instructions" in read, false);
            }
            const status = await client.callTool({ name: "status", arguments: { workflowId: ids.workflowId } });
            const result: AttachedOperationResult = JSON.parse(JSON.stringify(status.structuredContent));
            assert(result.ok);
            assertEquals(
                result.compatibility?.status,
                hostVersion === EVIDENCE.hostVersion ? undefined : "unsupported_host_version",
            );
            assertEquals(await readRecordBytes(root, ids.workflowId), before);
        } finally {
            await client.close().catch(() => undefined);
            await transport.close().catch(() => undefined);
            await fsRm(root, { recursive: true });
        }
    });
}

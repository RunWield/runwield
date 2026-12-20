import type { GeneratedWorkRecordSections } from "@runwield/workflow/work-record-recording";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { runNativeWorkRecordRecorder } from "@runwield/session-runtime/work-record-recorder";
import type { IsolatedAgentSessionOptions } from "@runwield/session-runtime/agent-workflow-step";
import { workflowEvents } from "@runwield/workflow/events";

import { assertEquals, assertExists, assertRejects, assertThrows } from "../../assertions.ts";
const acceptedSections: GeneratedWorkRecordSections = {
    title: "Search cache",
    summary: "Search uses a local cache.",
    outOfScope: "No remote cache.",
};

function recorderTool(options: IsolatedAgentSessionOptions) {
    const tool = options.customTools?.find(({ name }) => name === "work_record_completed");
    assertExists(tool);
    // The Recorder completion tool does not use the extension context.
    const execute = tool.execute as (
        toolCallId: string,
        args: GeneratedWorkRecordSections,
    ) => ReturnType<ToolDefinition["execute"]>;
    return { tool, execute };
}

function submitRecorderSections(options: IsolatedAgentSessionOptions, args: GeneratedWorkRecordSections) {
    const { execute } = recorderTool(options);
    const owner = { sessionManager: options.sessionManager, dispose() {} };
    return workflowEvents(options.hostedSession).withSource(owner, () =>
        Promise.resolve(execute(crypto.randomUUID(), args)),
    );
}

for (const field of ["deviationsFromPlan", "deferredWork"] as const) {
    test(`Native Recorder tool rejects obsolete ${field} arguments and accepts corrected sections`, async () => {
        const result = await runNativeWorkRecordRecorder(
            { cwd: tmpdir(), prompt: "Record the outcome.", acceptSections: (sections) => Promise.resolve(sections) },
            {
                async runIsolatedAgentSession(options) {
                    const { tool } = recorderTool(options);
                    const args = { ...acceptedSections, [field]: "Legacy input." };
                    assertThrows(
                        () =>
                            validateToolArguments(tool, {
                                type: "toolCall",
                                id: "record",
                                name: tool.name,
                                arguments: { ...args },
                            }),
                        Error,
                        `${field}: unknown field`,
                    );

                    const rejected = await submitRecorderSections(options, args);
                    assertEquals(rejected.details, { accepted: false });
                    assertEquals(rejected.terminate, false);
                    assertEquals(workflowEvents(options.hostedSession).pending(), []);

                    const accepted = await submitRecorderSections(options, acceptedSections);
                    assertEquals(accepted.terminate, true);
                    return [];
                },
            },
        );
        assertEquals(result, acceptedSections);
    });
}

for (const succeeds of [true, false]) {
    test(`Native Recorder waits for MCP disposal after ${succeeds ? "success" : "failure"}`, async () => {
        const closing = Promise.withResolvers<void>();
        const allowClose = Promise.withResolvers<void>();
        const recording = runNativeWorkRecordRecorder(
            { cwd: tmpdir(), prompt: "Record the outcome.", acceptSections: (sections) => Promise.resolve(sections) },
            {
                async runIsolatedAgentSession(options) {
                    await options.hostedSession.setMcpIntegration({
                        getTools: () => [],
                        bindRoot: () => undefined,
                        runCommand: () => Promise.resolve([]),
                        async close() {
                            closing.resolve();
                            await allowClose.promise;
                        },
                    });
                    if (!succeeds) throw new Error("Recorder provider failed.");
                    await submitRecorderSections(options, acceptedSections);
                    return [];
                },
            },
        );
        let settled = false;
        const markSettled = () => {
            settled = true;
        };
        const observed = recording.then(markSettled, markSettled);
        try {
            await Promise.race([closing.promise, observed]);
            await setImmediate();
            assertEquals(settled, false);
        } finally {
            allowClose.resolve();
        }
        if (succeeds) {
            assertEquals(await recording, acceptedSections);
        } else {
            await assertRejects(() => recording, Error, "Recorder provider failed.");
        }
    });
}

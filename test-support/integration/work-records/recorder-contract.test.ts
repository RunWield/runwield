import { ok } from "node:assert/strict";
import { backfillRecordingFixture, recorderSubmitting } from "./test-fixtures/recording.ts";
import { withRetainedPlanFixture } from "../plans/testing/retained-plan-fixture.ts";
import { seedPlan } from "../plans/testing/plan-state-fixture.ts";
import { test } from "node:test";
import { mkdtemp as fsMkdtemp, rm as fsRm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { runNativeWorkRecordRecorder } from "@runwield/session-runtime/work-record-recorder";
import type { IsolatedAgentSessionOptions } from "@runwield/session-runtime/agent-workflow-step";
import { workflowEvents } from "@runwield/workflow/events";

import { assertEquals, assertExists, assertRejects, assertThrows } from "../../assertions.ts";
import { findWorkRecordById } from "@runwield/plans/work-record-store";

import {
    workRecords,
    type GeneratedWorkRecordSections,
    type WorkRecordFrontMatter,
} from "@runwield/plans/work-records";
import { createWorkRecordMnemotecaFixture } from "./test-fixtures/mnemoteca-port.ts";

import { captureScriptProcess } from "../../../scripts/script-process.ts";
import { packageFixture } from "../plans/testing/plan-package-fixture.ts";
import { openProjectPlanStore } from "@runwield/plans/store";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";
import { recordPlanEvent } from "../plans/testing/plan-state-fixture.ts";
import { readFile } from "node:fs/promises";

test("process loss after a native tool acknowledgement preserves the reserved ID and first text", async () => {
    const f = await packageFixture();
    try {
        const store = openProjectPlanStore(f.identity.projectId);
        const plan = await store.create({
            planName: "accepted",
            contextMarkdown: "# Accepted",
            definition: { classification: "PLANNED_CHANGE" },
        });
        await recordPlanEvent({
            cwd: f.root,
            planName: "accepted",
            currentStatus: "draft",
            event: "manual_user_verified",
            details: { userVerificationNote: "Verified locally." },
        });
        const observation = join(f.root, "reserved-id");
        const crashed = await captureScriptProcess(process.execPath, {
            cwd: f.root,
            args: [
                new URL("./test-fixtures/accepted-native-recording-process.ts", import.meta.url).pathname,
                f.root,
                observation,
            ],
        });
        assertEquals(crashed.code, 71, new TextDecoder().decode(crashed.stderr));
        const id = await readFile(observation, "utf8");
        let turns = 0;
        const recovered = await openWorkRecordRecording(f.root, {
            localIndexProcess: createWorkRecordMnemotecaFixture(),
            runRecorder() {
                turns++;
                throw new Error("The acknowledged tool must not be rerun.");
            },
        }).retry("accepted");
        assertEquals(turns, 0);
        ok(recovered.status === "generated" || recovered.status === "linked", recovered.message);
        assertEquals(recovered.recordId, id);
        assertEquals((await store.read(plan.planId)).attrs.workRecord?.recordId, id);
        const record = await store.workRecords.read(id);
        ok(record?.markdown.includes("Exact content acknowledged before exit."));
        assertEquals((await store.workRecords.list()).length, 1);
    } finally {
        await f.cleanup();
    }
});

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

for (const recorded of [false, true]) {
    test(`Work Records contain only recorded deviations (recorded: ${recorded})`, async () => {
        const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        try {
            await withRetainedPlanFixture(cwd, async () => {
                await seedPlan(cwd, "cache", "# Search cache", {
                    planId: "plan-cache",
                    classification: "PLANNED_CHANGE",
                    status: "verified",
                    planDeviations: recorded
                        ? [
                              {
                                  id: "call-cache",
                                  supersededRequirement: "Use a remote cache.",
                                  replacementRequirement: "Use a local cache.",
                                  approvedAt: "2026-09-10T00:00:00.000Z",
                              },
                          ]
                        : [],
                });
                const result = await backfillRecordingFixture(cwd, {
                    runRecorder: recorderSubmitting(() =>
                        Promise.resolve({
                            title: "Search cache",
                            summary: "Search uses a local cache.",
                            deviationsFromPlan: "A rerun passed.",
                            deferredWork: "Retry later.",
                            outOfScope: "This work does not include a remote cache.",
                        }),
                    ),
                    localIndexProcess: createWorkRecordMnemotecaFixture(),
                });
                ok(result.outcomes[0].status === "generated", JSON.stringify(result.outcomes[0]));
                assertExists(result.outcomes[0].recordId);
                const record = await findWorkRecordById(cwd, result.outcomes[0].recordId);
                assertExists(record);
                assertEquals(
                    record.sections["Deviations from Plan"],
                    recorded
                        ? "1. Superseded requirement: Use a remote cache.\n   Replacement requirement: Use a local cache."
                        : undefined,
                );
                assertEquals(record.sections["Out of Scope"], "This work does not include a remote cache.");
                assertEquals(record.body.includes("## Deferred Work"), false);
                assertEquals(record.body.includes("Additional Recorder notes"), false);
                assertEquals(record.body.includes("A rerun passed"), false);
            });
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

for (const heading of ["Out of Scope", "Deferred Work"]) {
    test(`Work Record readers retain ${heading}`, () => {
        const record = workRecords.documents.parse(
            `---
kind: work_record
recordId: 11111111-1111-4111-8111-111111111111
status: approved
scope: planned_change
origin: external
completionMode: verified
createdAt: 2026-07-14T08:32:00-04:00
---
# Search cache

## Summary

Search uses a local cache.

## ${heading}

No remote cache.`,
        );
        assertEquals(record.sections[heading], "No remote cache.");
    });
}

interface CompletionLabelCase {
    mode: Exclude<WorkRecordFrontMatter["completionMode"], "verified">;
    label: string;
}

const completionLabels: CompletionLabelCase[] = [
    {
        mode: "user_verified",
        label: "The user attested verification; RunWield Workflow Validation did not establish this result.",
    },
    {
        mode: "closed_without_verification",
        label: "This work was completed but RunWield Workflow Validation was skipped.",
    },
    { mode: "done_enough", label: "The Epic was closed as done enough." },
];
for (const { mode, label } of completionLabels) {
    for (const modelLabel of [false, true]) {
        test(`Completion label appears once (${mode}, model label: ${modelLabel})`, async () => {
            const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
            try {
                await withRetainedPlanFixture(cwd, async () => {
                    await seedPlan(cwd, "cache", "# Search cache", {
                        planId: "plan-cache",
                        classification: mode === "done_enough" ? "PROJECT" : "PLANNED_CHANGE",
                        status: mode === "done_enough" ? "verified" : mode,
                        ...(mode === "done_enough" ? { epicCompletionMode: "done_enough" } : {}),
                        userVerificationNote: "│ Checked   in staging. │",
                        closedWithoutVerificationReason: "User accepted the scope.",
                    });
                    const note = mode === "user_verified" ? " User verification note: Checked in staging." : "";
                    const reason =
                        mode === "closed_without_verification" ? " Closure reason: User accepted the scope." : "";
                    const result = await backfillRecordingFixture(cwd, {
                        runRecorder: recorderSubmitting(() =>
                            Promise.resolve({
                                title: "Search cache",
                                summary: `${modelLabel ? label + note + reason + " " : ""}Search uses a local cache.`,
                            }),
                        ),
                        localIndexProcess: createWorkRecordMnemotecaFixture(),
                    });
                    ok(result.outcomes[0].status === "generated", JSON.stringify(result.outcomes[0]));
                    assertExists(result.outcomes[0].recordId);
                    const record = await findWorkRecordById(cwd, result.outcomes[0].recordId);
                    assertExists(record);
                    assertEquals(record.attrs.completionMode, mode);
                    assertEquals(record.summary.split(label).length - 1, 1);
                    if (mode === "user_verified") {
                        assertEquals(record.summary.split("Checked in staging.").length - 1, 1);
                        assertEquals(record.summary.includes("│"), false);
                    }
                    if (mode === "closed_without_verification") {
                        assertEquals(record.summary.split("User accepted the scope.").length - 1, 1);
                    }
                });
            } finally {
                await fsRm(cwd, { recursive: true });
            }
        });
    }
}

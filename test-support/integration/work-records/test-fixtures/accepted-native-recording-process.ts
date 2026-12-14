import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { GeneratedWorkRecordSections } from "@runwield/plans/work-records";
import { bindNativeWorkRecordRecorder } from "@runwield/session-runtime/work-record-recorder";
import { workflowEvents } from "@runwield/workflow/events";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";

const [root, observation] = process.argv.slice(2);
const runRecorder = bindNativeWorkRecordRecorder({
    async runIsolatedAgentSession(options) {
        const tool = options.customTools?.find(({ name }) => name === "work_record_completed");
        assert.ok(tool);
        const execute = tool.execute as (
            toolCallId: string,
            sections: GeneratedWorkRecordSections,
        ) => ReturnType<ToolDefinition["execute"]>;
        const owner = { sessionManager: options.sessionManager, dispose() {} };
        const submission = await workflowEvents(options.hostedSession).withSource(owner, () =>
            execute("submit", { title: "Accepted receipt", summary: "Exact content acknowledged before exit." }),
        );
        assert.deepEqual(submission.details, {
            accepted: true,
            title: "Accepted receipt",
            summary: "Exact content acknowledged before exit.",
        });
        process.exit(71);
    },
});
await openWorkRecordRecording(root, {
    runRecorder(task, signal) {
        writeFileSync(observation, task.recordId);
        return runRecorder(task, signal);
    },
}).automatic("accepted");
throw new Error("Fixture exited the Recorder before acknowledgement.");

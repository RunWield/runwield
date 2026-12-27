import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import {
    appendTranscriptEntry,
    makeManagedSessionFixture,
} from "../session-runtime/testing/managed-session-fixture.ts";
import { projectAggregateTranscript } from "@runwield/session-runtime/transcript";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

function projectSavedSession(fixture: Awaited<ReturnType<typeof makeManagedSessionFixture>>) {
    const id = fixture.session.runwieldSessionId;
    const manifest = fixture.store.readSessionManifest(id, fixture.session.projectId);
    ok(manifest);
    return projectAggregateTranscript({
        cwd: fixture.projectRoot,
        runwieldSessionId: id,
        currentSegmentId: manifest.currentSegmentId,
        segments: manifest.segments,
        limit: 20,
    });
}

test("a fresh open selects the new segment after another execution rolls over", async () => {
    await withRuntimeCommandFixture("restart-selected-segment-", async ({ homeDir, projectRoot }) => {
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        const workspace = fixture.openRuntime("workspace", "workspace-owner");
        const tui = fixture.openRuntime("tui", "tui-owner");
        try {
            const rolled = await workspace.runtime.rollManagedSessionSegment(workspace.adoptedSessionId, {
                kind: "semantic_repair",
                continuation: { mode: "repair" },
            });
            const reopened = await tui.runtime.resumeSession({
                cwd: projectRoot,
                sessionId: fixture.session.runwieldSessionId,
            });
            equal(reopened.sessionManagerId, rolled.piSessionId);
            equal(reopened.sessionPath, rolled.transcriptPath);
            equal(
                tui.runtime.getSessionSnapshot(reopened.sessionId)?.managed?.currentSegmentId,
                rolled.successorSegmentId,
            );
            ok(
                reopened.replayEvents.some(
                    (event) => event.type === "assistant_text_delta" && event.delta.includes("Committed hello."),
                ),
            );
        } finally {
            await workspace.close();
            await tui.close();
            await fixture.cleanup();
        }
    });
});

test("aggregate readers fail closed with sanitized damaged-transcript diagnostics", async () => {
    const fixture = await makeManagedSessionFixture();
    try {
        const original = await readFile(fixture.transcriptPath, "utf8");
        await writeFile(fixture.transcriptPath, original.replace(fixture.session.piSessionId, "unexpected-id"));
        const projection = await projectSavedSession(fixture);
        equal(projection.ok, false);
        if (projection.ok) throw new Error("A foreign Pi ID must not project events");
        equal(projection.events.length, 0);
        equal(projection.message.includes(fixture.projectRoot), false);
        equal(projection.message.includes("unexpected-id"), false);
    } finally {
        await fixture.cleanup();
    }
});

test("saved projection reads a complete append without a separate publish step", async () => {
    const fixture = await makeManagedSessionFixture();
    try {
        await appendTranscriptEntry(fixture.transcriptPath, "saved-tail", "A later saved reply.");
        const projection = await projectSavedSession(fixture);
        ok(projection.ok);
        ok(
            projection.events.some(
                (event) => event.type === "assistant_text_delta" && event.delta.includes("Committed hello."),
            ),
        );
        ok(
            projection.events.some(
                (event) => event.type === "assistant_text_delta" && event.delta.includes("A later saved reply."),
            ),
        );
    } finally {
        await fixture.cleanup();
    }
});

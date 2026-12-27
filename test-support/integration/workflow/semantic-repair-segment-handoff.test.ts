import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { makeManagedSessionFixture } from "../session-runtime/testing/managed-session-fixture.ts";

test("two semantic repair rollovers retain ordered segments and no Reviewer segments", async () => {
    const fixture = await makeManagedSessionFixture();
    const handle = fixture.openRuntime("test", "repair-owner");
    try {
        const first = handle.store.getCurrentSessionSegment(fixture.session.runwieldSessionId);
        ok(first);
        let previousId = first.segmentId;
        for (const round of [1, 2]) {
            const rolled = await handle.runtime.rollManagedSessionSegment(handle.adoptedSessionId, {
                kind: "semantic_repair",
                continuation: { mode: "repair", round },
            });
            equal(rolled.predecessorSegmentId, previousId);
            previousId = rolled.successorSegmentId;
            match(await readFile(rolled.transcriptPath, "utf8"), /runwield\.pending_segment_continuation/);
        }
        const segments = handle.store.listSessionTranscriptSegments(fixture.session.runwieldSessionId);
        deepEqual(
            segments.map(({ ordinal, kind }) => [ordinal, kind]),
            [
                [0, "planning"],
                [1, "semantic_repair"],
                [2, "semantic_repair"],
            ],
        );
        equal(segments[1].lineageParentSegmentId, first.segmentId);
        equal(segments[2].lineageParentSegmentId, segments[1].segmentId);
        equal(handle.store.getCurrentSessionSegment(fixture.session.runwieldSessionId)?.segmentId, previousId);
    } finally {
        await handle.close();
        await fixture.cleanup();
    }
});

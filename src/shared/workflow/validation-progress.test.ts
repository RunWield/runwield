import { getCwd } from "../../constants.ts";
import { test } from "node:test";
import { assertEquals, assertThrows } from "../../testing/assertions.ts";

import { HostedSession } from "@runwield/session-runtime/host";
import { createSessionRuntimeEvent } from "@runwield/session-runtime/events";
import { createValidationProgress } from "@runwield/workflow/state";
import { sessionValidationFeedback } from "@runwield/session-runtime/validation-feedback";

test("rejected validation progress is not cached for later status events", () => {
    const hostedSession = new HostedSession({ id: "rejected-validation-progress", cwd: getCwd() });
    hostedSession.setEventSink((event: Parameters<typeof createSessionRuntimeEvent>[1]) => {
        createSessionRuntimeEvent(hostedSession.id, event);
    });
    const invalid = createValidationProgress({
        kind: "workflow",
        outcome: "running",
        stage: "semantic_review",
        cycle: 1,
        maxCycles: 3,
        totalCycle: 1,
        checks: {
            ci: "passed",
            semanticReview: "pending",
            humanReview: "pending",
            merge: "pending",
        },
    });

    assertThrows(
        () => sessionValidationFeedback.emitStatus(hostedSession, "Starting semantic review.", "info", invalid),
        TypeError,
        "semantic_review stage requires active or completed semantic review",
    );
    assertEquals(sessionValidationFeedback.getProgress(hostedSession), undefined);

    sessionValidationFeedback.emitStatus(hostedSession, "Retrying without stale progress.");
    assertEquals(sessionValidationFeedback.getProgress(hostedSession), undefined);
});

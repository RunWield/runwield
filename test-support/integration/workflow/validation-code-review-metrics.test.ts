import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { workflowMetrics, type WorkflowMetricV1Input } from "@runwield/workflow/metrics";
import { hostFixture, hostRequest } from "./testing/validation-host-fixture.ts";

for (const approved of [true, false]) {
    test(`Code Review ${approved ? "approval" : "feedback"} records prior AI approval without private content`, async (t) => {
        const fixture = await hostFixture({ nonGit: true, command: "true", recordMetrics: true });
        t.after(() => fixture.dispose());
        const reviewer = hostRequest(await fixture.turn(), "reviewer");
        const decision = hostRequest(
            await fixture.turn({
                kind: "reviewer",
                identity: reviewer.identity,
                coverage: [],
                outcome: { approved: true },
            }),
            "decision",
        );
        assert.equal(
            (await fixture.turn({ kind: "decision", identity: decision.identity, answer: { outcome: "canceled" } }))
                .kind,
            "paused",
        );
        const reopened = hostRequest(await fixture.turn(), "decision");
        const answer = {
            kind: "decision" as const,
            identity: reopened.identity,
            answer: {
                outcome: "selected",
                _meta: {
                    approved,
                    feedback: "private feedback text",
                    annotations: [{ file: "private-source.ts", line: 1, text: "private annotation" }],
                },
            },
        };
        for (let replay = 0; replay < 2; replay++)
            hostRequest(await fixture.turn(answer), approved ? "recorder" : "repair");
        const serialized = await readFile(workflowMetrics.projects.journalPath(fixture.root), "utf8");
        const entries: WorkflowMetricV1Input[] = serialized
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        const recorded = entries.filter(({ event }) => event === "code_review_decision");
        assert.equal(recorded.length, 1);
        assert.deepEqual(recorded[0]?.details, {
            decision: approved ? "approved" : "changes_requested",
            semanticRound: 1,
            aiReviewOutcome: "approved",
            codeReviewRound: 1,
            hasFeedback: true,
            annotationCount: 1,
        });
        for (const privateValue of ["private feedback text", "private-source.ts", "private annotation"])
            assert.equal(serialized.includes(privateValue), false);
    });
}

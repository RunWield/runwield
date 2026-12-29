import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { captureReviewCandidate, type ReviewSnapshot } from "@runwield/projects";
import {
    inheritedReviewComparison,
    inheritedReviewFixture,
    inheritedReviewPath,
    requiredReviewPaths,
} from "../../fixtures/inherited-review.ts";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { HostedSession } from "@runwield/session-runtime/host";
import { createValidationSessionPort } from "@runwield/session-runtime/host/validation";
import { workflowMetrics, type WorkflowMetricV2Input } from "@runwield/workflow/metrics";
import { createLedger } from "@runwield/workflow/state";
import { reviewerPrompt, runSemanticReviewer } from "@runwield/workflow/validation-semantic";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

const diff = "diff --git a/example.ts b/example.ts\n--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n-old\n+new\n";

function review(
    cwd: string,
    hosted: HostedSession,
    candidate: Pick<ReviewSnapshot, "diff" | "inherited"> = { diff, inherited: [] },
) {
    const ledger = createLedger();
    return runSemanticReviewer(
        createValidationSessionPort(hosted),
        {
            kind: "reviewer",
            identity: {
                attemptId: crypto.randomUUID(),
                generation: crypto.randomUUID(),
                semanticRound: 1,
                reviewMode: "discovery",
                correctionCount: 0,
                diffHash: "candidate",
            },
            cwd,
            prompt: reviewerPrompt(
                "# Budget\n\nCheck the changed file.",
                candidate.diff,
                ledger,
                "full",
                undefined,
                candidate.inherited,
            ),
            reviewMode: "discovery",
            requiredScope: "full",
            fullDiff: candidate.diff,
            repairDiff: "",
            inherited: candidate.inherited,
        },
        ledger,
    );
}

test("the live Reviewer has a bounded model budget even when successive tool calls differ", async () => {
    await withRuntimeCommandFixture("review-budget-", async ({ projectRoot, setModelResponseFactories }) => {
        const hosted = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
        try {
            await writeFile(
                join(projectRoot, "probe.txt"),
                Array.from({ length: 101 }, (_, i) => String(i)).join("\n"),
            );
            await setCustomSetting("workflowMetrics", true, "project", projectRoot);
            let calls = 0;
            setModelResponseFactories(
                Array.from({ length: 101 }, () => () => {
                    calls++;
                    return fauxAssistantMessage(fauxToolCall("read", { path: "probe.txt", offset: calls, limit: 1 }));
                }),
            );
            await assert.rejects(review(projectRoot, hosted), /complete|budget|stop/i);
            assert.equal(calls, 100);
            await workflowMetrics.recording.drain();
            const rows: WorkflowMetricV2Input[] = (
                await readFile(workflowMetrics.projects.journalPath(projectRoot), "utf8")
            )
                .trim()
                .split("\n")
                .map((row) => JSON.parse(row));
            const stopped = rows.filter(({ event }) => event === "execution_finished");
            assert.equal(stopped.length, 1);
            assert.equal(stopped[0]?.outcome, "failed");
        } finally {
            await hosted.dispose();
        }
    });
});

test("a live Reviewer returns accepted coverage and leaves a plain-text stopping point unfinished", async () => {
    await withRuntimeCommandFixture("review-budget-verdict-", async ({ projectRoot, setModelMessages }) => {
        const hosted = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
        try {
            setModelMessages(
                Array.from({ length: 4 }, () => fauxAssistantMessage(fauxText("The review is unfinished."))),
            );
            await assert.rejects(review(projectRoot, hosted), /review_complete/);
            setModelMessages([
                fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path: "example.ts" })),
                fauxAssistantMessage(fauxToolCall("review_complete", { approved: true })),
            ]);
            const outcome = await review(projectRoot, hosted);
            assert.equal(outcome.approved, true);
        } finally {
            await hosted.dispose();
        }
    });
});

test("CORE-REV-10 CORE-REV-11: Semantic Review accepts a merge verdict without reading inherited changes and rejects it until conflict and post-merge edits are read", async (t) => {
    await withRuntimeCommandFixture("review-merge-", async ({ setModelResponseFactories }) => {
        const cwd = await inheritedReviewFixture.checkout();
        t.after(() => rm(cwd, { recursive: true, force: true }));
        const candidate = await captureReviewCandidate(cwd, inheritedReviewComparison);
        const hosted = new HostedSession({ id: crypto.randomUUID(), cwd });
        try {
            const approve = () => fauxAssistantMessage(fauxToolCall("review_complete", { approved: true }));
            let feedback = "";
            let listing = "";
            setModelResponseFactories([
                () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "list" })),
                approve,
                ({ messages }) => {
                    for (const message of messages) {
                        if (message.role !== "toolResult") continue;
                        const text = message.content
                            .flatMap((part) => (part.type === "text" ? [part.text] : []))
                            .join("\n");
                        if (message.toolName === "review_complete") feedback = text;
                        if (message.toolName === "review_diff") listing = text;
                    }
                    return fauxAssistantMessage(
                        fauxToolCall("review_diff", { command: "show", path: requiredReviewPaths[0] }),
                    );
                },
                ...requiredReviewPaths
                    .slice(1)
                    .map((path) => () => fauxAssistantMessage(fauxToolCall("review_diff", { command: "show", path }))),
                approve,
            ]);
            const outcome = await review(cwd, hosted, candidate).catch((error: Error) => error);
            for (const path of requiredReviewPaths) assert.ok(feedback.includes(`"path":"${path}"`), feedback);
            assert.ok(!feedback.includes(inheritedReviewPath), "The early verdict required the inherited snapshot");
            if (outcome instanceof Error) throw outcome;
            assert.equal(outcome.approved, true);
            assert.match(listing, /snapshots\/big\.snap[^\n]*Inherited change from [\da-f]{7} — reading optional/);
        } finally {
            await hosted.dispose();
        }
    });
});

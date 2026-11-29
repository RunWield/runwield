import { deepEqual, equal, ok, rejects, throws } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
    operationDigest,
    operationReceiptResultPath,
    retainPlanReviewOperationResult,
    runReceiptedOperation,
} from "@runwield/plans/operation-receipts";
import { plans } from "@runwield/plans";
import { getPlanRevisionForText, injectFrontMatter, planDocumentMarkdown } from "@runwield/plans/format";
import { packageFixture } from "../shared/testing/plan-package-fixture.ts";
import { loadPlan } from "../shared/testing/plan-query-fixture.ts";
import { seedPlan } from "../shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../shared/testing/retained-plan-fixture.ts";
import { resumeRetainedReviewWrite } from "./review.ts";
import {
    readSequenceOperationResult,
    retainSequenceOperationResult,
    settleSequenceOperationResult,
} from "./operation-results.ts";

test("the Sequence result driver retains legacy JSON and replays the same decision", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sequence-result-"));
    const operationId = randomUUID();
    const digest = operationDigest(JSON.stringify({ operation: "approve-sequence" }));
    const planId = "sequence-one";
    const childPlanId = plans.identity.parse("sequence-child")!;
    const result = {
        approved: true,
        revision: "1".repeat(64),
        approvalAction: "run" as const,
        feedback: "Plan valid — résumé",
        workflowOutcome: {
            outcome: "approved_execute" as const,
            planName: "sequence/child",
            triageMeta: { planId: childPlanId },
        },
    };
    try {
        settleSequenceOperationResult(directory, "invalid");
        settleSequenceOperationResult(directory, operationId);
        await rejects(
            runReceiptedOperation(
                directory,
                operationId,
                digest,
                planId,
                () => {
                    retainSequenceOperationResult(result);
                    return Promise.reject(new Error("Interrupted after retaining the Sequence decision."));
                },
                true,
            ),
            /Interrupted after retaining/,
        );
        const resultPath = operationReceiptResultPath(directory, operationId, "sequence-review-results");
        const saved = await readFile(resultPath, "utf8");
        equal(saved, JSON.stringify({ operationId, digest, planId, result }, null, 2) + "\n");
        throws(() => readSequenceOperationResult(directory, operationId, planId), /has not committed/);

        await writeFile(
            resultPath,
            JSON.stringify({
                operationId,
                digest,
                planId,
                result: { ...result, planAttrs: { summary: "The former duplicate Sequence attributes" } },
            }),
        );
        settleSequenceOperationResult(directory, operationId);
        const replay = await runReceiptedOperation(
            directory,
            operationId,
            digest,
            planId,
            () => Promise.reject(new Error("A settled Sequence operation must not rerun.")),
            true,
        );
        equal(replay.status, "completed");
        equal(replay.revision, result.revision);
        deepEqual(readSequenceOperationResult(directory, operationId, planId), result);

        const child = { planId: childPlanId, revision: "2".repeat(64) };
        const proof = { parentPlanId: planId, parentRevision: result.revision, childPlanName: "sequence/child", child };
        settleSequenceOperationResult(directory, operationId, { ...proof, parentRevision: "3".repeat(64) });
        deepEqual(readSequenceOperationResult(directory, operationId, planId), result);
        settleSequenceOperationResult(directory, operationId, proof);
        deepEqual(readSequenceOperationResult(directory, operationId, planId), {
            ...result,
            workflowOutcome: { ...result.workflowOutcome, approval: child },
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

for (const change of ["proven review write", "foreign edit"] as const) {
    test(`retained review restart preserves ${change}`, async () => {
        const fixture = await packageFixture();
        const directory = await mkdtemp(join(tmpdir(), "retained-review-result-"));
        try {
            await withRetainedPlanFixture(fixture.root, async () => {
                const name = "retained-review";
                const planId = "retained-review-plan";
                await seedPlan(fixture.root, name, "# Original\n", {
                    planId,
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                });
                const source = await loadPlan(fixture.root, name);
                ok(source);
                const after = planDocumentMarkdown(
                    injectFrontMatter("# Reviewed\n", { ...source.attrs, status: "approved" }),
                );
                const revision = await getPlanRevisionForText(after);
                const operationId = randomUUID();
                const digest = operationDigest(JSON.stringify({ name, decision: "approved" }));
                const result = { approved: true, revision };
                await rejects(
                    runReceiptedOperation(directory, operationId, digest, planId, () => {
                        retainPlanReviewOperationResult(result, {
                            path: source.path,
                            planId,
                            planName: name,
                            beforeRevision: source.revision,
                            afterRevision: revision,
                            markdown: after,
                            controllerRevision: source.controllerRevision,
                            controllerState: {},
                        });
                        return Promise.reject(new Error("Interrupted after staging the retained review."));
                    }),
                    /Interrupted after staging/,
                );
                const observed =
                    change === "proven review write" ? after : source.markdown.replace("Original", "Outside editing");
                await writeFile(source.path, observed);
                const retry = () =>
                    runReceiptedOperation(directory, operationId, digest, planId, async () => {
                        const applied = await resumeRetainedReviewWrite(fixture.root, {
                            cwd: fixture.root,
                            planName: name,
                            planPath: source.path,
                            planWithFrontMatter: source.markdown,
                            planRevision: source.revision,
                            originalAttrs: source.attrs,
                        });
                        deepEqual(applied, result);
                        return { revision };
                    });
                if (change === "proven review write") equal((await retry()).status, "completed");
                else await rejects(retry(), /Current edits were preserved/);
                equal(await readFile(source.path, "utf8"), observed);
            });
        } finally {
            await Promise.all([fixture.cleanup(), rm(directory, { recursive: true, force: true })]);
        }
    });
}

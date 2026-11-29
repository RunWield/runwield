import { deepEqual, equal, rejects, throws } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { normalizePlanId } from "@runwield/plan-storage-format";
import {
    inspectOperationReceipt,
    operationDigest,
    operationReceiptResultPath,
    readPlanReviewOperationResult,
    readSequenceOperationResult,
    readSequenceReviewOperationResult,
    retainPlanReviewOperationResult,
    retainSequenceOperationResult,
    runReceiptedOperation,
    sequenceReviewDocumentRevision,
    settleSequenceOperationResult,
} from "./operation-receipts.ts";

for (const reserved of [false, true]) {
    test(`a review resumes registration ${reserved ? "after" : "before"} its guard was written`, async () => {
        const directory = await mkdtemp(join(tmpdir(), "review-registration-"));
        const operationId = randomUUID();
        const planId = randomUUID();
        const digest = operationDigest(JSON.stringify({ approvalAction: "later", planId }));
        const receipt = join(directory, "operations", `${operationId}.json`);
        const guard = join(directory, "operation-identities", `${operationId}.json`);
        const result = { approved: true, revision: "1".repeat(64) };
        try {
            await mkdir(dirname(receipt));
            await writeFile(
                receipt,
                JSON.stringify({
                    version: 1,
                    operationId,
                    digest,
                    planId,
                    registrationPending: true,
                    outcome: { operationId, status: "unstarted" },
                }),
            );
            if (reserved) {
                await mkdir(dirname(guard));
                await writeFile(guard, JSON.stringify({ digest }));
            }
            equal(inspectOperationReceipt(directory, operationId, planId).status, "unavailable");
            const unexpected = () => Promise.reject(new Error("Review should not run."));
            await rejects(
                runReceiptedOperation(directory, operationId, "2".repeat(64), planId, unexpected, true),
                /different request/,
            );
            const committed = await runReceiptedOperation(
                directory,
                operationId,
                digest,
                planId,
                (recovering) => {
                    equal(recovering, false);
                    equal(inspectOperationReceipt(directory, operationId, planId).status, "pending");
                    retainPlanReviewOperationResult(result);
                    return Promise.resolve({ revision: result.revision });
                },
                true,
            );
            equal(committed.status, "completed");
            deepEqual(await runReceiptedOperation(directory, operationId, digest, planId, unexpected, true), committed);
            await unlink(receipt);
            await rejects(
                runReceiptedOperation(directory, operationId, digest, planId, unexpected, true),
                /Reserved operation evidence is unavailable/,
            );
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
}

test("Sequence document revision keeps the existing displayed revision encoding", () => {
    equal(
        sequenceReviewDocumentRevision([
            { planId: "parent", revision: "parent-revision" },
            { planId: "child", revision: "child-revision" },
        ]),
        "94325ec55085571dfd14d1286bb82101c1d4ca9dc0d21433d45a3e94e81c1f33",
    );
});

test("legacy and current review receipts return only the committed decision fields", async () => {
    const directory = await mkdtemp(join(tmpdir(), "review-result-"));
    try {
        const operationId = randomUUID();
        const planId = randomUUID();
        const revision = "1".repeat(64);
        const planAttrs = {
            status: "approved" as const,
            classification: "PLANNED_CHANGE" as const,
            executionAgent: "frontend-engineer" as const,
            collaborationRecommendation: "pair" as const,
        };
        const result = { approved: true, revision, feedback: "Preserve this annotation.", planAttrs };
        const legacyResult = {
            ...result,
            planAttrs: { ...planAttrs, summary: "Definition prose", affectedPaths: ["src/private.ts"] },
        };
        const resultPath = operationReceiptResultPath(directory, operationId, "plan-review-results");
        await runReceiptedOperation(directory, operationId, operationDigest(JSON.stringify({ planId })), planId, () => {
            retainPlanReviewOperationResult(legacyResult);
            return Promise.resolve({ revision });
        });

        deepEqual(JSON.parse(await readFile(resultPath, "utf8")), { result });
        const compact = { ...result, planId };
        deepEqual(readPlanReviewOperationResult(directory, operationId, planId), compact);
        await writeFile(resultPath, JSON.stringify({ result: legacyResult }));
        deepEqual(readPlanReviewOperationResult(directory, operationId, planId), compact);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("the Sequence result driver retains legacy JSON and replays the same decision", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sequence-result-"));
    const operationId = randomUUID();
    const digest = operationDigest(JSON.stringify({ operation: "approve-sequence" }));
    const planId = normalizePlanId("sequence-one")!;
    const childPlanId = normalizePlanId("sequence-child")!;
    const result = {
        approved: true,
        revision: "1".repeat(64),
        approvalAction: "run" as const,
        feedback: "Plan valid — résumé",
        workflowOutcome: {
            outcome: "approved_execute" as const,
            planName: "sequence/child",
            triageMeta: { planId: childPlanId },
            images: [{ base64: "YXR0YWNobWVudA==", mimeType: "image/png" }],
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
        deepEqual(readSequenceReviewOperationResult(directory, operationId, planId), {
            approved: true,
            planId,
            revision: result.revision,
            feedback: result.feedback,
            approvalAction: "run",
        });

        const child = { planId: childPlanId, revision: "2".repeat(64) };
        const proof = { parentPlanId: planId, parentRevision: result.revision, childPlanName: "sequence/child", child };
        settleSequenceOperationResult(directory, operationId, { ...proof, parentRevision: "3".repeat(64) });
        deepEqual(readSequenceOperationResult(directory, operationId, planId), result);
        const beforeChildProof = await readFile(resultPath, "utf8");
        settleSequenceOperationResult(directory, operationId, {
            ...proof,
            child: { ...child, planId: normalizePlanId("replacement-child")! },
        });
        deepEqual(readSequenceOperationResult(directory, operationId, planId), result);
        equal(await readFile(resultPath, "utf8"), beforeChildProof);

        settleSequenceOperationResult(directory, operationId, proof);
        deepEqual(readSequenceOperationResult(directory, operationId, planId), {
            ...result,
            workflowOutcome: { ...result.workflowOutcome, approval: child },
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

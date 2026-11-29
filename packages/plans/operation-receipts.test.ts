import { deepEqual, equal, rejects } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
    inspectOperationReceipt,
    operationDigest,
    operationReceiptResultPath,
    readPlanReviewOperationResult,
    retainPlanReviewOperationResult,
    runReceiptedOperation,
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

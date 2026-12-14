import { deepEqual, equal, throws } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { platform } from "node:process";
import { test } from "node:test";
import {
    collaborationNetworkEffectBlocksRetry,
    collaborationNetworkEffectStarted,
    inspectCollaborationMutation,
    inspectCollaborationOperationResult,
    markCollaborationNetworkEffect,
    markReplayableShareNetworkEffect,
    readCollaborationOperationResult,
    retainCollaborationMutation,
    retainGoneShareOperationResult,
    type CollaborationMutation,
} from "./collaboration-operation-receipts.ts";
import { operationDigest, runReceiptedOperation } from "./operation-receipts.ts";

test("reads historical owner sidecars and returns only the deleted share's Plan ID", async () => {
    const directory = await mkdtemp(join(tmpdir(), "legacy-collaboration-receipt-"));
    const operationId = randomUUID();
    const projectId = randomUUID();
    const planId = randomUUID();
    const requestId = randomUUID();
    const digest = "1".repeat(64);
    const revision = "2".repeat(64);
    const gone = { action: "share-gone", value: { planId }, requestId };
    const mutation = {
        action: "share",
        planName: "existing-plan",
        planId,
        beforeBody: "Plan text before",
        beforeAttrs: {
            classification: "PLANNED_CHANGE",
            complexity: "LOW",
            affectedPaths: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            status: "draft",
            summary: "Keep the existing Plan.",
            planId,
        },
        updates: { collaborationRevision: 1 },
        result: {
            action: "share",
            value: {
                planName: "existing-plan",
                planId,
                reviewerUrl: "https://plans.example/review/retained#reviewer-secret",
                maintainerUrl: "https://plans.example/review/retained#maintainer-secret",
                serverUrl: "https://plans.example",
                spaceId: "retained",
                revision: 1,
                reused: false,
            },
        },
    } satisfies CollaborationMutation;

    // Write the pre-extraction paths and records independently of the current driver.
    async function writeHistoricalSidecar(folder: string, json: string): Promise<void> {
        const path = join(directory, folder, `${operationId}.json`);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(path, json, { mode: 0o600 });
    }

    try {
        await writeHistoricalSidecar("operation-identities", JSON.stringify({ digest }));
        await writeHistoricalSidecar("collaboration-results", JSON.stringify(gone));
        await writeHistoricalSidecar("collaboration-effects", JSON.stringify({ started: true, mutation }));
        await writeHistoricalSidecar(
            "operations",
            JSON.stringify({
                version: 1,
                operationId,
                digest,
                planId: projectId,
                outcome: { operationId, status: "completed", planId: projectId, revision },
            }),
        );

        deepEqual(inspectCollaborationMutation(directory, operationId), mutation);
        equal(collaborationNetworkEffectBlocksRetry(directory, operationId), true);
        deepEqual(inspectCollaborationOperationResult(directory, operationId), gone);
        deepEqual(readCollaborationOperationResult(directory, operationId, projectId), {
            action: "share-gone",
            value: { planId },
        });
        throws(() => readCollaborationOperationResult(directory, operationId, randomUUID()), /has not completed/);
        await writeHistoricalSidecar("collaboration-results", JSON.stringify(mutation.result));
        deepEqual(readCollaborationOperationResult(directory, operationId, projectId), mutation.result);

        await writeHistoricalSidecar("collaboration-effects", '{"started":true,"replayableShare":true}');
        equal(collaborationNetworkEffectStarted(directory, operationId), true);
        equal(collaborationNetworkEffectBlocksRetry(directory, operationId), false);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("writes private collaboration evidence in the active receipt and checks completion before returning a result", async () => {
    const directory = await mkdtemp(join(tmpdir(), "collaboration-receipt-"));
    const operationId = randomUUID();
    const projectId = randomUUID();
    const planId = randomUUID();
    const requestId = randomUUID();
    const result = { action: "share-gone", value: { planId }, requestId };
    const revision = operationDigest(JSON.stringify(result));
    const resultPath = join(directory, "collaboration-results", `${operationId}.json`);
    const effectPath = join(directory, "collaboration-effects", `${operationId}.json`);

    try {
        retainGoneShareOperationResult(planId, requestId);
        equal(inspectCollaborationOperationResult(directory, operationId), undefined);
        equal(collaborationNetworkEffectStarted(directory, operationId), false);
        const settled = await runReceiptedOperation(
            directory,
            operationId,
            operationDigest(JSON.stringify({ planId })),
            projectId,
            () => {
                markCollaborationNetworkEffect();
                equal(collaborationNetworkEffectStarted(directory, operationId), true);
                equal(collaborationNetworkEffectBlocksRetry(directory, operationId), true);
                markReplayableShareNetworkEffect();
                equal(collaborationNetworkEffectStarted(directory, operationId), true);
                equal(collaborationNetworkEffectBlocksRetry(directory, operationId), false);
                markCollaborationNetworkEffect(false);
                equal(collaborationNetworkEffectStarted(directory, operationId), false);

                const mutation = {
                    action: "unshare",
                    planName: "existing-plan",
                    planId,
                    beforeBody: "Plan text before",
                    beforeAttrs: {
                        classification: "PLANNED_CHANGE",
                        complexity: "LOW",
                        affectedPaths: [],
                        createdAt: "2026-01-01T00:00:00.000Z",
                        status: "draft",
                        summary: "Keep the existing Plan.",
                        planId,
                    },
                    updates: {},
                    result: {
                        action: "unshare",
                        value: {
                            planName: "existing-plan",
                            planId,
                            serverUrl: "https://plans.example",
                            spaceId: "retained",
                            revision: 1,
                            alreadyDeleted: true,
                            deletedSecretCount: 1,
                            localMetadataCleared: true,
                        },
                    },
                } satisfies CollaborationMutation;
                retainCollaborationMutation(mutation);
                deepEqual(inspectCollaborationMutation(directory, operationId), mutation);
                retainGoneShareOperationResult(planId, requestId);
                throws(() => readCollaborationOperationResult(directory, operationId, projectId), /has not completed/);
                return Promise.resolve({ revision });
            },
            true,
        );
        equal(settled.status, "completed");
        equal(await readFile(resultPath, "utf8"), JSON.stringify(result, null, 2) + "\n");
        if (platform !== "win32") {
            for (const path of [resultPath, effectPath]) {
                equal((await stat(path)).mode & 0o777, 0o600);
                equal((await stat(dirname(path))).mode & 0o777, 0o700);
            }
        }
        deepEqual(readCollaborationOperationResult(directory, operationId, projectId), {
            action: "share-gone",
            value: { planId },
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

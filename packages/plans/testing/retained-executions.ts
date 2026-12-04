import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { HomeProjectOwner } from "@runwield/projects";
import {
    activateManagedRuntimeContinuations,
    readRetainedManagedAttempt,
    settleRetainedManagedAbandonment,
} from "../managed-retained-execution-files.ts";
import {
    retainedManagedAttemptDirectory,
    retainedManagedExecutionRoot,
} from "../managed-retained-execution-location.ts";
import { inspectOperationReceipt, operationHash } from "../operation-receipts.ts";

async function readTree(path: string): Promise<Map<string, Buffer>> {
    const entries = await readdir(path, { recursive: true, withFileTypes: true });
    return new Map(
        await Promise.all(
            entries
                .filter((entry) => entry.isFile())
                .map(async (entry) => {
                    const file = join(entry.parentPath, entry.name);
                    return [file, await readFile(file)] as const;
                }),
        ),
    );
}

/** Register and settle another attempt for the same Plan through the managed owner in isolated qualification. */
export async function stageAbandonedRetainedAttempt(
    owner: HomeProjectOwner,
    planId: string,
    activeAttemptId: string,
    removedCheckoutRoot: string,
) {
    const active = await readRetainedManagedAttempt(owner, planId, activeAttemptId);
    assert.ok(active, "The retained recording test needs the selected attempt.");
    const { checkoutId, planName } = active;
    const attemptId = randomUUID();
    const entry = {
        ...active.attempt,
        id: attemptId,
        branch: `abandoned-retained-${attemptId}`,
        path: join(removedCheckoutRoot, attemptId),
        status: "active" as const,
    };
    const controller = {
        version: 1,
        revision: 2,
        planId,
        planName,
        state: { executionReport: "Older abandoned attempt kept for audit." },
    };
    await activateManagedRuntimeContinuations(owner, {
        projectId: owner.projectId,
        repositoryId: owner.repositoryId,
        personalOwner: owner.personalOwner.identity,
        transferId: operationHash(attemptId),
        files: [
            {
                checkoutId,
                layout: "internal",
                name: "controller/plans/older-execution.json",
                bytes: Buffer.from(JSON.stringify(controller)).toString("base64"),
            },
        ],
        attempts: [{ checkoutId, layout: "internal", entry }],
    });
    const older = await readRetainedManagedAttempt(owner, planId, attemptId);
    assert.ok(older, "The managed owner must retain the older attempt before settlement.");
    const operationId = randomUUID();
    const outcome = await settleRetainedManagedAbandonment(
        owner,
        { planId, attemptId, operationId, expectedRevision: operationHash(JSON.stringify(older.controller)) },
        (request) =>
            Promise.resolve({ request, entry: { ...entry, status: "abandoned" }, observedAt: entry.updatedAt }),
    );
    assert.equal(outcome.status, "completed");
    const path = retainedManagedAttemptDirectory(owner, checkoutId, attemptId);
    const bytes = await readTree(path);
    const receiptDirectory = retainedManagedExecutionRoot(owner);
    return {
        activeAttemptId,
        async assertUnchanged() {
            assert.deepEqual(await readTree(path), bytes);
            assert.deepEqual(inspectOperationReceipt(receiptDirectory, operationId, planId), outcome);
        },
        remove: () => rm(path, { recursive: true }),
    };
}

import type { ProjectStoreIdentity } from "@runwield/projects";
import { mkdir, readdir, readFile, rename, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { operationHash, planOperationReceiptDirectory, type SequenceReviewResult } from "../operation-receipts.ts";
import type { PlanReviewOperationReference } from "../checkout-plan-review.ts";

export { capturePlanReviewInput } from "../review-snapshots.ts";
export {
    prepareSequenceReview,
    snapshotSequenceReview,
    validateSequenceReviewDecision,
} from "../sequence-review-display.ts";

export { applySharedPlanReviewDecision } from "../individual-review.ts";
export { commitSequenceReview, type SequenceReviewCommit } from "../sequence-review.ts";

/** Make the current approval unreadable while leaving its original receipt and result intact. */
export async function withUnavailableSequenceApprovalAuthority<Result>(
    owner: ProjectStoreIdentity,
    planId: string,
    fault: "missing" | "directory",
    run: () => Promise<Result>,
): Promise<Result> {
    const path = join(planOperationReceiptDirectory(owner), "sequence-approvals", `${operationHash(planId)}.json`);
    const backup = `${path}.backup`;
    await rename(path, backup);
    try {
        if (fault === "missing") return await run();
        await mkdir(path);
        try {
            return await run();
        } finally {
            await rmdir(path);
        }
    } finally {
        await rename(backup, path);
    }
}

/** Observe the exact set of frozen inputs created by review or execution qualification. */
export async function listPlanReviewInputBundles(owner: ProjectStoreIdentity): Promise<string[]> {
    return await readdir(join(planOperationReceiptDirectory(owner), "inputs")).then(
        (entries) => entries.sort(),
        (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return [];
            throw error;
        },
    );
}

/** Simulate a missing receipt or result without changing the operation registration or approval authority. */
export async function withMissingSequenceOperationRecords<Result>(
    owner: ProjectStoreIdentity,
    operationId: string,
    records: readonly ("operations" | "sequence-review-results")[],
    run: () => Promise<Result>,
): Promise<Result> {
    const directory = planOperationReceiptDirectory(owner);
    const moved: string[] = [];
    try {
        for (const record of records) {
            const path = join(directory, record, `${operationId}.json`);
            await rename(path, `${path}.backup`);
            moved.push(path);
        }
        return await run();
    } finally {
        for (const path of moved.reverse()) await rename(`${path}.backup`, path);
    }
}

interface SavedSequenceReview {
    operationId: string;
    planId: string;
    digest: string;
    result: SequenceReviewResult;
}

type LegacySequenceApprovalEvidence =
    "verified" | "unsigned" | { family: PlanReviewOperationReference; verified?: boolean };

/** Arrange the historical receipt format that predates a current-approval pointer. */
export async function withLegacySequenceApproval<Result>(
    owner: ProjectStoreIdentity,
    reference: PlanReviewOperationReference,
    evidence: LegacySequenceApprovalEvidence,
    run: () => Promise<Result>,
): Promise<Result> {
    const directory = planOperationReceiptDirectory(owner);
    const resultPath = (operationId: string) => join(directory, "sequence-review-results", `${operationId}.json`);
    const path = resultPath(reference.operationId);
    const receipt = join(directory, "operations", `${reference.operationId}.json`);
    const registration = join(directory, "operation-identities", `${reference.operationId}.json`);
    const [original, originalReceipt, originalRegistration] = await Promise.all(
        [path, receipt, registration].map((file) => readFile(file, "utf8")),
    );
    const { result, ...envelope }: SavedSequenceReview = JSON.parse(original);
    const source: SequenceReviewResult =
        typeof evidence === "string"
            ? result
            : JSON.parse(await readFile(resultPath(evidence.family.operationId), "utf8")).result;
    const { approvalOperationId: _operation, ...legacyResult } = source;
    const legacy = JSON.stringify({ ...envelope, result: { ...legacyResult, revision: result.revision } });
    const oldReceipt = JSON.parse(originalReceipt);
    delete oldReceipt.nativeSequenceSubmission;
    if (evidence === "verified" || (typeof evidence !== "string" && evidence.verified))
        oldReceipt.reviewResultDigest = operationHash(legacy);
    else delete oldReceipt.reviewResultDigest;
    const oldRegistration = JSON.parse(originalRegistration);
    delete oldRegistration.sequenceApprovalPlanId;

    return await withUnavailableSequenceApprovalAuthority(owner, reference.planId, "missing", async () => {
        const expected = [legacy, JSON.stringify(oldReceipt), JSON.stringify(oldRegistration)];
        const originals = [original, originalReceipt, originalRegistration];
        const files = [path, receipt, registration];
        try {
            await Promise.all(files.map((file, index) => writeFile(file, expected[index])));
            const observed = await run();
            const unchanged = await Promise.all(files.map((file) => readFile(file, "utf8")));
            if (unchanged.some((contents, index) => contents !== expected[index]))
                throw new Error("Sequence inspection rewrote the saved approval evidence.");
            return observed;
        } finally {
            await Promise.all(files.map((file, index) => writeFile(file, originals[index])));
        }
    });
}

import { checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { planOperationReceiptDirectory } from "@runwield/plans/operation-receipts";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import {
    preparePlanReviewVersion,
    prepareSequenceReviewPresentation,
    prepareSequenceReviewVersion,
    getPlanReviewOperationReference,
} from "@runwield/plans/retained-plan-review";
import { test } from "node:test";
import { readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { join } from "node:path";
import { assertEquals, assertExists, assertRejects } from "../../../src/testing/assertions.ts";
import { projects } from "@runwield/projects";
import { listPlanReviewInputBundles } from "@runwield/plans/testing/retained-review";
import { sequenceReviewFixture } from "../../../src/shared/testing/sequence-review-fixture.ts";

for (const [kind, answer] of [
    ["individual", "approve"],
    ["retained individual", "approve"],
    ["individual", "feedback"],
    ["retained individual", "feedback"],
    ["individual", "conversation"],
    ["retained individual", "conversation"],
    ["Sequence", "feedback"],
] as const) {
    test(`public ${kind} review replay verifies the original ${answer} and rejects a different saved decision`, async () => {
        const cwd = await sequenceReviewFixture.checkout();
        const exercise = async () => {
            const project = await projects.checkout.admit(cwd);
            if (project.kind !== "existing") throw new Error("Missing the review Project owner.");
            const directory = planOperationReceiptDirectory(project.identity);
            const sequence = kind === "Sequence";
            const prepare = async (name: string) => {
                await seedPlan(cwd, name, "# The same review text", {
                    planId: crypto.randomUUID(),
                    classification: sequence ? "PROJECT" : "PLANNED_CHANGE",
                    ...(sequence && { type: "sequence" }),
                    status: "draft",
                });
                if (sequence) {
                    await seedPlan(cwd, `${name}/child`, "# The same child text", {
                        planId: crypto.randomUUID(),
                        classification: "PLANNED_CHANGE",
                        parentPlan: name,
                        order: 1,
                        status: "draft",
                    });
                    const documents = await prepareSequenceReviewPresentation(cwd, name);
                    const version = await prepareSequenceReviewVersion(cwd, name, documents);
                    return { version, edits: documents.map(({ planId, plan }) => ({ planId, plan })) };
                }
                const plan = await checkoutPlanDocuments.open(cwd).load(name);
                assertExists(plan);
                const { displayedVersion } = await preparePlanReviewVersion(cwd, name, plan.path);
                return { version: displayedVersion };
            };
            const commit = async (
                name: string,
                approval: "approve" | "feedback" | "conversation",
                feedback: string,
            ) => {
                const approved = approval === "approve";
                const conversationTurn = approval === "conversation";
                const { version, edits } = await prepare(name);
                const decision = {
                    approved,
                    ...(approved && { approvalAction: "later" as const }),
                    ...(conversationTurn && { conversationTurn: true }),
                    feedback,
                    ...(edits && { documents: edits }),
                };
                if (conversationTurn) await checkoutPlanReview.converse(cwd, version, decision);
                else await checkoutPlanReview.accept(cwd, version, decision);
                const reference = getPlanReviewOperationReference(version);
                assertExists(reference);
                const saved = await checkoutPlanReview.recoverResult(cwd, reference, decision);
                assertExists(saved);
                assertEquals(saved.approved, approved);
                assertEquals(saved.feedback, feedback);
                return { reference, decision, version, saved };
            };
            const first = await commit("first-reviewed", answer, "Original decision.");
            const other = await commit(
                "other-reviewed",
                answer === "approve" ? "feedback" : "approve",
                "Another Plan's decision.",
            );
            const pathFor = (operationId: string) =>
                join(directory, sequence ? "sequence-review-results" : "plan-review-results", `${operationId}.json`);
            const path = pathFor(first.reference.operationId);
            const original = await fsReadFile(path, "utf8");
            const crossed = await fsReadFile(pathFor(other.reference.operationId), "utf8");
            const receiptPath = join(directory, "operations", `${first.reference.operationId}.json`);
            const signedReceipt = await fsReadFile(receiptPath, "utf8");
            const { reviewResultDigest: _digest, ...legacyReceipt } = JSON.parse(signedReceipt);
            const inputs = await listPlanReviewInputBundles(project.identity);
            const views = async () =>
                await Promise.all(
                    ["first-reviewed", "other-reviewed"].map(async (name) => {
                        const plan = await checkoutPlanDocuments.open(cwd).load(name);
                        assertExists(plan);
                        return { revision: plan.revision, status: plan.attrs.status };
                    }),
                );
            const approvedViews = await views();
            const read = () => checkoutPlanReview.recoverResult(cwd, first.reference, first.decision);
            const unavailable = (original?: typeof first.version) =>
                assertRejects(
                    () =>
                        checkoutPlanReview.recoverResult(
                            cwd,
                            first.reference,
                            first.decision,
                            original && { original },
                        ),
                    Error,
                    "saved Plan review result is temporarily unavailable",
                );
            try {
                // Keep the original operation identity and revision to exercise the result hash itself.
                const stored = JSON.parse(original);
                const edited = JSON.stringify({
                    ...stored,
                    result: { ...stored.result, feedback: other.saved.feedback },
                });
                await fsWriteFile(path, edited);
                await unavailable();
                assertEquals(await fsReadFile(path, "utf8"), edited);

                await fsWriteFile(path, crossed);
                await unavailable();
                await unavailable(first.version);
                assertEquals(await fsReadFile(path, "utf8"), crossed);
                assertEquals(await fsReadFile(receiptPath, "utf8"), signedReceipt);
                assertEquals(await checkoutPlanReview.recoverResult(cwd, other.reference, other.decision), other.saved);

                const unsigned = JSON.stringify(legacyReceipt);
                await fsWriteFile(receiptPath, unsigned);
                await unavailable();
                // Matching IDs, the exact original decision and the committed revision do not prove the sidecar fields.
                for (const result of [
                    { ...stored.result, feedback: other.saved.feedback },
                    { ...stored.result, approved: !first.saved.approved },
                    { ...stored.result, conversationTurn: !first.saved.conversationTurn },
                    { ...stored.result, approvalAction: "run" },
                    { ...stored.result, revision: "f".repeat(64) },
                ]) {
                    const changed = JSON.stringify({ ...stored, result });
                    await fsWriteFile(path, changed);
                    await unavailable();
                    await unavailable(first.version);
                    assertEquals(await fsReadFile(path, "utf8"), changed);
                    assertEquals(await fsReadFile(receiptPath, "utf8"), unsigned);
                }
                await fsRm(path);
                await unavailable();
                await unavailable(first.version);
                if (kind === "retained individual" && first.saved.approved) {
                    const changed = JSON.stringify({
                        ...stored,
                        retained: { ...stored.retained, markdown: "# A different Plan" },
                    });
                    await fsWriteFile(path, changed);
                    await unavailable();
                    assertEquals(await fsReadFile(path, "utf8"), changed);
                }
                await fsWriteFile(path, original);
                if (kind === "individual" && first.saved.approved) {
                    await unavailable();
                } else {
                    assertEquals(await read(), first.saved);
                    assertEquals(await fsReadFile(receiptPath, "utf8"), unsigned);
                }
            } finally {
                await fsWriteFile(receiptPath, signedReceipt);
                await fsWriteFile(path, original);
            }
            assertEquals(await read(), first.saved);
            assertEquals(
                await checkoutPlanReview.recoverResult(cwd, first.reference, {
                    ...first.decision,
                    feedback: "This answer was never submitted.",
                }),
                undefined,
            );
            assertEquals(
                await checkoutPlanReview.recoverResult(cwd, first.reference, first.decision, {
                    original: first.version,
                }),
                first.saved,
            );
            assertEquals(await listPlanReviewInputBundles(project.identity), inputs);
            assertEquals(await views(), approvedViews);
        };
        try {
            if (kind === "retained individual") await withRetainedPlanFixture(cwd, exercise);
            else await exercise();
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

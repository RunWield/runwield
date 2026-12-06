import { checkoutPlanApproval, checkoutPlanReview } from "@runwield/plans/checkout-plan-review";
import { operationHash, planOperationReceiptDirectory } from "@runwield/plans/operation-receipts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { planReviewDocumentRevision } from "@runwield/plans/retained-plan-review";
import { test } from "node:test";
import { readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { join } from "node:path";
import { assertEquals, assertExists, assertRejects } from "../../../src/testing/assertions.ts";
import {
    listPlanReviewInputBundles,
    withMissingSequenceOperationRecords,
    withUnavailableSequenceApprovalAuthority,
} from "@runwield/plans/testing/retained-review";
import { workflowEvents, type PlanWrittenEventPayload } from "@runwield/workflow/events";
import { createPlanWrittenTool } from "@runwield/session-runtime/host/plan-submission";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
    sequenceReviewFixture,
    setupSequenceReview,
    runSequencePlanWritten,
    withDamagedSequenceRecord,
    approveFamilyForExecution,
} from "../../../src/shared/testing/sequence-review-fixture.ts";

for (const record of ["operations", "sequence-review-results"] as const) {
    const faults =
        record === "operations"
            ? (["unreadable", "malformed"] as const)
            : (["unreadable", "malformed", "crossed Plan ID"] as const);
    for (const fault of faults) {
        test(`cold native submission can review a distinct Sequence with an unrelated ${fault} in ${record}`, async () => {
            const { cwd, hostedSession } = await setupSequenceReview();
            try {
                const prior = await approveFamilyForExecution(cwd);
                const planName = "unreviewed-sequence";
                await seedPlan(cwd, planName, "# Another Sequence", {
                    classification: "PROJECT",
                    status: "draft",
                    type: "sequence",
                });
                await seedPlan(cwd, `${planName}/first`, "# Its own work", {
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                    parentPlan: planName,
                    order: 1,
                });
                let displayed = 0;
                hostedSession.setInteractionAdapter({
                    requestInteraction(request) {
                        const documents = request._meta?.sequenceDocuments;
                        const version = request._meta?.displayedVersion;
                        assertExists(documents);
                        assertExists(version);
                        assertEquals(
                            documents.map(({ planName }) => planName),
                            [planName, `${planName}/first`],
                        );
                        displayed++;
                        return {
                            outcome: "accepted",
                            _meta: {
                                documentRevision: planReviewDocumentRevision(version),
                                sequenceDecision: {
                                    approved: true,
                                    approvalAction: "later",
                                    documents: documents.map(({ planId, plan }) => ({ planId, plan })),
                                },
                            },
                        };
                    },
                });
                const submit = () =>
                    createPlanWrittenTool({ hostedSession }).execute(
                        "submit-new-sequence",
                        { planName },
                        undefined,
                        undefined,
                        {} as ExtensionToolContext,
                    );
                const directory = planOperationReceiptDirectory(prior.identity);
                let result;
                if (fault === "crossed Plan ID") {
                    const selected = await checkoutPlanDocuments.open(cwd).load(planName);
                    assertExists(selected?.attrs.planId);
                    const path = join(directory, record, `${prior.reference.operationId}.json`);
                    const original = await fsReadFile(path, "utf8");
                    await fsWriteFile(path, JSON.stringify({ ...JSON.parse(original), planId: selected.attrs.planId }));
                    try {
                        result = await submit();
                    } finally {
                        await fsWriteFile(path, original);
                    }
                } else {
                    result = await withDamagedSequenceRecord(
                        directory,
                        prior.reference.operationId,
                        record,
                        fault,
                        submit,
                    );
                }
                assertEquals(result.details?.outcome, "saved");
                assertEquals(displayed, 1);
                assertEquals(
                    workflowEvents(hostedSession)
                        .pending()
                        .map(({ payload }) => (payload as PlanWrittenEventPayload).planName),
                    [planName],
                );
                assertEquals(
                    (await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, prior.submission)).kind,
                    "ready",
                );
            } finally {
                await fsRm(cwd, { recursive: true });
            }
        });
    }
}

for (const retained of [false, true]) {
    test(`cold and referenced ${retained ? "retained" : "canonical"} Sequence recovery preserves an approval with missing owner records`, async () => {
        const cwd = await sequenceReviewFixture.checkout();
        const exercise = async () => {
            const { hostedSession } = await setupSequenceReview(cwd);
            const { reference, submission, identity, initial } = await approveFamilyForExecution(cwd);
            const directory = planOperationReceiptDirectory(identity);
            const inputs = await listPlanReviewInputBundles(identity);
            const originalAuthority = await fsReadFile(
                join(directory, "sequence-approvals", `${operationHash(reference.planId)}.json`),
                "utf8",
            );
            let offered = 0;
            hostedSession.setInteractionAdapter({
                requestInteraction() {
                    offered++;
                    throw new Error("A pending Run requested a new review.");
                },
            });
            const blocked = async () => {
                await assertRejects(
                    () => runSequencePlanWritten(hostedSession, "resume-with-unavailable-evidence"),
                    Error,
                );
                await assertRejects(() => checkoutPlanApproval.readSequenceApprovalByReference(cwd, reference), Error);
                await assertRejects(() => checkoutPlanReview.prepareNativeSequenceHandoff(cwd, submission), Error);
                assertEquals(offered, 0);
                assertEquals(workflowEvents(hostedSession).pending(), []);
                assertEquals(await listPlanReviewInputBundles(identity), inputs);
                assertEquals(
                    await checkoutPlanAccess.readExecutionAttemptId(cwd, initial.handoff.evidence.planId),
                    undefined,
                );
                assertEquals(
                    (await checkoutPlanDocuments.open(cwd).load("sequence/index"))?.attrs.status,
                    "ready_for_work",
                );
            };
            const records = ["operations", "sequence-review-results"] as const;
            for (const missing of [[records[0]], [records[1]], records]) {
                await withMissingSequenceOperationRecords(identity, reference.operationId, missing, blocked);
                await withUnavailableSequenceApprovalAuthority(identity, reference.planId, "missing", () =>
                    withMissingSequenceOperationRecords(identity, reference.operationId, missing, blocked),
                );
            }
            await withUnavailableSequenceApprovalAuthority(identity, reference.planId, "missing", blocked);

            const registration = join(directory, "operation-identities", `${reference.operationId}.json`);
            const currentRegistration = await fsReadFile(registration, "utf8");
            const legacyRegistration: { digest: string } = JSON.parse(currentRegistration);
            await fsWriteFile(registration, JSON.stringify({ digest: legacyRegistration.digest }));
            try {
                for (const missing of [[records[0]], [records[1]]]) {
                    await withUnavailableSequenceApprovalAuthority(identity, reference.planId, "missing", () =>
                        withMissingSequenceOperationRecords(identity, reference.operationId, missing, blocked),
                    );
                }
            } finally {
                await fsWriteFile(registration, currentRegistration);
            }

            assertEquals(
                await fsReadFile(
                    join(directory, "sequence-approvals", `${operationHash(reference.planId)}.json`),
                    "utf8",
                ),
                originalAuthority,
            );
            const written = await runSequencePlanWritten(hostedSession, "restored-evidence");
            assertEquals(written.details?.outcome, "approved_execute");
            const event = workflowEvents(hostedSession).claim({ kinds: ["plan_written"], owningSession: null });
            assertExists(event);
            const { approval } = event.payload as PlanWrittenEventPayload;
            assertEquals(approval?.sequenceReview, reference);
            assertEquals((await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, submission)).kind, "ready");
            assertEquals(await listPlanReviewInputBundles(identity), inputs);
        };
        try {
            if (retained) await withRetainedPlanFixture(cwd, exercise);
            else await exercise();
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    });
}

test("crossed or malformed Sequence authority stays pending without changing either family", async () => {
    const { cwd, hostedSession } = await setupSequenceReview();
    try {
        const first = await approveFamilyForExecution(cwd);
        await seedPlan(cwd, "other", "# Separate Sequence", {
            classification: "PROJECT",
            type: "sequence",
            status: "draft",
        });
        await seedPlan(cwd, "other/first", "# Separate work", {
            classification: "PLANNED_CHANGE",
            parentPlan: "other",
            order: 1,
            status: "draft",
        });
        const other = await approveFamilyForExecution(cwd, "other");
        const directory = planOperationReceiptDirectory(first.identity);
        const authorityPath = join(directory, "sequence-approvals", `${operationHash(first.reference.planId)}.json`);
        const otherPath = join(directory, "sequence-approvals", `${operationHash(other.reference.planId)}.json`);
        const originalAuthority = await fsReadFile(authorityPath, "utf8");
        const otherAuthority = await fsReadFile(otherPath, "utf8");
        const inputs = await listPlanReviewInputBundles(first.identity);
        let offered = 0;
        hostedSession.setInteractionAdapter({
            requestInteraction() {
                offered++;
                throw new Error("Crossed authority requested a new review.");
            },
        });
        const blocked = async () => {
            await assertRejects(() => runSequencePlanWritten(hostedSession, "unusable-authority"), Error);
            await assertRejects(
                () => checkoutPlanApproval.readSequenceApprovalByReference(cwd, first.reference),
                Error,
            );
            await assertRejects(() => checkoutPlanReview.prepareNativeSequenceHandoff(cwd, first.submission), Error);
            assertEquals(offered, 0);
            assertEquals((await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, other.submission)).kind, "ready");
            assertEquals(await fsReadFile(otherPath, "utf8"), otherAuthority);
            assertEquals(await listPlanReviewInputBundles(first.identity), inputs);
            assertEquals(workflowEvents(hostedSession).pending(), []);
        };
        for (const damaged of [
            { operationId: first.reference.operationId, pendingSubmission: other.submission },
            {
                operationId: first.reference.operationId,
                pendingSubmission: { ...first.submission, decisionDigest: other.submission.decisionDigest },
            },
            { operationId: first.reference.operationId, nativeHandoff: "finished" },
            { operationId: first.reference.operationId, nativeHandoff: "started", pendingSubmission: first.submission },
            JSON.parse(otherAuthority),
        ]) {
            const bytes = JSON.stringify(damaged);
            await fsWriteFile(authorityPath, bytes);
            try {
                await blocked();
                assertEquals(await fsReadFile(authorityPath, "utf8"), bytes);
            } finally {
                await fsWriteFile(authorityPath, originalAuthority);
            }
        }
        for (const record of ["operations", "sequence-review-results"]) {
            const firstPath = join(directory, record, `${first.reference.operationId}.json`);
            const otherRecord = join(directory, record, `${other.reference.operationId}.json`);
            const original = await fsReadFile(firstPath, "utf8");
            const crossed = await fsReadFile(otherRecord, "utf8");
            await fsWriteFile(firstPath, crossed);
            try {
                await blocked();
                assertEquals(await fsReadFile(firstPath, "utf8"), crossed);
            } finally {
                await fsWriteFile(firstPath, original);
            }
        }
        assertEquals((await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, first.submission)).kind, "ready");
        assertEquals((await checkoutPlanReview.prepareNativeSequenceHandoff(cwd, other.submission)).kind, "ready");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

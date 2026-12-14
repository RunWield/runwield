import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type { JsonValue } from "@runwield/parsing/jsonc";
import {
    validateRemoteArtifactFields,
    validateRemotePlanReviewAppendFields,
    validateRemotePlanReviewFields,
    type RemoteArtifactOptions,
    type RemotePlanReview,
    type RemotePlanReviewAppend,
} from "@runwield/session-runtime/remote";

test("remote payload validators accept complete input literals and retain caller fields", () => {
    const artifact = {
        kind: "report",
        path: "reports/delivery.md",
        title: "Delivery report",
        registeredBy: "engineer",
        sourceSegmentId: "segment-1",
    } satisfies RemoteArtifactOptions;
    validateRemoteArtifactFields({ ...artifact, sourceSegmentId: artifact.sourceSegmentId });
    validateRemoteArtifactFields(artifact);
    strictEqual(artifact.sourceSegmentId, "segment-1");

    const review = {
        planId: "plan-1",
        planName: "Plan",
        planningAgentName: "planner",
        submission: {
            planId: "plan-1",
            operationId: "11111111-1111-4111-a111-111111111111",
            documentRevision: "a".repeat(64),
            decisionDigest: "b".repeat(64),
        },
        handledOperationId: "11111111-1111-4111-a111-111111111111",
        workspaceSubmission: true,
        approvalImages: {
            segmentId: "segment-1",
            attachments: [
                {
                    ref: "attachment:22222222-2222-4222-a222-222222222222",
                    name: "review.png",
                    mimeType: "image/png",
                    digest: "c".repeat(64),
                },
            ],
        },
    } satisfies RemotePlanReview;
    validateRemotePlanReviewFields({
        ...review,
        submission: review.submission,
        handledOperationId: review.handledOperationId,
        workspaceSubmission: true,
        approvalImages: review.approvalImages,
    });
    validateRemotePlanReviewFields(review);
    strictEqual(review.approvalImages.attachments[0].name, "review.png");

    const append = {
        digest: "d".repeat(64),
        blocks: [{ index: 1, segmentId: "segment-1", ref: review.approvalImages.attachments[0].ref }],
        entry: {
            type: "message",
            id: "entry-1",
            parentId: "parent-1",
            timestamp: "2026-01-01T00:00:00.000Z",
            message: {
                role: "user",
                timestamp: 1767225600000,
                content: [
                    { type: "text", text: "Review notes" },
                    { type: "image", data: "", mimeType: "image/png" },
                ],
            },
        },
    } satisfies RemotePlanReviewAppend;
    validateRemotePlanReviewAppendFields({
        ...append,
        entry: {
            ...append.entry,
            parentId: "parent-1",
            timestamp: "2026-01-01T00:00:00.000Z",
            message: {
                role: "user",
                timestamp: 1767225600000,
                content: [
                    { type: "text", text: "Review notes" },
                    { type: "image", data: "", mimeType: "image/png" },
                ],
            },
        },
    });
    validateRemotePlanReviewAppendFields(append);
    strictEqual(append.entry.parentId, "parent-1");
    strictEqual(append.entry.message.timestamp, 1767225600000);
    strictEqual(append.entry.message.content[0].text, "Review notes");
});

test("artifact validation leaves raw source provenance typed as JSON", () => {
    function assertSourceIsPreserved(sourceSegmentId: JsonValue) {
        const payload = {
            kind: "report",
            path: "reports/delivery.md",
            title: "Delivery report",
            registeredBy: "engineer",
            sourceSegmentId,
        };
        validateRemoteArtifactFields(payload);
        type Provenance = typeof payload.sourceSegmentId;
        const remainsJson: [Provenance, JsonValue] extends [JsonValue, Provenance] ? true : false = true;
        strictEqual(remainsJson, true);
        deepStrictEqual(payload.sourceSegmentId, sourceSegmentId);
    }

    assertSourceIsPreserved({ id: "legacy-segment" });
});

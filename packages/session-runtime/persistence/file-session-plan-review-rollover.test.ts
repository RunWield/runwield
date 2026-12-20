import { getRunWieldSessionDir } from "./local-root-session.ts";
import { assertEquals } from "../../../test-support/assertions.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { join } from "node:path";
import { openLocalFileSessionStore, savePlanReviewImages } from "@runwield/session-runtime/persistence";
import { manifestPath, recoveryDescriptorPath } from "@runwield/session-files";

import { readPlanReviewSegmentImages } from "@runwield/session-runtime/persistence/host";

const image = {
    name: "diagram.png",
    mimeType: "image/png",
    base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a714AAAAASUVORK5CYII=",
};

test("Plan review images stay on the original segment after rollover and legacy descriptor reconstruction", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "review-rollover-"));
    const projectRoot = join(root, "project");
    const baseDir = join(root, "sessions");
    await fsMkdir(projectRoot);
    const sessionDir = getRunWieldSessionDir(projectRoot);
    await fsMkdir(sessionDir, { recursive: true });
    const firstPath = join(sessionDir, "2026-01-01T00-00-00-000Z_first.jsonl");
    const nextPath = join(sessionDir, "2026-01-01T00-01-00-000Z_second.jsonl");
    await fsWriteFile(
        firstPath,
        `${JSON.stringify({
            type: "session",
            version: 3,
            id: "first",
            timestamp: "2026-01-01T00:00:00.000Z",
            cwd: projectRoot,
        })}\n`,
    );
    const store = openLocalFileSessionStore({ baseDir });
    try {
        const project = store.ensureRuntimeProject({ root: projectRoot });
        const session = await store.ensureSessionCatalogRecord({
            projectId: project.projectId,
            piSessionId: "first",
            transcriptPath: firstPath,
            transcriptCwd: projectRoot,
        });
        const segment = store.getCurrentSessionSegment(session.runwieldSessionId);
        assert(segment);
        const review = store.recordLastPlanReview(segment, {
            planId: "reviewed-plan-id",
            planName: "reviewed-plan",
            planningAgentName: "architect",
        });
        const approvalImages = savePlanReviewImages([image], segment);
        assert(approvalImages);
        const submission = {
            planId: review.planId,
            operationId: crypto.randomUUID(),
            documentRevision: "a".repeat(64),
            decisionDigest: "b".repeat(64),
        };
        const reference = store.recordLastPlanReview(segment, { ...review, approvalImages, submission }, review);
        await fsWriteFile(
            nextPath,
            `${JSON.stringify({
                type: "session",
                version: 3,
                id: "second",
                timestamp: "2026-01-01T00:01:00.000Z",
                cwd: projectRoot,
            })}\n`,
        );
        const rollover = await store.appendSessionTranscriptSegment({
            runwieldSessionId: session.runwieldSessionId,
            projectId: project.projectId,
            piSessionId: "second",
            transcriptPath: nextPath,
            transcriptCwd: projectRoot,
            kind: "execution",
            lineageParentSegmentId: segment.segmentId,
            lineageParentPiSessionId: segment.piSessionId,
            idFactory: () => "next-segment",
        });
        assertEquals(rollover.segmentId, "next-segment");
        assertEquals(store.getLastPlanReview(session.runwieldSessionId, project.projectId), reference);
        store.close();
        const resumed = openLocalFileSessionStore({ baseDir });
        try {
            assertEquals(resumed.getCurrentSessionSegment(session.runwieldSessionId)?.segmentId, "next-segment");
            assertEquals(resumed.getLastPlanReview(session.runwieldSessionId, project.projectId), reference);
        } finally {
            resumed.close();
        }
        const primary = manifestPath(sessionDir, session.runwieldSessionId);
        const legacy = {
            ...JSON.parse(await fsReadFile(primary, "utf8")),
            version: 1,
            fence: 3,
            activation: { state: "active" },
            generation: { generation: 2 },
        };
        for (const path of [firstPath, nextPath]) {
            await fsWriteFile(recoveryDescriptorPath(path), JSON.stringify(legacy));
        }
        const beforeRecovery = await Promise.all([fsReadFile(firstPath), fsReadFile(nextPath)]);
        await fsRm(primary);
        const recovered = openLocalFileSessionStore({ baseDir });
        try {
            assertEquals(recovered.getCurrentSessionSegment(session.runwieldSessionId)?.segmentId, "next-segment");
            const recoveredReview = recovered.getLastPlanReview(session.runwieldSessionId, project.projectId);
            assertEquals(recoveredReview, reference);
            const [original, successor] = recovered.listSessionTranscriptSegments(session.runwieldSessionId);
            assertEquals(successor.lineageParentSegmentId, original.segmentId);
            assert(recoveredReview?.approvalImages);
            assertEquals(readPlanReviewSegmentImages(recoveredReview.approvalImages, original), [image]);
            assertEquals(await Promise.all([fsReadFile(firstPath), fsReadFile(nextPath)]), beforeRecovery);
        } finally {
            recovered.close();
        }
    } finally {
        store.close();
        await fsRm(root, { recursive: true });
    }
});

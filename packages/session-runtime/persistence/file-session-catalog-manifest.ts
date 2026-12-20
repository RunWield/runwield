import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import type {
    CatalogedTranscriptLocator,
    EnsureSessionCatalogOptions,
    FileSessionManifest,
    SessionTranscriptSegment,
} from "./file-session-store-types.ts";
import { FILE_SESSION_STORE_VERSION, isoNow } from "./file-session-storage.ts";

/** Initialize the saved metadata for a transcript. */
export function createInitialSessionManifest(
    projectId: string,
    safe: CatalogedTranscriptLocator,
    locator: EnsureSessionCatalogOptions,
    now?: () => string,
): FileSessionManifest {
    const timestamp = isoNow(locator.now || now);
    const runwieldSessionId =
        locator.source === "created"
            ? (locator.idFactory?.() ?? crypto.randomUUID())
            : `import-${createHash("sha256").update(realpathSync.native(safe.sessionPath)).digest("hex")}`;
    const segmentId = `${runwieldSessionId}-segment-0`;
    const segment: SessionTranscriptSegment = {
        segmentId,
        runwieldSessionId,
        projectId,
        piSessionId: safe.piSessionId,
        transcriptPath: safe.sessionPath,
        transcriptCwd: safe.headerCwd,
        ordinal: 0,
        kind: "planning",
        headerVersion: safe.headerVersion,
        headerTimestamp: safe.headerTimestamp,
        firstCatalogedAt: timestamp,
        lastCatalogedAt: timestamp,
        lineageParentSegmentId: null,
        lineageParentPiSessionId: null,
        lineageGroupKey: null,
        lineageRecordedAt: null,
    };
    return {
        version: FILE_SESSION_STORE_VERSION,
        runwieldSessionId,
        projectId,
        transcriptCwd: safe.headerCwd,
        displayName: null,
        source: locator.source || "catalog",
        createdAt: timestamp,
        updatedAt: timestamp,
        currentSegmentId: segmentId,
        segments: [segment],
        artifacts: [],
    };
}

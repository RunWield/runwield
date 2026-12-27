import { findLatestSavedSession, getRunWieldSessionsBaseDir } from "../persistence/local-root-session.ts";
import { currentResumeSegment, SessionCheckoutUnavailable } from "../persistence/session-checkout.ts";
import { readTranscriptEntries } from "../persistence/read-transcript.ts";
import { catalogedTranscriptCheckout, uncatalogedTranscriptDirectory } from "./cataloged-checkout.ts";
import { listManifests, listProjectsFromDisk, sessionDirForProject } from "../persistence/file-session-storage.ts";

interface AvailableSessionContinuation {
    kind: "available";
    sessionId: string;
    sessionPath?: string;
    /** Checkout to validate during startup, including a retained historical location when applicable. */
    cwd: string;
    /** Checkout passed to Runtime after project admission. */
    resumeCwd: string;
    managed: boolean;
}

interface UnavailableSessionContinuation {
    kind: "checkout_unavailable";
    message: string;
}

/** Discover the selected transcript segment without opening a writer or repairing storage. */
export async function resolveSessionContinuation(
    cwd: string,
    sessionId?: string,
): Promise<AvailableSessionContinuation | UnavailableSessionContinuation | null> {
    const latest = sessionId === undefined ? await findLatestSavedSession(cwd) : null;
    const manifest = sessionId !== undefined ? findExplicitSessionManifest(sessionId) : latest?.manifest;
    if (manifest) {
        const segment = currentResumeSegment(manifest);
        if (!segment) throw new Error("The selected Session has no current transcript segment.");
        try {
            const selected = await catalogedTranscriptCheckout(cwd, getRunWieldSessionsBaseDir(), manifest, segment);
            return {
                kind: "available",
                sessionId: manifest.runwieldSessionId,
                cwd: selected.cwd,
                resumeCwd: selected.kind === "legacy" ? cwd : selected.cwd,
                managed: true,
            };
        } catch (error) {
            if (!(error instanceof SessionCheckoutUnavailable)) throw error;
            return { kind: "checkout_unavailable", message: error.message };
        }
    }
    const locator = latest?.locator;
    if (locator) {
        try {
            const admitted = await uncatalogedTranscriptDirectory(
                locator,
                await readTranscriptEntries(locator.sessionPath),
            );
            return {
                kind: "available",
                sessionId: locator.piSessionId,
                sessionPath: locator.sessionPath,
                cwd: admitted ?? locator.headerCwd,
                resumeCwd: admitted ?? cwd,
                managed: false,
            };
        } catch (error) {
            if (!(error instanceof SessionCheckoutUnavailable)) throw error;
            return { kind: "checkout_unavailable", message: error.message };
        }
    }
    return null;
}

function findExplicitSessionManifest(sessionId: string) {
    const baseDir = getRunWieldSessionsBaseDir();
    for (const project of listProjectsFromDisk(baseDir)) {
        if (project.remote) continue;
        const found = listManifests(sessionDirForProject(baseDir, project), true, project).find(
            ({ manifest }) =>
                manifest.runwieldSessionId === sessionId ||
                manifest.segments.some((segment) => segment.piSessionId === sessionId),
        );
        if (found) return found.manifest;
    }
    return undefined;
}

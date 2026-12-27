import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { projects, type Project } from "@runwield/projects";
import { sessionStoragePath } from "@runwield/session-files";
import { projectSessionDirectory, readStoredProject, requireStoredSessionProjectRoot } from "./file-session-storage.ts";
import type { FileSessionManifest, SessionTranscriptSegment } from "./file-session-store-types.ts";
import type { HostedSession } from "../hosted-session.ts";
import { isPathInside } from "./local-root-session.ts";

export const SESSION_CHECKOUT_UNAVAILABLE = "The selected Session's checkout is unavailable.";

export class SessionCheckoutUnavailable extends Error {
    constructor(sessionId: string, cwd: string, cause?: Error) {
        super(
            `${SESSION_CHECKOUT_UNAVAILABLE} Session ${sessionId}; expected checkout: ${cwd}.${cause ? ` ${cause.message}` : ""}`,
            { cause },
        );
    }
}

type TranscriptLocation = Pick<SessionTranscriptSegment, "projectId" | "transcriptPath">;

function projectAt(cwd: string) {
    try {
        return projects.inspect(cwd);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
    }
}

function ownsTranscript(project: Project, transcriptPath: string) {
    if (!transcriptPath) return false;
    const directory = projectSessionDirectory(project);
    return isPathInside(sessionStoragePath(transcriptPath, directory), directory);
}

/** Find the launching Project only if its saved folder contains the transcript. */
export function launcherTranscriptProject(launcherCwd: string, transcriptPath: string) {
    const project = projectAt(launcherCwd);
    return project && ownsTranscript(project, transcriptPath) ? project : undefined;
}

/** Resolve a known local Session against the Project opened by the launcher. */
export function admittedTranscriptCheckout(
    launcherCwd: string,
    sessionId: string,
    transcriptPath: string,
    transcriptCwd: string,
) {
    const project = launcherTranscriptProject(launcherCwd, transcriptPath);
    if (!project) return undefined;
    try {
        return verifiedLaunchCheckout(sessionId, { projectId: project.id, transcriptPath }, transcriptCwd);
    } catch (error) {
        if (!(error instanceof SessionCheckoutUnavailable)) throw error;
        return null;
    }
}

/** Find the Project whose saved folder contains the selected transcript. */
export function catalogedTranscriptStorageBinding(projectId: string, transcriptPath: string) {
    const project = projects.byIdSync(projectId);
    return project && ownsTranscript(project, transcriptPath) ? project : undefined;
}

/** Return the current checkout when it still resolves to the Session's Project. */
export function currentTranscriptStorageCheckout(project: Project) {
    const current = projects.byIdSync(project.id);
    if (!current || projectAt(current.root)?.id !== project.id) return undefined;
    const directory = projectSessionDirectory(current);
    const saved = readStoredProject(directory, directory);
    const historicalRoots = [current.root];
    if (saved && saved.registeredRoot !== current.root) historicalRoots.push(saved.registeredRoot);
    return { cwd: current.root, historicalRoots };
}

export function requireTranscriptProjectRoot(baseDir: string, location: TranscriptLocation): string {
    const project = catalogedTranscriptStorageBinding(location.projectId, location.transcriptPath);
    if (!project) return requireStoredSessionProjectRoot(baseDir, location.projectId);
    const current = currentTranscriptStorageCheckout(project);
    if (!current) throw new Error("The Session checkout no longer belongs to this Project.");
    return current.cwd;
}

export function currentResumeSegment(manifest: FileSessionManifest) {
    return manifest.segments.find((segment) => segment.segmentId === manifest.currentSegmentId);
}

export function registeredExecutionProjectRoot(project: Project) {
    return currentTranscriptStorageCheckout(project)?.cwd;
}

/** A saved path must still name that directory without following a replacement symlink. */
export function isExactCheckoutPath(cwd: string) {
    return realpathSync.native(cwd) === resolve(cwd) && lstatSync(cwd).isDirectory();
}

/** The first transcript records the launch directory, even after the Session rolls over. */
export function verifiedLaunchCheckout(sessionId: string, location: TranscriptLocation, launchCwd: string): string {
    try {
        // Only a missing path can use relocation evidence. A replacement symlink cannot.
        try {
            lstatSync(launchCwd);
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            const binding = catalogedTranscriptStorageBinding(location.projectId, location.transcriptPath);
            const current = binding && currentTranscriptStorageCheckout(binding);
            if (current?.historicalRoots.includes(launchCwd)) return current.cwd;
            throw error;
        }
        if (isExactCheckoutPath(launchCwd) && projectAt(launchCwd)?.id === location.projectId) return launchCwd;
    } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new SessionCheckoutUnavailable(sessionId, launchCwd, error);
    }
    throw new SessionCheckoutUnavailable(sessionId, launchCwd);
}

/** Independent and remote operations keep their own cwd. */
export function selectLaunchCheckout(session: HostedSession): string | undefined {
    const managed = session.getManagedMetadata();
    if (session.independentOperation || !managed?.launchCwd || managed.remoteRecords) return;
    return verifiedLaunchCheckout(managed.runwieldSessionId, managed, managed.launchCwd);
}

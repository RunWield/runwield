import { projects, type Project } from "@runwield/projects";
import { sessionStoragePath } from "@runwield/session-files";
import {
    isCatalogedPlanningTranscript,
    projectSessionDirectory,
    readStoredProject,
    requireStoredSessionProjectRoot,
} from "./file-session-storage.ts";
import type { FileSessionManifest, SessionTranscriptSegment } from "./file-session-store-types.ts";
import { isPathInside } from "./local-root-session.ts";

export const SESSION_CHECKOUT_UNAVAILABLE = "The selected Session's checkout is unavailable.";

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

/** Resolve a known local Session against the Project opened by the launcher. */
export function admittedTranscriptCheckout(launcherCwd: string, transcriptPath: string, transcriptCwd: string) {
    const project = projectAt(launcherCwd);
    if (!project || !ownsTranscript(project, transcriptPath)) return undefined;
    if (projectAt(transcriptCwd)?.id === project.id) return transcriptCwd;

    const directory = projectSessionDirectory(project);
    const saved = readStoredProject(directory, directory);
    if (
        saved?.registeredRoot === transcriptCwd ||
        isCatalogedPlanningTranscript(directory, project.id, transcriptPath, transcriptCwd)
    )
        return project.root;
    return undefined;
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

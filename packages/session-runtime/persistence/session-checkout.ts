import { projects, type ProjectSessionStorageBinding } from "@runwield/projects";
import { requireStoredSessionProjectRoot } from "./file-session-storage.ts";
import type { FileSessionManifest, SessionTranscriptSegment } from "./file-session-store-types.ts";
import { isPathInside } from "./local-root-session.ts";

export const SESSION_CHECKOUT_UNAVAILABLE = "The selected Session's checkout is unavailable.";

type TranscriptLocation = Pick<SessionTranscriptSegment, "projectId" | "transcriptPath">;

/** Resolve the admitted checkout. Null means it is unavailable, and undefined means there is no proven binding. */
export function admittedTranscriptCheckout(launcherCwd: string, transcriptPath: string, transcriptCwd: string) {
    const binding = projects.storage
        .inspect(launcherCwd)
        .find(
            (candidate) =>
                isPathInside(transcriptPath, candidate.sessionDirectory) &&
                (candidate.historicalRoots ?? [candidate.root]).includes(transcriptCwd),
        );
    return binding ? (projects.storage.currentCheckout(binding) ?? null) : undefined;
}

/** Find the Project storage locator that owns the selected transcript. */
export function catalogedTranscriptStorageBinding(projectId: string, transcriptPath: string) {
    return projects.storage
        .sessionBindings()
        .find(
            (candidate) =>
                (candidate.projectId === projectId || candidate.sessionProjectId === projectId) &&
                isPathInside(transcriptPath, candidate.sessionDirectory),
        );
}

/** Read current and historical roots for the exact selected storage binding. */
export function currentTranscriptStorageCheckout(binding: ProjectSessionStorageBinding) {
    const cwd = projects.storage.currentCheckout(binding);
    if (!cwd) return undefined;
    const admitted = projects.storage
        .inspect(cwd)
        .find(
            (candidate) =>
                candidate.sessionDirectory === binding.sessionDirectory && candidate.checkoutId === binding.checkoutId,
        );
    return { cwd, historicalRoots: admitted?.historicalRoots ?? [binding.root] };
}

/** A writer's transcript location authorizes its own clone, even when clones share a Project ID. */
export function requireTranscriptProjectRoot(baseDir: string, location: TranscriptLocation): string {
    const binding = catalogedTranscriptStorageBinding(location.projectId, location.transcriptPath);
    if (!binding) return requireStoredSessionProjectRoot(baseDir, location.projectId);
    const current = projects.storage.currentCheckout(binding);
    if (!current) throw new Error("The Session checkout no longer belongs to this Project.");
    return current;
}

/** Resume opens or recovers the active manifest segment. */
export function currentResumeSegment(manifest: FileSessionManifest) {
    return manifest.segments.find((segment) => segment.segmentId === manifest.currentSegmentId);
}

/** Resolve the primary checkout of this storage binding's clone. */
export function registeredExecutionProjectRoot(binding: ProjectSessionStorageBinding) {
    const primary =
        binding.root === binding.attachedRoot
            ? binding
            : projects.storage
                  .sessionBindings()
                  .find(
                      (candidate) =>
                          candidate.projectId === binding.projectId &&
                          candidate.repositoryId === binding.repositoryId &&
                          candidate.root === binding.attachedRoot,
                  );
    return primary && projects.storage.currentCheckout(primary);
}

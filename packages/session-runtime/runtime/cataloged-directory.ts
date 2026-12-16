import { catalogedTranscriptCheckout, liveExecutionCheckout } from "./cataloged-checkout.ts";
import { projects } from "@runwield/projects";
import type { CatalogedSession, FileSessionManifest, LocalFileSessionStore } from "../persistence.ts";
import type { HostedSession } from "../host.ts";
import type { SessionTranscriptSegment } from "../persistence/file-session-store-types.ts";
import {
    catalogedTranscriptStorageBinding,
    currentResumeSegment,
    currentTranscriptStorageCheckout,
    requireTranscriptProjectRoot,
} from "../persistence/session-checkout.ts";
export { admittedTranscriptCheckout } from "../persistence/session-checkout.ts";
import type { RuntimeServices } from "./base.ts";
import { SessionTurnInProgressError } from "../turn-in-progress.ts";
import { observeExecutionWorkflow } from "../execution-workflow-snapshot.ts";

/** Resolve the checkout admitted by the catalog for an existing Session. */
export function catalogedSessionDirectory(
    store: LocalFileSessionStore | null,
    cataloged: Pick<CatalogedSession, "runwieldSessionId" | "projectId" | "transcriptPath" | "transcriptCwd">,
    requestedCwd?: string,
): string {
    return savedSessionDirectory(
        store,
        cataloged,
        store?.getCurrentSessionSegment(cataloged.runwieldSessionId),
        requestedCwd,
    );
}

type SessionTranscriptLocation = Pick<CatalogedSession, "projectId" | "transcriptPath" | "transcriptCwd">;

function checkedTranscriptCheckout(
    store: LocalFileSessionStore,
    location: Pick<SessionTranscriptLocation, "projectId" | "transcriptPath">,
) {
    const binding = catalogedTranscriptStorageBinding(location.projectId, location.transcriptPath);
    if (!binding) {
        const project = store.getSessionProjectById(location.projectId);
        return {
            projectRoot: store.requireSessionProjectRoot(location.projectId),
            recordedRoots: [project?.registeredRoot, project?.currentRoot],
        };
    }
    const current = currentTranscriptStorageCheckout(binding);
    if (!current) throw new Error("The Session checkout no longer belongs to this Project.");
    return { projectRoot: current.cwd, recordedRoots: current.historicalRoots };
}

function savedSessionDirectory(
    store: LocalFileSessionStore | null,
    cataloged: SessionTranscriptLocation,
    currentSegment?: SessionTranscriptSegment | null,
    requestedCwd?: string,
): string {
    const location = currentSegment ?? cataloged;
    if (currentSegment?.kind === "execution" || currentSegment?.kind === "semantic_repair")
        return location.transcriptCwd;
    if (requestedCwd) return requestedCwd;
    if (!store) return location.transcriptCwd;
    const { projectRoot, recordedRoots } = checkedTranscriptCheckout(store, location);
    return recordedRoots.includes(location.transcriptCwd) ? projectRoot : location.transcriptCwd;
}

async function checkedLiveCommandDirectory(
    store: LocalFileSessionStore,
    manifest: FileSessionManifest,
    hosted: HostedSession,
) {
    const cwd = hosted.getActiveExecutionCwd();
    const manager = hosted.getRootSessionManager();
    const transcriptPath = manager?.getSessionFile?.();
    const segment =
        manifest.segments.find((item) => item.transcriptPath === transcriptPath) ?? currentResumeSegment(manifest);
    const active = hosted.getActiveExecutionWorkflow();
    const { retiredWorkflow } = observeExecutionWorkflow(manager);
    const baseDir = store.sessionStorageDirectory ?? store.path;
    const execution = await liveExecutionCheckout(baseDir, manifest, segment, active, retiredWorkflow);
    if (execution !== undefined) {
        if (execution?.cwd === cwd) return cwd;
        throw new Error("The Session checkout no longer belongs to this Project.");
    }
    const projectRoot = requireTranscriptProjectRoot(baseDir, {
        projectId: manifest.projectId,
        transcriptPath: transcriptPath ?? segment?.transcriptPath ?? "",
    });
    if (projects.inspect(cwd)?.id !== manifest.projectId || projects.inspect(projectRoot)?.id !== manifest.projectId)
        throw new Error("The Session checkout no longer belongs to this Project.");
    return cwd;
}

/** Resolve the selected checkout before opening the Session or reading its settings. */
export async function catalogedResumeDirectory(
    store: LocalFileSessionStore,
    manifest: FileSessionManifest,
    launcherCwd: string,
): Promise<string | null> {
    const segment = currentResumeSegment(manifest);
    if (!segment) return null;
    const selected = await catalogedTranscriptCheckout(
        launcherCwd,
        store.sessionStorageDirectory ?? store.path,
        manifest,
        segment,
    );
    return selected?.cwd ?? null;
}

/** Resolve commands from the writer or from the current committed transcript while dormant. */
export async function catalogedCommandDirectory(
    store: LocalFileSessionStore,
    manifest: FileSessionManifest,
    hosted?: HostedSession | null,
): Promise<string> {
    if (hosted?.getRootSessionManager()) return await checkedLiveCommandDirectory(store, manifest, hosted);
    if (manifest.activation.state === "active") throw new SessionTurnInProgressError(manifest.runwieldSessionId);
    const segmentId = manifest.generation?.currentSegmentId ?? manifest.currentSegmentId;
    const segment = manifest.segments.find((candidate) => candidate.segmentId === segmentId);
    if (!segment) throw new Error("The Session's committed checkout is unavailable.");
    const selected = await catalogedTranscriptCheckout(
        segment.transcriptCwd,
        store.sessionStorageDirectory ?? store.path,
        manifest,
        segment,
    );
    if (!selected) throw new Error("The Session checkout no longer belongs to this Project.");
    return selected.cwd;
}

export async function hostedCommandDirectory(
    services: Pick<RuntimeServices, "sessionStore" | "remotePersistence">,
    hosted: HostedSession,
    requireCurrentGeneration = false,
): Promise<string> {
    if (services.remotePersistence)
        return await services.remotePersistence.commandDirectory(hosted, requireCurrentGeneration);
    const store = services.sessionStore;
    const managed = hosted.getManagedMetadata();
    if (!store || !managed) return hosted.getActiveExecutionCwd();
    const manifest = store.readSessionManifest(managed.runwieldSessionId, managed.projectId);
    if (!manifest) throw new Error("The Session's committed checkout is unavailable.");
    if (hosted.getRootSessionManager()) return await checkedLiveCommandDirectory(store, manifest, hosted);
    const localGeneration = managed.acknowledgedGeneration ?? managed.generation ?? null;
    const committedGeneration = manifest.generation?.generation ?? null;
    if (requireCurrentGeneration && committedGeneration !== null && localGeneration !== committedGeneration)
        throw new Error("The Session changed on another surface. Refresh it before submitting a command.");
    return await catalogedCommandDirectory(store, manifest, hosted);
}

import { catalogedTranscriptCheckout, liveExecutionCheckout } from "./cataloged-checkout.ts";
import { isSameFilesystemPath, projects } from "@runwield/projects";
import type { CatalogedSession, FileSessionManifest, LocalFileSessionStore } from "../persistence.ts";
import type { HostedSession } from "../host.ts";
import type { SessionTranscriptSegment } from "../persistence/file-session-store-types.ts";
import {
    catalogedTranscriptStorageBinding,
    currentResumeSegment,
    currentTranscriptStorageCheckout,
    requireTranscriptProjectRoot,
    SessionCheckoutUnavailable,
} from "../persistence/session-checkout.ts";
export { admittedTranscriptCheckout } from "../persistence/session-checkout.ts";
import type { RuntimeServices } from "./base.ts";
import { readExecutionWorkflowSnapshot } from "../execution-workflow-snapshot.ts";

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
    if (
        currentSegment?.kind === "execution" ||
        currentSegment?.kind === "semantic_repair" ||
        currentSegment?.kind === "validation_repair"
    )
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
    const segment = manifest.segments.find((item) => item.segmentId === hosted.getManagedMetadata()?.currentSegmentId);
    const active = hosted.getActiveExecutionWorkflow() ?? readExecutionWorkflowSnapshot(manager)?.workflow ?? null;
    const baseDir = store.sessionStorageDirectory ?? store.path;
    const execution = await liveExecutionCheckout(baseDir, manifest, segment, active);
    if (execution !== undefined) {
        if (execution && (await isSameFilesystemPath(execution.cwd, cwd))) return cwd;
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
): Promise<string> {
    const segment = currentResumeSegment(manifest);
    if (!segment) throw new Error("Saved Session transcript is unavailable");
    const selected = await catalogedTranscriptCheckout(
        launcherCwd,
        store.sessionStorageDirectory ?? store.path,
        manifest,
        segment,
    );
    return selected.cwd;
}

/** Resolve commands from the selected execution or saved transcript. */
export async function catalogedCommandDirectory(
    store: LocalFileSessionStore,
    manifest: FileSessionManifest,
    hosted?: HostedSession | null,
): Promise<string> {
    if (hosted?.getRootSessionManager()) return await checkedLiveCommandDirectory(store, manifest, hosted);
    const segment = hosted
        ? manifest.segments.find(({ segmentId }) => segmentId === hosted.getManagedMetadata()?.currentSegmentId)
        : currentResumeSegment(manifest);
    if (!segment) throw new Error("The Session's saved checkout is unavailable.");
    const selected = await catalogedTranscriptCheckout(
        segment.transcriptCwd,
        store.sessionStorageDirectory ?? store.path,
        manifest,
        segment,
    ).catch((error) => {
        if (!(error instanceof SessionCheckoutUnavailable)) throw error;
        throw new Error("The Session checkout no longer belongs to this Project.", { cause: error });
    });
    return selected.cwd;
}

export async function hostedCommandDirectory(
    services: Pick<RuntimeServices, "sessionStore" | "remotePersistence">,
    hosted: HostedSession,
): Promise<string> {
    if (services.remotePersistence) return await services.remotePersistence.commandDirectory(hosted);
    const store = services.sessionStore;
    const managed = hosted.getManagedMetadata();
    if (!store || !managed) return hosted.getActiveExecutionCwd();
    const manifest = store.readSessionManifest(managed.runwieldSessionId, managed.projectId);
    if (!manifest) throw new Error("The Session's saved checkout is unavailable.");
    if (hosted.getRootSessionManager()) return await checkedLiveCommandDirectory(store, manifest, hosted);
    return await catalogedCommandDirectory(store, manifest, hosted);
}

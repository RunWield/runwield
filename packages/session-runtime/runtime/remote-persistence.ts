import { projects } from "@runwield/projects";
import { currentRemoteDeliveryOwnsExecution, reconcileRemoteWorkflow } from "../workflow-context-recovery.ts";
import { restoreExecutionWorkflow } from "../execution-workflow-recovery.ts";
import { observeExecutionWorkflow } from "../execution-workflow-snapshot.ts";
import { readPersistedTutorialContext } from "../tutorial-context-session.ts";
import { readPersistedWorkflowContext } from "../workflow-context-session.ts";
import type {
    RemotePlanSessionQuery,
    RemoteRolloverOptions,
    RemoteRolloverReceipt,
    RemoteSessionRecords,
} from "../remote/protocol.ts";
import type { HostedSession, ManagedSessionMetadata } from "../host.ts";
import { createRemoteRootSessionManager, getRemoteSessionSaveBridge, RemoteSessionSaveBridge } from "../remote/save.ts";
import { summarizeProjectedEntries } from "../session-transcript-projection.ts";
import { parseRemoteSessionTranscript } from "../persistence/session-jsonl.ts";
import type { RemoteSessionControl } from "../remote/control-client.ts";
import { normalizeThinkingLevel } from "./support.ts";
import { readSessionDisplayName } from "../session-name.ts";

interface RemoteChannel {
    operation: string;
    bridge: RemoteSessionSaveBridge;
    manager: Awaited<ReturnType<typeof createRemoteRootSessionManager>>;
}

/** Keep one in-memory Pi tree and laptop channel for each remote execution. */
export class RemoteSessionPersistence {
    #channels = new Map<string, RemoteChannel>();
    #admittedProjects = new WeakMap<HostedSession, { cwd: string; contains?: (path: string) => boolean }>();
    constructor(readonly control: RemoteSessionControl) {}

    #entries({ manager }: RemoteChannel) {
        return [manager.getHeader()!, ...manager.getEntries()];
    }

    #metadata(sessionId: string, channel: RemoteChannel, remoteRecords: RemoteSessionRecords): ManagedSessionMetadata {
        const { projectId, piSessionId, segmentId } = channel.bridge.selection;
        const summary = summarizeProjectedEntries(this.#entries(channel));
        return {
            runwieldSessionId: sessionId,
            projectId: remoteRecords.projectId ?? projectId,
            piSessionId,
            transcriptPath: "",
            currentSegmentId: segmentId,
            planAssociations: summary.planAssociations,
            activeAgent: summary.activeAgent,
            model: summary.model,
            provider: summary.provider,
            thinkingLevel: summary.thinkingLevel,
            workflowContext: readPersistedWorkflowContext(channel.manager),
            tutorialContext: readPersistedTutorialContext(channel.manager),
            remoteRecords,
        };
    }

    async #hydrate(session: HostedSession, operation: string): Promise<RemoteChannel> {
        try {
            const manager = await createRemoteRootSessionManager(
                session.cwd,
                this.control.sessionConnection(operation),
            );
            return { operation, bridge: getRemoteSessionSaveBridge(manager)!, manager };
        } catch (error) {
            await this.control.close(operation).catch(() => {});
            throw error;
        }
    }

    async create(session: HostedSession, name = ""): Promise<ManagedSessionMetadata> {
        const project = await projects.open(session.cwd);
        this.#admittedProjects.set(session, {
            cwd: session.cwd,
            contains: (path) => projects.inspect(path)?.id === project.id,
        });
        const sessionId = crypto.randomUUID();
        const channel = await this.#hydrate(session, await this.control.create(sessionId, name));
        this.#channels.set(session.id, channel);
        try {
            if (name) channel.manager.appendSessionInfo(name);
            session.setSessionName(name || null);
            const metadata = this.#metadata(sessionId, channel, this.records(session));
            session.setRootSessionManager(channel.manager);
            session.setManagedMetadata(metadata);
            return metadata;
        } catch (error) {
            await this.discard(session.id).catch(() => {});
            throw error;
        }
    }

    open(session: HostedSession): RemoteChannel {
        const channel = this.#channels.get(session.id);
        if (!channel) throw new Error("Remote Session channel is unavailable");
        channel.bridge.assertHealthy();
        return channel;
    }

    /** A failed channel remains closed to reads and writes. Snapshots can still show the saved identity. */
    readableManager(session: HostedSession): RemoteChannel["manager"] | null {
        try {
            return this.open(session).manager;
        } catch {
            return null;
        }
    }

    #readRecords(bridge: RemoteSessionSaveBridge, query?: RemotePlanSessionQuery): RemoteSessionRecords {
        return JSON.parse(
            bridge.request(query ? "plan-sessions" : "records", query ? JSON.stringify(query) : "").contents,
        );
    }

    records(session: HostedSession, query?: RemotePlanSessionQuery): RemoteSessionRecords {
        return this.#readRecords(this.open(session).bridge, query);
    }

    readSessionRecords(session: HostedSession, query?: RemotePlanSessionQuery): Promise<RemoteSessionRecords> {
        return Promise.try(() => this.records(session, query));
    }

    async readRecords(sessionId: string, query?: RemotePlanSessionQuery): Promise<RemoteSessionRecords> {
        const operation = await this.control.begin(sessionId);
        let bridge: RemoteSessionSaveBridge | undefined;
        try {
            bridge = new RemoteSessionSaveBridge(this.control.sessionConnection(operation));
            bridge.request("hydrate");
            return this.#readRecords(bridge, query);
        } finally {
            bridge?.close();
            await this.control.close(operation).catch(() => {});
        }
    }

    async resume(session: HostedSession, sessionId: string) {
        const project = await projects.open(session.cwd);
        this.#admittedProjects.set(session, {
            cwd: session.cwd,
            contains: (path) => projects.inspect(path)?.id === project.id,
        });
        const channel = await this.#hydrate(session, await this.control.begin(sessionId));
        this.#channels.set(session.id, channel);
        try {
            session.setRootSessionManager(channel.manager);
            const metadata = this.#metadata(sessionId, channel, this.records(session));
            session.setManagedMetadata(metadata);
            session.setThinkingLevel(normalizeThinkingLevel(metadata.thinkingLevel));
            await restoreExecutionWorkflow(session, { persist: false });
            await this.restoreWorkflowForOperation(session, metadata);
            this.refreshMetadata(session, metadata.remoteRecords);
            // Replay the saved history without adding predecessor entries to this execution's Pi tree.
            const { entries } = await this.read(sessionId);
            session.setSessionName(readSessionDisplayName([summarizeProjectedEntries(entries).name]));
            return entries;
        } catch (error) {
            await this.discard(session.id).catch(() => {});
            throw error;
        }
    }

    /** An explicit rollover replaces this execution's Pi tree and channel. */
    async rollover(session: HostedSession, options: RemoteRolloverOptions) {
        const managed = session.getManagedMetadata();
        if (!managed) throw new Error("Session identity is unavailable");
        const predecessor = this.open(session);
        let successor: RemoteChannel | undefined;
        try {
            const receipt: RemoteRolloverReceipt = JSON.parse(
                predecessor.bridge.request("rollover", JSON.stringify(options)).contents,
            );
            successor = await this.#hydrate(session, receipt.operation);
            const metadata = this.#metadata(managed.runwieldSessionId, successor, this.#readRecords(successor.bridge));
            this.#channels.set(session.id, successor);
            session.replaceManagedTranscriptSegment({
                piSessionId: metadata.piSessionId,
                transcriptPath: "",
                currentSegmentId: successor.bridge.selection.segmentId,
                sessionManager: successor.manager,
            });
            session.setManagedMetadata(metadata);
            return { ...receipt.result, transcriptPath: "" };
        } catch (error) {
            successor?.bridge.close();
            await this.control.close(predecessor.operation).catch(() => {});
            throw error;
        } finally {
            predecessor.bridge.close();
        }
    }

    async read(sessionId: string) {
        const saved = (await this.control.list(sessionId))[0];
        if (!saved?.contents) throw new Error("Saved laptop Session transcript is unavailable");
        return { entries: parseRemoteSessionTranscript(saved.contents), summary: saved };
    }

    commandDirectory(session: HostedSession): string {
        if (!session.getManagedMetadata()) return session.cwd;
        const admitted = this.#admittedProjects.get(session);
        const cwd = session.getActiveExecutionCwd();
        if (!admitted?.contains?.(admitted.cwd) || !admitted.contains(cwd)) {
            throw new Error("The Session checkout no longer belongs to this Project.");
        }
        return cwd;
    }

    #rebindToAdmittedProject(session: HostedSession) {
        const cwd = this.#admittedProjects.get(session)?.cwd;
        if (!cwd) throw new Error("The remote Session's admitted Project path is unavailable.");
        if (session.cwd !== cwd) session.rebindProjectRoot(cwd);
        return cwd;
    }

    /** Check whether delivery has ended this execution or released its checkout. */
    async restoreWorkflowForOperation(session: HostedSession, metadata: ManagedSessionMetadata) {
        const manager = session.getRootSessionManager();
        const { snapshot, clearsExecution } = observeExecutionWorkflow(manager);
        const active = session.getActiveExecutionWorkflow();
        const recorded = snapshot?.workflow ?? active;
        const projectRoot = this.#admittedProjects.get(session)?.cwd ?? session.cwd;
        const workflowContext = await reconcileRemoteWorkflow(
            projectRoot,
            metadata.projectId,
            readPersistedWorkflowContext(manager),
            recorded,
        );
        const released =
            recorded &&
            (await currentRemoteDeliveryOwnsExecution(projectRoot, metadata.projectId, workflowContext, recorded));
        if (session.getActiveExecutionWorkflow() !== active || session.getRootSessionManager() !== manager) return;
        session.replaceWorkflowContext(workflowContext, { persist: false });
        if (released || (!active && clearsExecution)) {
            if (active) session.restoreActiveExecutionWorkflow(null, null);
            return this.#rebindToAdmittedProject(session);
        }
    }

    /** Update display metadata from the private Pi tree. Never hydrate a different segment to refresh. */
    refreshMetadata(session: HostedSession, records?: RemoteSessionRecords) {
        const managed = session.getManagedMetadata();
        if (!managed || session.disposed) return;
        const channel = this.open(session);
        session.setManagedMetadata({
            ...this.#metadata(managed.runwieldSessionId, channel, records ?? this.records(session)),
            workflowContext: session.getWorkflowContext(),
        });
    }

    async discard(sessionId: string): Promise<void> {
        const channel = this.#channels.get(sessionId);
        if (!channel) return;
        this.#channels.delete(sessionId);
        channel.bridge.close();
        await this.control.close(channel.operation).catch(() => {});
    }
}

import { projectRemoteSessionRecords } from "@runwield/session-runtime/remote/host";
import { Buffer } from "node:buffer";
import { MAX_REVIEW_IMAGE_BYTES } from "@runwield/session-files";
import { CURRENT_SESSION_VERSION, migrateSessionEntries, SessionManager } from "@earendil-works/pi-coding-agent";
import type { FileEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import {
    readPlanReviewSegmentImages,
    readSessionImageAttachment,
    saveImageAttachment,
    findRelatedRemoteSessionProject,
    openNativeSessionFileStore,
} from "@runwield/session-runtime/persistence/host";
import { rollSessionTranscriptSegment } from "../segment-rollover.ts";
import type {
    LastPlanReviewReference,
    LocalFileSessionStore,
    OpenFileSessionStoreOptions,
    SessionTranscriptReference,
    TranscriptEvidence,
} from "./file-session-store-types.ts";
import { inspectSessionTranscript } from "./session-jsonl.ts";
import {
    readExecutionWorkflowSnapshot,
    readPersistedTutorialContext,
    readPersistedWorkflowContext,
} from "@runwield/session-runtime/transcript";

import type { ManagedSessionMetadata } from "@runwield/session-runtime/host";
import {
    parseRemoteSessionTranscript,
    sessionDigest,
    serializeSessionTranscript,
} from "@runwield/session-runtime/persistence/jsonl";
import {
    MAX_PLAN_REVIEW_IMAGE_BASE64,
    MAX_SESSION_SNAPSHOT_BYTES,
    type RemoteArtifactOptions,
    type RemotePlanReview,
    type RemotePlanReviewAttachmentQuery,
    type RemotePlanReviewAppend,
    type RemotePlanReviewImageBlock,
    type RemotePlanReviewImagePart,
    type RemoteRolloverReceipt,
    type RemoteSessionRequest,
    type RemoteSessionResponse,
    hasRemotePlanReviewAttachmentFields,
    hasRemotePlanReviewImageIndex,
    hasRemotePlanReviewImagePartData,
    hasRemotePlanReviewImagePartKeys,
    parseRemotePlanAssociation,
    parseRemotePlanSessionQuery,
    parseRemoteRolloverOptions,
    parseRemoteSessionAttachment,
    requireRemotePlanReviewImagePlaceholder,
    validateRemoteArtifactFields,
    validateRemotePlanReviewAppendFields,
    validateRemotePlanReviewAttachmentReadKeys,
    validateRemotePlanReviewFields,
    validateRemotePlanReviewImageBindings,
    validateRemoteSessionAppendCardinality,
    validateSessionRequest,
} from "@runwield/session-runtime/remote";

interface RemoteSessionTranscript extends SessionTranscriptReference {
    kind: string;
}

export interface FileSessionStore extends LocalFileSessionStore {
    createRemoteSessionOwner(transcript: RemoteSessionTranscript): RemoteSessionOwner;
}

interface RemoteOperation {
    owner: RemoteSessionOwner;
    store: FileSessionStore;
}
const remoteOperations = new Map<string, RemoteOperation>();

/** Resolve only a channel opened by the laptop store in this process. */
export function getRemoteSessionOwner(operation: string): RemoteSessionOwner {
    const owner = remoteOperations.get(operation)?.owner;
    if (!owner) throw new Error("Stale Session operation");
    return owner;
}

export function releaseRemoteSessionOperation(operation: string): void {
    remoteOperations.get(operation)?.owner.close();
}

export function openFileSessionStore(options: OpenFileSessionStoreOptions = {}): FileSessionStore {
    const local = openNativeSessionFileStore(options);
    const closeLocal = local.close;
    const store: FileSessionStore = Object.assign(local, {
        close() {
            for (const record of remoteOperations.values()) {
                if (record.store === store) record.owner.close();
            }
            closeLocal();
        },
        createRemoteSessionOwner(transcript: RemoteSessionTranscript) {
            const review = store.getLastPlanReview(transcript.runwieldSessionId, transcript.projectId);
            return registerRemoteSessionOwner(store, transcript, review);
        },
    });
    return Object.freeze(store);
}

function registerRemoteSessionOwner(
    store: FileSessionStore,
    transcript: RemoteSessionTranscript,
    review: LastPlanReviewReference | null,
): RemoteSessionOwner {
    const owner = new RemoteSessionOwner(store, transcript, review);
    Object.freeze(owner);
    remoteOperations.set(owner.operation, { owner, store });
    return owner;
}

export type { RemoteSessionOwner };

interface StagedPlanReviewImage {
    ref: string;
    segmentId: string;
    data: string;
}

interface SaveReceipt {
    payload: string;
    response: RemoteSessionResponse;
}

interface RolloverResult {
    successor: RemoteSessionOwner;
    response: RemoteSessionResponse;
}

/** One laptop channel bound to a selected transcript and its private Pi snapshot. */
class RemoteSessionOwner {
    readonly operation = crypto.randomUUID();
    #store: FileSessionStore;
    #transcript: RemoteSessionTranscript;
    #contents: string;
    #header: SessionHeader;
    #lastPlanReview: LastPlanReviewReference | null;
    #next = 0;
    #receipts = new Map<number, SaveReceipt>();
    #reviewImageReads = new Map<string, string>();
    #reviewImageParts = new Map<number, StagedPlanReviewImage>();
    #reviewImageLength = 0;
    #rollover?: { sequence: number; payload: string; result: Promise<RolloverResult> };
    #closed = false;
    #hydrated = false;
    #failure: Error | null = null;

    constructor(store: FileSessionStore, transcript: RemoteSessionTranscript, review: LastPlanReviewReference | null) {
        this.#store = store;
        this.#transcript = { ...transcript };
        this.#lastPlanReview = review;
        const contents = store.readSessionTranscript(this.#transcript);
        if (CURRENT_SESSION_VERSION !== 3) throw new Error("Incompatible Pi Session format");
        if (!contents.endsWith("\n")) throw new Error("Session transcript must end with a newline");
        const supplied: FileEntry[] = contents
            .slice(0, -1)
            .split("\n")
            .map((line) => JSON.parse(line));
        const header = supplied[0];
        if (
            header?.type !== "session" ||
            header.id !== transcript.piSessionId ||
            header.cwd !== transcript.transcriptCwd ||
            (header.version !== undefined && ![1, 2, 3].includes(header.version))
        ) {
            throw new Error("Invalid laptop Session header");
        }
        const legacy = header.version !== CURRENT_SESSION_VERSION;
        if (legacy) migrateSessionEntries(supplied);
        this.#contents = legacy ? serializeSessionTranscript(supplied) : contents;
        const entries = parseRemoteSessionTranscript(this.#contents);
        this.#header = entries[0] as SessionHeader;
        const manager = SessionManager.inMemory(this.#header.cwd, undefined, structuredClone(entries));
        if (JSON.stringify([manager.getHeader(), ...manager.getEntries()]) !== JSON.stringify(entries)) {
            throw new Error("Incompatible Pi Session hydration contract");
        }
        // Older Pi formats need their converted parent IDs on disk before accepting appends.
        if (legacy) store.rewriteSessionTranscript(this.#transcript, this.#contents);
    }

    inspect(): RemoteSessionResponse {
        return {
            operation: this.operation,
            sequence: this.#next,
            ...inspectSessionTranscript(Buffer.from(this.#contents)),
        };
    }

    #planReviewImage(query: RemotePlanReviewAttachmentQuery) {
        const { runwieldSessionId, projectId } = this.#transcript;
        const review = this.#lastPlanReview;
        if (
            !hasRemotePlanReviewAttachmentFields(query) ||
            !review?.submission ||
            review.approvalImages?.segmentId !== query.segmentId
        )
            throw new Error("Plan review attachment does not belong to this Session submission");
        const reference = review.approvalImages.attachments.find(({ ref }) => ref === query.ref);
        const segment = this.#store
            .readSessionManifest(runwieldSessionId, projectId)
            ?.segments.find(
                (entry) => entry.segmentId === query.segmentId && entry.runwieldSessionId === runwieldSessionId,
            );
        if (!reference || !segment)
            throw new Error("Plan review attachment does not belong to this Session submission");
        return { reference, segment, operationId: review.submission.operationId };
    }

    #reviewImageForAppend(block: RemotePlanReviewImageBlock) {
        const source = this.#planReviewImage(block);
        if (this.#reviewImageReads.get(block.ref) !== source.operationId || !hasRemotePlanReviewImageIndex(block))
            throw new Error("Plan review attachment was not read on this Session channel");
        return source;
    }

    #stageReviewImagePart(part: RemotePlanReviewImagePart) {
        this.#reviewImageForAppend(part);
        const saved = this.#reviewImageParts.get(part.index);
        const prior = saved?.data ?? "";
        if (
            !hasRemotePlanReviewImagePartKeys(part) ||
            part.offset !== prior.length ||
            (saved && (saved.ref !== part.ref || saved.segmentId !== part.segmentId)) ||
            [...this.#reviewImageParts].some(([index, image]) => index !== part.index && image.ref === part.ref) ||
            !hasRemotePlanReviewImagePartData(part) ||
            prior.endsWith("=") ||
            prior.length + part.data.length > MAX_PLAN_REVIEW_IMAGE_BASE64 ||
            this.#reviewImageLength + part.data.length > MAX_SESSION_SNAPSHOT_BYTES - 4096
        )
            throw new Error("Invalid Plan review image part");
        this.#reviewImageParts.set(part.index, { ref: part.ref, segmentId: part.segmentId, data: prior + part.data });
        this.#reviewImageLength += part.data.length;
    }

    #expandPlanReviewAppend(input: RemotePlanReviewAppend, current: string) {
        validateRemotePlanReviewAppendFields(input);
        const content = input.entry.message.content;
        const indexes = new Set<number>();
        const references = new Set<string>();
        for (const block of input.blocks) {
            const { reference, segment } = this.#reviewImageForAppend(block);
            const target = requireRemotePlanReviewImagePlaceholder(block, content[block.index], indexes, references);
            const staged = this.#reviewImageParts.get(block.index);
            if (staged && (staged.ref !== block.ref || staged.segmentId !== block.segmentId))
                throw new Error("Staged Plan review image does not match its Session entry");
            if (staged) {
                if (Buffer.byteLength(staged.data, "base64") > MAX_REVIEW_IMAGE_BYTES)
                    throw new Error("Approved Session image exceeds its append limit");
                target.data = staged.data;
            } else {
                const [image] = readPlanReviewSegmentImages(
                    { segmentId: block.segmentId, attachments: [reference] },
                    segment,
                );
                if (target.mimeType !== image.mimeType)
                    throw new Error("Plan review image format changed before append");
                target.data = image.base64;
            }
            indexes.add(block.index);
            references.add(block.ref);
        }
        validateRemotePlanReviewImageBindings(content, indexes, this.#reviewImageParts.keys());
        const expanded = serializeSessionTranscript([input.entry]);
        if (sessionDigest(expanded) !== input.digest)
            throw new Error("Plan review Session entry bytes did not match the append");
        const result = current + expanded;
        if (Buffer.byteLength(JSON.stringify(result)) > MAX_SESSION_SNAPSHOT_BYTES - 4096)
            throw new Error("Approved Plan review append exceeds the Session snapshot limit");
        return expanded;
    }

    /** Apply each save once, in channel order. */
    handle(input: RemoteSessionRequest): RemoteSessionResponse {
        validateSessionRequest(input);
        if (input.kind === "rollover") throw new Error("Rollover requires an asynchronous request");
        if (input.operation !== this.operation || this.#closed) throw new Error("Stale Session operation");
        const payload = sessionDigest(JSON.stringify(input));
        const prior = this.#receipts.get(input.sequence);
        if (prior) {
            if (prior.payload !== payload) throw new Error("Conflicting Session request identity");
            return structuredClone(prior.response);
        }
        if (this.#failure) throw this.#failure;
        if (this.#rollover) throw new Error("Session channel has rolled over");
        if (input.sequence !== this.#next) throw new Error("Out-of-order Session request");
        if (!this.#hydrated && input.kind !== "hydrate") throw new Error("Remote Session has not been hydrated");
        if (this.#reviewImageParts.size && !["plan-review-image-part", "plan-review-append"].includes(input.kind))
            throw new Error("Approved Plan review image append is incomplete");
        let contents = "";
        let evidence: TranscriptEvidence | null = null;
        try {
            if (input.kind === "hydrate" || input.kind === "inspect") {
                if (input.kind === "hydrate" && this.#hydrated) throw new Error("Remote Session is already hydrated");
                ({ contents, evidence } = this.inspect());
            } else if (input.kind === "append" || input.kind === "plan-review-append") {
                const accepted =
                    input.kind === "append"
                        ? input.contents
                        : this.#expandPlanReviewAppend(JSON.parse(input.contents), this.#contents);
                validateRemoteSessionAppendCardinality(accepted);
                let terminalEntryId: string | null = null;
                if (accepted !== "") {
                    const snapshot = this.#contents + accepted;
                    const terminal = parseRemoteSessionTranscript(snapshot).at(-1);
                    if (!terminal || terminal.type === "session") throw new Error("Session append requires an entry");
                    this.#store.appendSessionTranscript(this.#transcript, accepted);
                    this.#contents = snapshot;
                    terminalEntryId = terminal.id;
                }
                evidence = {
                    byteLength: Buffer.byteLength(accepted),
                    digestHex: sessionDigest(accepted),
                    terminalEntryId,
                };
            } else if (input.kind === "rewrite") {
                if (input.contents !== this.#contents) {
                    // Pi uses append-only context edits. Other history changes require a laptop lifecycle operation.
                    throw new Error("Remote Session history replacement requires a laptop lifecycle operation");
                }
                // Pi may request a rewrite of its private tree. The laptop has no bytes to save.
            }
            if (input.kind === "artifact") {
                const options: RemoteArtifactOptions = JSON.parse(input.contents);
                validateRemoteArtifactFields(options);
                contents = JSON.stringify(this.#store.registerSessionArtifact(this.#transcript, options));
            } else if (input.kind === "plan-association") {
                const normalized = parseRemotePlanAssociation(input.contents);
                contents = JSON.stringify(this.#store.recordPlanAssociation(this.#transcript, normalized));
            } else if (input.kind === "plan-review") {
                const review: RemotePlanReview = JSON.parse(input.contents);
                validateRemotePlanReviewFields(review);
                const previous = this.#lastPlanReview;
                this.#lastPlanReview = this.#store.recordLastPlanReview(
                    this.#transcript,
                    review,
                    previous ?? undefined,
                );
                if (previous?.submission?.operationId !== this.#lastPlanReview.submission?.operationId) {
                    this.#reviewImageReads.clear();
                }
                contents = JSON.stringify(this.#lastPlanReview);
            } else if (input.kind === "segment") {
                contents = JSON.stringify(this.#transcript.kind);
            } else if (input.kind === "records" || input.kind === "plan-sessions") {
                const query = input.kind === "plan-sessions" ? parseRemotePlanSessionQuery(input.contents) : undefined;
                contents = JSON.stringify(
                    projectRemoteSessionRecords(this.#store, this.#transcript, this.#lastPlanReview, query),
                );
            } else if (input.kind === "attachment") {
                const image = parseRemoteSessionAttachment(input.contents);
                const saved = saveImageAttachment(
                    image,
                    join(dirname(this.#transcript.transcriptPath), `${this.#header.id}_images`),
                );
                contents = JSON.stringify({ base64: saved.base64, mimeType: saved.mimeType, ref: saved.ref });
            } else if (input.kind === "plan-review-image-part") {
                this.#stageReviewImagePart(JSON.parse(input.contents));
            } else if (input.kind === "plan-review-attachment-read") {
                const query: RemotePlanReviewAttachmentQuery = JSON.parse(input.contents);
                validateRemotePlanReviewAttachmentReadKeys(query);
                const { reference, segment, operationId } = this.#planReviewImage(query);
                const [{ base64, mimeType }] = readPlanReviewSegmentImages(
                    { segmentId: query.segmentId, attachments: [reference] },
                    segment,
                );
                contents = JSON.stringify({ base64, mimeType });
                this.#reviewImageReads.set(query.ref, operationId);
            } else if (input.kind === "attachment-read") {
                contents = JSON.stringify(
                    readSessionImageAttachment(
                        input.contents,
                        join(dirname(this.#transcript.transcriptPath), `${this.#header.id}_images`),
                    ),
                );
            }
        } catch (error) {
            this.#failure = error instanceof Error ? error : new Error(String(error));
            throw this.#failure;
        }
        if (input.kind === "plan-review-append") {
            this.#reviewImageParts.clear();
            this.#reviewImageLength = 0;
        }
        const { projectId, segmentId, piSessionId } = this.#transcript;
        const response: RemoteSessionResponse = {
            operation: this.operation,
            sequence: input.sequence,
            contents,
            evidence,
            ...(input.kind === "hydrate" && { selection: { projectId, segmentId, piSessionId } }),
        };
        if (input.kind === "hydrate") this.#hydrated = true;
        this.#receipts.set(input.sequence, { payload, response });
        this.#next++;
        return structuredClone(response);
    }

    /** A retry returns the same successor. Only this channel stops writing its predecessor. */
    async handleRollover(input: RemoteSessionRequest): Promise<RolloverResult> {
        validateSessionRequest(input);
        if (input.kind !== "rollover" || input.operation !== this.operation || this.#closed)
            throw new Error("Stale Session operation");
        const payload = sessionDigest(JSON.stringify(input));
        if (this.#rollover) {
            if (this.#rollover.sequence !== input.sequence || this.#rollover.payload !== payload)
                throw new Error("Conflicting Session rollover request");
            const { successor, response } = await this.#rollover.result;
            return { successor, response: structuredClone(response) };
        }
        if (this.#failure) throw this.#failure;
        if (!this.#hydrated || input.sequence !== this.#next) throw new Error("Out-of-order Session rollover");
        if (this.#reviewImageParts.size) throw new Error("Approved Plan review image append is incomplete");
        const options = parseRemoteRolloverOptions(input.contents);
        this.#rollover = { sequence: input.sequence, payload, result: this.#roll(options, input.sequence) };
        const { successor, response } = await this.#rollover.result;
        return { successor, response: structuredClone(response) };
    }

    async #roll(options: ReturnType<typeof parseRemoteRolloverOptions>, sequence: number): Promise<RolloverResult> {
        const { runwieldSessionId, projectId, segmentId, transcriptPath, piSessionId } = this.#transcript;
        const project = findRelatedRemoteSessionProject(this.#store.path, projectId, transcriptPath);
        if (!project) throw new Error("Remote Project identity is unavailable");
        const manager = SessionManager.inMemory(
            this.#header.cwd,
            undefined,
            parseRemoteSessionTranscript(this.#contents),
        );
        const managed: ManagedSessionMetadata = {
            runwieldSessionId,
            projectId: project.projectId,
            piSessionId,
            transcriptPath,
            currentSegmentId: segmentId,
            activeAgent: null,
            workflowContext: readPersistedWorkflowContext(manager),
            tutorialContext: readPersistedTutorialContext(manager),
        };
        const result = await rollSessionTranscriptSegment({
            ...options,
            store: this.#store,
            successorSessionDir: project.sessionDirectory,
            hostedSession: {
                cwd: this.#header.cwd,
                getManagedMetadata: () => managed,
                getActiveExecutionWorkflow: () => readExecutionWorkflowSnapshot(manager)?.workflow || null,
                getTutorialContext: () => managed.tutorialContext || null,
                replaceManagedTranscriptSegment() {},
            },
        });
        if (this.#closed) throw new Error("Session channel closed during rollover");
        const successor = registerRemoteSessionOwner(
            this.#store,
            {
                runwieldSessionId,
                projectId: result.projectId,
                segmentId: result.successorSegmentId,
                piSessionId: result.piSessionId,
                transcriptPath: result.transcriptPath,
                transcriptCwd: options.transcriptCwd || this.#header.cwd,
                kind: options.kind,
            },
            this.#lastPlanReview,
        );
        const { transcriptPath: _path, ...publicResult } = result;
        const receipt: RemoteRolloverReceipt = { operation: successor.operation, result: publicResult };
        return {
            successor,
            response: { operation: this.operation, sequence, contents: JSON.stringify(receipt), evidence: null },
        };
    }

    async awaitRolloverSettlement(): Promise<void> {
        // A failed rollover can still have committed its successor. Wait before admitting a recovery read.
        await this.#rollover?.result.catch(() => {});
    }

    close(): void {
        this.#closed = true;
        this.#receipts.clear();
        this.#reviewImageParts.clear();
        remoteOperations.delete(this.operation);
    }
}

Object.freeze(RemoteSessionOwner.prototype);

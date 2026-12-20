import { randomUUID } from "node:crypto";
import { openPlanStore, type Plan, type PlanStore } from "@runwield/plan-store";
import type { Project } from "@runwield/projects";
import { digest, sharingState, type ActiveShare, type PendingPush, type PendingShare } from "./share-state.ts";
import { MAINTAINER_SCOPE, REVIEWER_SCOPE } from "./transport/capabilities.ts";
import {
    CollaborationApiError,
    createCollaborationClient,
    SharedSpaceGoneError,
    SYSTEM_COLLABORATION_FETCH,
} from "./transport/client.ts";
import { openPlanServerConnection } from "./transport/connection.ts";
import { decryptJsonPayload, encryptJsonPayload, importContentKey } from "./transport/crypto.ts";
import {
    assertRecord,
    normalizeDecryptedReviewCommentPayload,
    normalizeEncryptedCommentRecord,
    normalizeEncryptedPlanPayload,
    normalizeRevisionResponse,
    normalizeSpaceResponse,
    type DecryptedReviewCommentPayload,
    type EncryptedPlanPayload,
    type SharedSpaceMetadata,
} from "./transport/protocol.ts";
import { normalizeServerUrl } from "./transport/server-url.ts";
import { buildCollaborationUrl, parseCollaborationUrl } from "./transport/urls.ts";

interface SharedRevision {
    planId: string;
    planName: string;
    serverUrl: string;
    spaceId: string;
    revision: number;
    expiresAt?: string;
}

export interface ShareResult extends SharedRevision {
    maintainerUrl: string;
    reviewerUrl?: string;
    existing: boolean;
}

interface CommentMetadata {
    id: string;
    createdAt: string;
    resolved: boolean;
}

export type PullReviewComment = CommentMetadata &
    (({ readable: true } & DecryptedReviewCommentPayload) | { readable: false; error: string });

export interface PulledPlan extends SharedRevision {
    plan: Plan;
    title: string;
    remoteStatus?: SharedSpaceMetadata["status"];
    action: "created" | "updated" | "unchanged";
    comments: PullReviewComment[];
    unreadableCommentCount: number;
}

interface ShareOptions {
    serverUrl?: string;
}

export interface UnsharedPlan {
    planId: string;
    planName: string;
    serverUrl: string;
    spaceId: string;
    alreadyDeleted: boolean;
}

export interface UnshareConfirmation extends UnsharedPlan {
    revision: number;
    status: NonNullable<SharedSpaceMetadata["status"]> | "gone";
}

export interface UnshareOptions extends ShareOptions {
    confirm?: (space: UnshareConfirmation) => boolean | Promise<boolean>;
}

const noRedirect = { redirect: "error" } as const;

export function openPlanSharing(project: Project, plans: PlanStore["plans"] = openPlanStore(project).plans) {
    const shares = sharingState(project.path);

    async function activeShare(plan: Plan, options: ShareOptions = {}): Promise<ActiveShare> {
        const state = await shares.get(plan.id);
        if (state?.phase !== "shared") throw new Error(`Plan ${plan.name} has no saved Shared Space.`);
        checkServer(state.serverUrl, options.serverUrl);
        return state;
    }

    async function share(
        ref: string,
        serverUrl?: string,
        defaultServer?: () => string | undefined | Promise<string | undefined>,
    ): Promise<ShareResult> {
        const { id } = await plans.get(ref);
        return shares.exclusive(id, async () => {
            const plan = await plans.get(id);
            if (plan.archived) throw new Error("Restore the archived Plan before sharing.");
            const stored = await shares.get(id);
            if (stored) checkServer(stored.serverUrl, serverUrl);
            if (stored?.phase === "shared") return shareResult(plan, stored, true);

            const selectedServer = stored?.serverUrl ?? serverUrl ?? (await defaultServer?.());
            if (selectedServer === undefined)
                throw new Error("Choose a Plan Server with --plan-server or planServerUrl.");
            const url = normalizeServerUrl(selectedServer);
            const connection = openPlanServerConnection(url);
            let pending: PendingShare;
            if (stored) {
                pending = stored;
            } else {
                const prepared = await connection.prepareSharedSpace(planPayload(plan));
                pending = {
                    ...prepared,
                    phase: "creating",
                    requestId: randomUUID(),
                    serverUrl: url,
                    bodyHash: digest(plan.body),
                };
                shares.set(id, pending);
            }
            let remote: SharedSpaceMetadata;
            try {
                remote = await connection.replaySharedSpace(pending.createPayload, pending.requestId);
            } catch (error) {
                if (error instanceof SharedSpaceGoneError || apiStatus(error, 400) || apiStatus(error, 413)) {
                    await shares.remove(id);
                }
                throw error;
            }
            const state: ActiveShare = {
                phase: "shared",
                remotePlanId: remote.planId,
                spaceId: remote.spaceId,
                revision: remote.latestRevision,
                serverUrl: pending.serverUrl,
                bodyHash: pending.bodyHash,
                contentKey: pending.contentKey,
                reviewerCapability: pending.reviewerCapability,
                maintainerCapability: pending.maintainerCapability,
                expiresAt: remote.expiresAt,
            };
            shares.set(id, state);
            return shareResult(plan, state);
        });
    }

    async function push(ref: string, options: ShareOptions = {}): Promise<ShareResult> {
        const { id } = await plans.get(ref);
        return shares.exclusive(id, async () => {
            const plan = await plans.get(id);
            if (plan.archived) throw new Error("Restore the archived Plan before pushing.");
            let state = await activeShare(plan, options);
            const payload = planPayload(plan, state.remotePlanId);
            const bodyHash = digest(payload.body);
            const pending = state.pendingPush;
            if (pending) {
                state = await publish(id, state, pending);
                if (pending.bodyHash === bodyHash) return shareResult(plan, state);
            } else if (state.bodyHash === bodyHash) {
                const remote = await remoteSpace(state);
                if (remote.latestRevision !== state.revision) {
                    throw new Error("The Shared Space has a different revision. Pull before pushing again.");
                }
                return shareResult(plan, state, true);
            }
            const payloadCiphertext = await encryptJsonPayload(payload, await importContentKey(state.contentKey));
            const next = await publish(id, state, { payloadCiphertext, bodyHash });
            return shareResult(plan, next);
        });
    }

    async function publish(id: string, state: ActiveShare, pending: PendingPush): Promise<ActiveShare> {
        const expected = state.revision + 1;
        shares.set(id, { ...state, pendingPush: pending });
        let revision;
        try {
            revision = normalizeRevisionResponse(
                await ownerClient(state).appendRevision(state.spaceId, {
                    payloadCiphertext: pending.payloadCiphertext,
                    expectedRevision: expected,
                }),
            );
        } catch (error) {
            if (!apiStatus(error, 409)) {
                if (apiStatus(error, 400) || apiStatus(error, 413)) {
                    shares.set(id, { ...state, pendingPush: undefined });
                }
                throw error;
            }
            const remote = await remoteSpace(state);
            if (remote.latestRevision < expected) {
                shares.set(id, { ...state, pendingPush: undefined });
                throw error;
            }
            revision = await remoteRevision(state, expected);
            if (revision.payloadCiphertext !== pending.payloadCiphertext) {
                shares.set(id, { ...state, pendingPush: undefined });
                throw new Error("The Shared Space has a newer revision. Pull before pushing again.");
            }
        }
        if (
            revision.spaceId !== state.spaceId ||
            revision.revision !== expected ||
            revision.payloadCiphertext !== pending.payloadCiphertext
        ) {
            throw new Error("The Plan Server did not confirm the pushed revision.");
        }
        const next = {
            ...state,
            revision: revision.revision,
            bodyHash: pending.bodyHash,
            pendingPush: undefined,
        };
        shares.set(id, next);
        return next;
    }

    async function pull(ref: string, options: { name?: string } = {}): Promise<PulledPlan> {
        if (ref.includes("://")) return importSharedPlan(ref, options.name);
        if (options.name !== undefined) throw new Error("A destination name requires a maintainer URL.");
        const { id } = await plans.get(ref);
        return shares.exclusive(id, async () => {
            let plan = await plans.get(id);
            const state = await activeShare(plan);
            const remote = await remoteSpace(state);
            if (remote.latestRevision < state.revision) throw new Error("The Plan Server returned an older revision.");
            const { payload, comments } = await readReview(state, remote);
            const bodyHash = digest(payload.body);
            let action: PulledPlan["action"] = "unchanged";
            if (bodyHash !== state.bodyHash && plan.body !== payload.body) {
                if (digest(plan.body) !== state.bodyHash) {
                    throw new Error(
                        "The local Plan and Shared Space both changed. Compare the revisions and reconcile your edits before pulling again.",
                    );
                }
                plan = await plans.write({ id, body: payload.body, expectedHash: digest(plan.body) });
                action = "updated";
            }
            shares.set(id, {
                ...state,
                revision: remote.latestRevision,
                bodyHash,
                expiresAt: remote.expiresAt,
                pendingPush: remote.latestRevision > state.revision ? undefined : state.pendingPush,
            });
            return pullResult(plan, state.serverUrl, remote, payload, comments, action);
        });
    }

    async function importSharedPlan(url: string, name: string | undefined) {
        const link = parseCollaborationUrl(url);
        if (link.role !== MAINTAINER_SCOPE) throw new Error("Pull requires a maintainer URL.");
        return await shares.exclusive(`remote:${link.serverUrl}/${link.spaceId}`, async () => {
            const matches = await shares.find(link.serverUrl, link.spaceId);
            const matchingCredentials = matches.filter(
                (state) => state.maintainerCapability === link.bearerCapability && state.contentKey === link.contentKey,
            );
            if (matches.length && !matchingCredentials.length) {
                throw new Error("The maintainer URL does not match the saved sharing credentials.");
            }
            if (matchingCredentials.length) {
                const [active, archived] = await Promise.all([plans.list(), plans.list(true)]);
                const savedIds = new Set([...active, ...archived].map(({ id }) => id));
                const existing = matchingCredentials.find(({ id }) => savedIds.has(id));
                if (existing) return pull(existing.id);
            }
            const credentials = {
                serverUrl: link.serverUrl,
                spaceId: link.spaceId,
                contentKey: link.contentKey,
                maintainerCapability: link.bearerCapability,
                reviewerCapability: matchingCredentials.find((state) => state.reviewerCapability)?.reviewerCapability,
            };
            const remote = normalizeSpaceResponse(
                await ownerClient(credentials).getSharedSpace(link.spaceId, noRedirect),
            );
            if (
                remote.spaceId !== link.spaceId ||
                matchingCredentials.some((state) => state.remotePlanId !== remote.planId)
            ) {
                throw new Error("The Plan Server returned a different Shared Space.");
            }
            if (matchingCredentials.some((state) => remote.latestRevision < state.revision)) {
                throw new Error("The Plan Server returned an older revision.");
            }
            const state: ActiveShare = {
                ...credentials,
                phase: "shared",
                remotePlanId: remote.planId,
                revision: remote.latestRevision,
                bodyHash: "",
                expiresAt: remote.expiresAt,
            };
            const { payload, comments } = await readReview(state, remote);
            const remoteType = payload.metadata.type;
            const type = remoteType === "epic" || remoteType === "sequence" ? remoteType : "change";
            const plan = await plans.import({ name: name ?? payload.title, body: payload.body, type });
            shares.set(plan.id, { ...state, bodyHash: digest(payload.body) });
            for (const orphan of matchingCredentials) {
                await shares.exclusive(orphan.id, () => shares.remove(orphan.id));
            }
            return pullResult(plan, state.serverUrl, remote, payload, comments, "created");
        });
    }

    async function unshare(ref: string, options: UnshareOptions = {}): Promise<UnsharedPlan> {
        const plan = await plans.get(ref);
        const state = await activeShare(plan, options);
        const remote = await remoteSpaceIfPresent(state);
        if (remote && !remote.status) throw new Error("The Plan Server did not report the Shared Space status.");
        const result: UnsharedPlan = {
            planId: plan.id,
            planName: plan.name,
            serverUrl: state.serverUrl,
            spaceId: state.spaceId,
            alreadyDeleted: remote === undefined,
        };
        const confirmation: UnshareConfirmation = {
            ...result,
            revision: remote?.latestRevision ?? state.revision,
            status: remote?.status ?? "gone",
        };
        if (options.confirm && !(await options.confirm(confirmation))) throw new Error("Unshare canceled.");

        return shares.exclusive(plan.id, async () => {
            const current = await shares.get(plan.id);
            const changed = () =>
                new Error("The Shared Space changed after unshare confirmation. Confirm unshare again.");
            if (
                current?.phase !== "shared" ||
                current.serverUrl !== state.serverUrl ||
                current.spaceId !== state.spaceId ||
                current.remotePlanId !== state.remotePlanId ||
                current.maintainerCapability !== state.maintainerCapability ||
                current.contentKey !== state.contentKey ||
                current.revision !== state.revision
            ) {
                throw changed();
            }
            if (remote?.status) {
                try {
                    await ownerClient(current).deleteSharedSpace(state.spaceId, {
                        planId: remote.planId,
                        latestRevision: remote.latestRevision,
                        status: remote.status,
                    });
                } catch (error) {
                    if (apiStatus(error, 404) || apiStatus(error, 412)) throw changed();
                    throw error;
                }
            } else if (await remoteSpaceIfPresent(current)) {
                throw changed();
            }
            await shares.remove(plan.id);
            return result;
        });
    }

    return { share, push, pull, unshare };
}

type OwnerCredentials = Pick<ActiveShare, "serverUrl" | "maintainerCapability">;

function ownerClient(state: OwnerCredentials) {
    return createCollaborationClient({
        serverUrl: state.serverUrl,
        bearerCapability: state.maintainerCapability,
        fetch: SYSTEM_COLLABORATION_FETCH,
    });
}

function apiStatus<Value>(error: Value, status: number) {
    return error instanceof CollaborationApiError && error.status === status;
}

async function remoteSpace(state: ActiveShare) {
    const remote = normalizeSpaceResponse(await ownerClient(state).getSharedSpace(state.spaceId, noRedirect));
    if (remote.spaceId !== state.spaceId || remote.planId !== state.remotePlanId) {
        throw new Error("The Shared Space no longer matches the saved Plan.");
    }
    return remote;
}

async function remoteSpaceIfPresent(state: ActiveShare) {
    try {
        return await remoteSpace(state);
    } catch (error) {
        if (error instanceof CollaborationApiError && error.status === 404) {
            const payload = error.payload;
            if (payload && typeof payload === "object" && !Array.isArray(payload) && payload.error === "not_found") {
                return undefined;
            }
        }
        throw error;
    }
}

async function remoteRevision(state: ActiveShare, revision: number) {
    const response = normalizeRevisionResponse(
        await ownerClient(state).getRevision(state.spaceId, revision, noRedirect),
    );
    if (response.spaceId !== state.spaceId || response.revision !== revision) {
        throw new Error("The Plan Server returned a different revision.");
    }
    return response;
}

async function readReview(state: ActiveShare, remote: SharedSpaceMetadata) {
    const [revision, rawComments, key] = await Promise.all([
        remoteRevision(state, remote.latestRevision),
        ownerClient(state).listComments(state.spaceId, remote.latestRevision, noRedirect),
        importContentKey(state.contentKey),
    ]);
    const payload = normalizeEncryptedPlanPayload(await decryptJsonPayload(revision.payloadCiphertext, key));
    if (payload.planId !== state.remotePlanId) throw new Error("The decrypted revision belongs to a different Plan.");
    const entries = assertRecord(rawComments, "Comments response").comments;
    if (!Array.isArray(entries)) throw new Error("Expected a list of comments from the Plan Server.");
    const comments = await Promise.all(
        entries.map(async (entry): Promise<PullReviewComment> => {
            const comment = normalizeEncryptedCommentRecord(entry);
            if (comment.spaceId !== state.spaceId || comment.revision !== remote.latestRevision) {
                throw new Error("The Plan Server returned a comment from a different revision.");
            }
            const { id, resolved, createdAt, ciphertext } = comment;
            try {
                const decrypted = normalizeDecryptedReviewCommentPayload(await decryptJsonPayload(ciphertext, key));
                return { ...decrypted, id, resolved, createdAt, readable: true };
            } catch {
                return { id, resolved, createdAt, readable: false, error: "Unable to decrypt or read comment." };
            }
        }),
    );
    return { payload, comments };
}

function checkServer(saved: string, provided?: string) {
    if (provided !== undefined && normalizeServerUrl(provided) !== saved) {
        throw new Error("The requested Plan Server differs from the saved Plan Server.");
    }
}

function planPayload(plan: Plan, planId = plan.id): EncryptedPlanPayload {
    return normalizeEncryptedPlanPayload({
        planId,
        title: plan.name,
        metadata: { type: plan.type, status: plan.state.status },
        body: plan.body,
    });
}

function shareResult(plan: Plan, state: ActiveShare, existing = false): ShareResult {
    const { serverUrl, spaceId, contentKey, reviewerCapability, maintainerCapability, revision, expiresAt } = state;
    return {
        planId: plan.id,
        planName: plan.name,
        serverUrl,
        spaceId,
        revision,
        expiresAt,
        existing,
        maintainerUrl: buildCollaborationUrl({
            serverUrl,
            spaceId,
            contentKey,
            bearerCapability: maintainerCapability,
            role: MAINTAINER_SCOPE,
        }),
        reviewerUrl:
            reviewerCapability === undefined
                ? undefined
                : buildCollaborationUrl({
                      serverUrl,
                      spaceId,
                      contentKey,
                      bearerCapability: reviewerCapability,
                      role: REVIEWER_SCOPE,
                  }),
    };
}

function pullResult(
    plan: Plan,
    serverUrl: string,
    remote: SharedSpaceMetadata,
    payload: EncryptedPlanPayload,
    comments: PullReviewComment[],
    action: PulledPlan["action"],
): PulledPlan {
    return {
        planId: plan.id,
        planName: plan.name,
        plan,
        serverUrl,
        spaceId: remote.spaceId,
        revision: remote.latestRevision,
        title: payload.title,
        remoteStatus: remote.status,
        expiresAt: remote.expiresAt,
        action,
        comments,
        unreadableCommentCount: comments.filter((comment) => !comment.readable).length,
    };
}

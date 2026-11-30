import type { JsonValue } from "@runwield/parsing/jsonc";
import { normalizePlanServerUrl } from "./format.ts";
import {
    createCollaborationClient,
    decryptJsonPayload,
    importContentKey,
    MAINTAINER_SCOPE,
    normalizeDecryptedReviewCommentPayload,
    normalizeEncryptedCommentRecord,
    normalizeEncryptedPlanPayload,
    normalizeRevisionMetadata,
    normalizeSharedSpaceMetadata,
    parseCollaborationUrl,
    redactSecrets,
    SYSTEM_COLLABORATION_FETCH,
    type RevisionMetadata,
    type SharedSpaceMetadata,
} from "./plan-server.ts";
import type { PullReviewComment } from "./sharing.ts";

export interface PlanPullSource {
    serverUrl: string;
    spaceId: string;
    contentKey: string;
    maintainerCapability: string;
    expectedPlanId?: string;
}

export function isMaintainerLinkTarget(target: string): boolean {
    return /^https?:\/\//i.test(target);
}

export function assertPullServerMatches(selectedServer: string, bindingServer: string): void {
    if (selectedServer !== bindingServer) throw new Error("Pull belongs to a different Plan Server.");
}

/** Read link credentials without including the input URL in errors. */
export function parseMaintainerPullLink(maintainerUrl: string, selectedServer?: string): PlanPullSource {
    let parsed;
    try {
        parsed = parseCollaborationUrl(maintainerUrl);
    } catch (error) {
        throw new Error(redactSecrets(error));
    }
    if (parsed.role !== MAINTAINER_SCOPE) {
        throw new Error("wld plans pull requires a maintainer URL, not a reviewer URL.");
    }
    if (selectedServer !== undefined) assertPullServerMatches(normalizePlanServerUrl(selectedServer), parsed.serverUrl);
    return {
        serverUrl: parsed.serverUrl,
        spaceId: parsed.spaceId,
        contentKey: parsed.contentKey,
        maintainerCapability: parsed.bearerCapability,
    };
}

function normalizeSpaceResponse(value: JsonValue | undefined): ReturnType<typeof normalizeSharedSpaceMetadata> {
    if (value && typeof value === "object" && !Array.isArray(value) && "space" in value) {
        return normalizeSpaceResponse(value.space);
    }
    return normalizeSharedSpaceMetadata(value);
}

function normalizeRevisionResponse(value: JsonValue | undefined): ReturnType<typeof normalizeRevisionMetadata> {
    if (value && typeof value === "object" && !Array.isArray(value) && typeof value.revision === "object") {
        return normalizeRevisionResponse(value.revision);
    }
    return normalizeRevisionMetadata(value);
}

function normalizeCommentsResponse(value: JsonValue | undefined) {
    if (Array.isArray(value)) return value.map(normalizeEncryptedCommentRecord);
    if (value && typeof value === "object" && !Array.isArray(value)) {
        const comments = value.comments;
        if (Array.isArray(comments)) return comments.map(normalizeEncryptedCommentRecord);
    }
    throw new Error("Remote comments response must be an array or an object with a comments array.");
}

/** Fetch the exact Shared Space and its latest revision, then decrypt the Plan and comments. */
export async function readSharedPlanRevision(
    source: PlanPullSource,
    requireSelectedServer = false,
    requestedRevision?: number,
) {
    const secrets = [source.contentKey, source.maintainerCapability];
    const client = createCollaborationClient({
        serverUrl: source.serverUrl,
        bearerCapability: source.maintainerCapability,
        fetch: SYSTEM_COLLABORATION_FETCH,
    });
    const readOptions = requireSelectedServer ? ({ redirect: "error" } as const) : undefined;
    let space: SharedSpaceMetadata;
    let revision: RevisionMetadata;
    let comments;
    try {
        space = normalizeSpaceResponse(await client.getSharedSpace(source.spaceId, readOptions));
        if (space.spaceId !== source.spaceId || (source.expectedPlanId && space.planId !== source.expectedPlanId)) {
            throw new Error("Plan Server returned a different Shared Space.");
        }
        const selectedRevision = requestedRevision ?? space.latestRevision;
        revision = normalizeRevisionResponse(await client.getRevision(source.spaceId, selectedRevision, readOptions));
        if (revision.spaceId !== space.spaceId || revision.revision !== selectedRevision) {
            throw new Error("Plan Server returned a different revision.");
        }
        comments = normalizeCommentsResponse(await client.listComments(source.spaceId, revision.revision, readOptions));
        // Older responses omitted the revision but were requested from the revision-specific route.
        if (
            comments.some(
                (comment) =>
                    comment.spaceId !== space.spaceId ||
                    (comment.revision !== undefined && comment.revision !== revision.revision),
            )
        )
            throw new Error("Plan Server returned comments for a different Shared Space or revision.");
    } catch (error) {
        throw new Error(`Unable to fetch remote Shared Space: ${redactSecrets(error, secrets)}`);
    }

    let key;
    let planPayload;
    try {
        key = await importContentKey(source.contentKey);
        planPayload = normalizeEncryptedPlanPayload(await decryptJsonPayload(revision.payloadCiphertext, key));
    } catch (error) {
        throw new Error(`Unable to decrypt remote Plan revision: ${redactSecrets(error, secrets)}`);
    }
    if (planPayload.planId !== space.planId) {
        throw new Error("Remote Plan payload planId does not match Shared Space metadata.");
    }

    const decryptedComments: PullReviewComment[] = [];
    for (const comment of comments) {
        try {
            const payload = normalizeDecryptedReviewCommentPayload(await decryptJsonPayload(comment.ciphertext, key));
            decryptedComments.push({
                id: comment.id,
                createdAt: payload.createdAt || comment.createdAt,
                resolved: comment.resolved,
                readable: true,
                displayName: payload.displayName,
                body: payload.body,
                type: payload.type,
                originalText: payload.originalText,
                ...(payload.anchor ? { anchor: payload.anchor } : {}),
            });
        } catch (error) {
            decryptedComments.push({
                id: comment.id,
                createdAt: comment.createdAt,
                resolved: comment.resolved,
                readable: false,
                error: redactSecrets(error, secrets),
            });
        }
    }
    return { space, revision, planPayload, comments: decryptedComments };
}

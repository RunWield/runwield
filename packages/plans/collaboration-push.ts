/** Publish an encrypted Plan snapshot to its existing Shared Space. */
import type { JsonValue } from "@runwield/parsing/jsonc";
import type { PlanId } from "@runwield/plan-storage-format";
import type { PlanFrontMatter } from "./document.ts";
import { hashPlanBody } from "./format.ts";
import {
    CollaborationApiError,
    createCollaborationClient,
    encryptJsonPayload,
    importContentKey,
    redactSecrets,
    SYSTEM_COLLABORATION_FETCH,
} from "./plan-server.ts";
import { normalizeSpaceResponse, normalizeRevisionResponse } from "./plan-server/protocol.ts";

interface SharedPlanPush {
    serverUrl: string;
    spaceId: string;
    planId: PlanId;
    localRevision: number;
    syncedBodyHash: string;
    contentKey: string;
    maintainerCapability: string;
    reviewerCapability?: string;
    title: string;
    metadata: PlanFrontMatter;
    body: string;
}

function isRevisionConflict(payload: JsonValue | undefined) {
    return payload && typeof payload === "object" && !Array.isArray(payload) && payload.error === "conflict";
}

/** The server refused the append before updating the Shared Space. */
export class PlanServerPushConflictError extends Error {}

export async function prepareSharedPlanPush(intent: SharedPlanPush) {
    const { serverUrl, spaceId, planId, localRevision, syncedBodyHash, body } = intent;
    const secrets = [intent.contentKey, intent.maintainerCapability, intent.reviewerCapability].filter(
        (value) => value !== undefined,
    );
    const client = createCollaborationClient({
        serverUrl,
        bearerCapability: intent.maintainerCapability,
        fetch: SYSTEM_COLLABORATION_FETCH,
    });
    let space;
    try {
        space = normalizeSpaceResponse(await client.getSharedSpace(spaceId, { redirect: "error" }));
    } catch (error) {
        throw new Error(`Unable to fetch remote Shared Space: ${redactSecrets(error, secrets)}`);
    }

    if (space.status === "closed") {
        throw new Error("Remote Shared Space is closed and cannot accept new revisions.");
    }
    if (space.planId !== planId) {
        throw new Error("Remote Shared Space planId does not match the local Plan; refusing to push.");
    }
    if (space.spaceId !== spaceId) {
        throw new Error("Remote Shared Space id does not match the local Plan; refusing to push.");
    }
    if (space.latestRevision > localRevision) {
        throw new Error("Remote Shared Space has a newer revision. Run `wld plans pull` before pushing.");
    }
    if (space.latestRevision < localRevision) {
        throw new Error("Local collaboration revision is newer than the remote Shared Space; refusing to push.");
    }

    const bodyHash = await hashPlanBody(body);
    if (bodyHash === syncedBodyHash) {
        throw new Error(
            "Local Plan body is unchanged from the last pulled/pushed revision; refusing to create a duplicate no-op revision.",
        );
    }

    const { title, metadata } = intent;
    const key = await importContentKey(intent.contentKey);
    const payloadCiphertext = await encryptJsonPayload({ planId, title, metadata, body }, key);

    const expectedRevision = localRevision + 1;
    return {
        bodyHash,
        async append() {
            let appended;
            try {
                appended = normalizeRevisionResponse(
                    await client.appendRevision(spaceId, { payloadCiphertext, expectedRevision }),
                );
            } catch (error) {
                const message = `Unable to append remote revision: ${redactSecrets(error, [...secrets, payloadCiphertext])}`;
                if (error instanceof CollaborationApiError && error.status === 409 && isRevisionConflict(error.payload))
                    throw new PlanServerPushConflictError(message);
                throw new Error(message);
            }
            if (
                appended.spaceId !== spaceId ||
                appended.revision !== expectedRevision ||
                appended.payloadCiphertext !== payloadCiphertext
            ) {
                throw new Error(
                    "Plan Server append response did not match the expected new revision; local metadata was not changed.",
                );
            }
            return appended.revision;
        },
    };
}

export interface PlanPushTargetOptions {
    target: string;
    planServer?: string;
    projectSecrets?: boolean;
}

export type PlanPushIntent =
    | (PlanPushTargetOptions & { planId?: never })
    | { planId: PlanId; target?: never; planServer?: never; projectSecrets?: never };

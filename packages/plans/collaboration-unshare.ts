import type { UnsharePlanConfirmation } from "./sharing.ts";
/** Read and delete a Shared Space using its owner's saved binding. */
import type { PlanId } from "@runwield/plan-storage-format";
import { normalizePlanServerUrl } from "./format.ts";
import {
    CollaborationApiError,
    createCollaborationClient,
    redactSecrets,
    SYSTEM_COLLABORATION_FETCH,
} from "./plan-server.ts";
import { normalizeSpaceResponse, type SharedSpaceMetadata } from "./plan-server/protocol.ts";

interface ConfirmableSharedSpace extends SharedSpaceMetadata {
    status: NonNullable<SharedSpaceMetadata["status"]>;
}

/** The exact credential to remove if it still matches the record present before deletion. */
export interface UnshareSecretRecord {
    path: string;
    key: string;
    digest: string;
}

interface SharedPlanUnshare {
    planId: PlanId;
    serverUrl: string;
    spaceId: string;
    contentKey: string;
    maintainerCapability: string;
    reviewerCapability?: string;
}

function isAmbiguousRemoteError(error: Error): boolean {
    const status = error instanceof CollaborationApiError ? error.status : undefined;
    return (
        (status !== undefined && status >= 500) ||
        /(?:Plan Server error 5\d\d|Network failure|ECONN|ETIMEDOUT|timeout|fetch failed)/i.test(error.message)
    );
}

export function normalizeUnshareServerUrl(value: string): string {
    let normalized: string;
    try {
        normalized = normalizePlanServerUrl(value);
    } catch {
        throw new Error("Invalid Plan Server URL.");
    }
    const url = new URL(normalized);
    if (url.username || url.password) throw new Error("Plan Server URL must not include credentials.");
    return normalized;
}

/** The Plan Server refused to delete the Shared Space because its state changed. */
export class SharedSpaceUnshareConflictError extends Error {}

export function openSharedPlanUnshare({ planId, serverUrl, spaceId, ...credentials }: SharedPlanUnshare) {
    const secrets = [credentials.contentKey, credentials.maintainerCapability, credentials.reviewerCapability].filter(
        (value) => value !== undefined,
    );
    const client = createCollaborationClient({
        serverUrl,
        bearerCapability: credentials.maintainerCapability,
        fetch: SYSTEM_COLLABORATION_FETCH,
    });
    return {
        async inspect(): Promise<ConfirmableSharedSpace | null> {
            let space;
            try {
                space = normalizeSpaceResponse(await client.getSharedSpace(spaceId, { redirect: "error" }));
            } catch (error) {
                if (error instanceof CollaborationApiError && error.status === 404) return null;
                const cause = error instanceof Error ? error : new Error(String(error));
                const message = isAmbiguousRemoteError(cause)
                    ? "Unable to verify remote Shared Space; local collaboration metadata was not changed. Retry when the Plan Server is reachable."
                    : "Unable to fetch remote Shared Space; local collaboration metadata was not changed.";
                throw new Error(`${message} ${redactSecrets(cause, secrets)}`);
            }
            if (space.planId !== planId) {
                throw new Error("Remote Shared Space planId does not match the local Plan; refusing to unshare.");
            }
            if (space.spaceId !== spaceId) {
                throw new Error("Remote Shared Space id does not match the local Plan; refusing to unshare.");
            }
            if (!Number.isSafeInteger(space.latestRevision)) throw new Error("Invalid Shared Space revision.");
            if (!space.status)
                throw new Error("Plan Server did not report the Shared Space status. Upgrade it and retry.");
            return { ...space, status: space.status };
        },
        async remove(space: ConfirmableSharedSpace): Promise<"removed" | "already-deleted"> {
            try {
                await client.deleteSharedSpace(spaceId, {
                    planId,
                    latestRevision: space.latestRevision,
                    status: space.status,
                });
                return "removed";
            } catch (error) {
                if (error instanceof CollaborationApiError) {
                    if (error.status === 404) return "already-deleted";
                    if (error.status === 412) throw new SharedSpaceUnshareConflictError();
                }
                const cause = error instanceof Error ? error : new Error(String(error));
                const message = isAmbiguousRemoteError(cause)
                    ? "Remote delete result is ambiguous; local collaboration metadata was not changed. Retry or verify before cleanup."
                    : "Unable to delete remote Shared Space; local collaboration metadata was not changed.";
                throw new Error(`${message} ${redactSecrets(cause, secrets)}`);
            }
        },
    };
}

export interface PlanUnshareTargetOptions {
    target: string;
    planServer?: string;
    projectSecrets?: boolean;
    force?: boolean;
    confirmation?: string;
}

export type PlanUnshareIntent =
    | (PlanUnshareTargetOptions & { planId?: never; approved?: never })
    | {
          planId: PlanId;
          target?: never;
          confirmation?: string;
          approved?: UnsharePlanConfirmation;
          force?: never;
          planServer?: string;
          projectSecrets?: boolean;
      };

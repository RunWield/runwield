import type { JsonValue } from "@runwield/parsing/jsonc";
import { createHash } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDir, openNativeFileLock, syncParentDirectory, writeJsonAtomically } from "@runwield/resources/fs";
import {
    assertNonEmptyString,
    assertPositiveInteger,
    assertRecord,
    normalizeAppendRevisionPayload,
    normalizeCreateSharedSpacePayload,
    type CreateSharedSpacePayload,
} from "./transport/protocol.ts";
import { normalizeServerUrl } from "./transport/server-url.ts";

interface ShareCredentials {
    serverUrl: string;
    contentKey: string;
    maintainerCapability: string;
    reviewerCapability?: string;
    bodyHash: string;
}

export interface PendingShare extends ShareCredentials {
    phase: "creating";
    requestId: string;
    createPayload: CreateSharedSpacePayload;
}

export interface PendingPush {
    payloadCiphertext: string;
    bodyHash: string;
}

export interface ActiveShare extends ShareCredentials {
    phase: "shared";
    remotePlanId: string;
    spaceId: string;
    revision: number;
    pendingPush?: PendingPush;
    expiresAt?: string;
}

type ShareState = PendingShare | ActiveShare;

export function digest(value: string) {
    return createHash("sha256").update(value).digest("hex");
}

function isMissingFile(error: Error) {
    return "code" in error && error.code === "ENOENT";
}

export function sharingState(projectPath: string) {
    const directory = join(projectPath, "plan-server");
    const file = (id: string) => join(directory, `${digest(id)}.json`);
    async function read(path: string) {
        let contents: string;
        try {
            contents = await readFile(path, "utf8");
        } catch (error) {
            if (error instanceof Error && isMissingFile(error)) return undefined;
            throw error;
        }
        try {
            return parseState(JSON.parse(contents));
        } catch {
            // A parser error can quote the credentials it was trying to read.
            throw new Error(
                `Invalid Plan sharing state in ${path}. Restore this file from a backup before sharing again.`,
            );
        }
    }
    return {
        get: (id: string) => read(file(id)),
        set: (id: string, state: ShareState) => writeJsonAtomically(file(id), { ...state, id }),
        async remove(id: string) {
            const path = file(id);
            await rm(path, { force: true });
            syncParentDirectory(path);
        },
        async find(serverUrl: string, spaceId: string) {
            ensurePrivateDir(directory);
            const matches: (ActiveShare & { id: string })[] = [];
            for (const name of await readdir(directory)) {
                if (!name.endsWith(".json")) continue;
                const entry = await read(join(directory, name));
                if (entry?.phase === "shared" && entry.serverUrl === serverUrl && entry.spaceId === spaceId) {
                    matches.push(entry);
                }
            }
            return matches;
        },
        async exclusive<Result>(id: string, run: () => Promise<Result>) {
            ensurePrivateDir(directory);
            const lock = openNativeFileLock(join(directory, `${digest(id)}.lock`));
            try {
                await lock.lock(true);
                return await run();
            } finally {
                lock.close();
            }
        },
    };
}

function parseState(value: JsonValue) {
    const raw = assertRecord(value, "Plan sharing state");
    const fields = {
        id: assertNonEmptyString(raw.id, "id"),
        serverUrl: normalizeServerUrl(assertNonEmptyString(raw.serverUrl, "serverUrl")),
        contentKey: assertNonEmptyString(raw.contentKey, "contentKey"),
        maintainerCapability: assertNonEmptyString(raw.maintainerCapability, "maintainerCapability"),
        reviewerCapability:
            raw.reviewerCapability === undefined
                ? undefined
                : assertNonEmptyString(raw.reviewerCapability, "reviewerCapability"),
        bodyHash: assertNonEmptyString(raw.bodyHash, "bodyHash"),
    };

    if (raw.phase === "creating") {
        const pending: PendingShare = {
            ...fields,
            phase: raw.phase,
            requestId: assertNonEmptyString(raw.requestId, "requestId"),
            createPayload: normalizeCreateSharedSpacePayload(raw.createPayload),
        };
        return { ...pending, id: fields.id };
    }
    if (raw.phase !== "shared") throw new Error("Invalid Plan sharing state.");
    const push = raw.pendingPush === undefined ? undefined : assertRecord(raw.pendingPush, "Pending push");
    const active: ActiveShare = {
        ...fields,
        phase: raw.phase,
        spaceId: assertNonEmptyString(raw.spaceId, "spaceId"),
        remotePlanId: assertNonEmptyString(raw.remotePlanId, "remotePlanId"),
        revision: assertPositiveInteger(raw.revision, "revision"),
        expiresAt: raw.expiresAt === undefined ? undefined : assertNonEmptyString(raw.expiresAt, "expiresAt"),
        pendingPush: push && {
            payloadCiphertext: normalizeAppendRevisionPayload(push).payloadCiphertext,
            bodyHash: assertNonEmptyString(push.bodyHash, "bodyHash"),
        },
    };
    return { ...active, id: fields.id };
}

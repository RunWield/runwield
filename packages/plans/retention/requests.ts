import type { RetentionKind } from "./policy.ts";
import { projects } from "@runwield/projects";
import { readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertManagedRuntimePath } from "@runwield/project-runtime/owned-paths";
import { checkedProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { ensurePrivateDir, openNativeFileLock, writeJsonAtomically } from "@runwield/resources/fs";
import { hasRetainedCheckoutSource } from "../retained-checkout.ts";
import type { WorkRecordMnemotecaPort } from "../work-record-mnemoteca.ts";
import { confirmRetention } from "./operations.ts";

export interface ApprovedPrune {
    token: string;
    label: string;
}
interface PruneRequest {
    binding: string;
    approved: ApprovedPrune[];
}
function isPruneToken(token: string) {
    return typeof token === "string" && /^[0-9a-f]{64}$/.test(token);
}

function admitRequest(binding: string, approved: readonly ApprovedPrune[]): PruneRequest {
    if (Array.isArray(approved)) {
        const entries = Array.from(approved, (item: ApprovedPrune) => ({ token: item?.token, label: item?.label }));
        if (entries.every(({ token, label }) => isPruneToken(token) && typeof label === "string")) {
            return { binding, approved: entries };
        }
    }
    throw new Error("Invalid prune approval token or label.");
}

async function requestLocation(cwd: string, kind: RetentionKind) {
    const retained = hasRetainedCheckoutSource(cwd);
    const inspected = projects.checkout.inspect(cwd);
    if (inspected.kind !== "existing") return;
    const identity = inspected.identity;
    const runtime = await checkedProjectRuntimeLayout(cwd);
    const path = join(
        runtime.selected.transitionJournalsDir,
        retained ? `prune-retained-${kind}.json` : `prune-${kind}.json`,
    );
    await assertManagedRuntimePath(path, identity.executionAccountHome);
    return {
        path,
        binding: JSON.stringify([
            identity.projectId,
            identity.repositoryId,
            identity.checkoutId,
            identity.personalOwner,
        ]),
    };
}
async function readRequest(location: { path: string; binding: string }): Promise<PruneRequest | undefined> {
    const bytes = await readFile(location.path, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
    });
    if (bytes === undefined) return;
    const request: PruneRequest = JSON.parse(bytes);
    if (
        request?.binding !== location.binding ||
        !Array.isArray(request.approved) ||
        request.approved.some((item) => typeof item?.label !== "string")
    )
        throw new Error("Prune request belongs to another checkout or is damaged.");
    // Older versions could save invalid tokens. Keep their labels for reporting without
    // letting those tokens select an effect receipt or reach a storage operation.
    return {
        binding: request.binding,
        approved: request.approved.map(({ token, label }) => ({
            token: isPruneToken(token) ? token : "",
            label,
        })),
    };
}
export async function pendingPruneRequest(cwd: string, kind: RetentionKind) {
    const location = await requestLocation(cwd, kind);
    const request = location ? await readRequest(location) : undefined;
    return request?.approved.length ? request.approved : undefined;
}

/** Save the full confirmation before the first effect. Replay can only narrow the remaining set. */
export async function confirmPruneRequest(
    cwd: string,
    kind: RetentionKind,
    approved: readonly ApprovedPrune[],
    mnemotecaPort?: WorkRecordMnemotecaPort,
) {
    const location = await requestLocation(cwd, kind);
    const apply = async (request: PruneRequest) => {
        const deleted: string[] = [],
            skipped: string[] = [];
        while (request.approved.length) {
            const [item] = request.approved;
            const changed = isPruneToken(item.token) && (await confirmRetention(cwd, kind, item.token, mnemotecaPort));

            (changed ? deleted : skipped).push(item.label);
            request.approved.shift();
            if (location && request.approved.length) writeJsonAtomically(location.path, request);
        }
        if (location) {
            await unlink(location.path);
        }
        return { deleted, skipped };
    };
    if (!location) return await apply(admitRequest("", approved));

    ensurePrivateDir(dirname(location.path));
    const lockPath = location.path + ".lock";
    const inspected = projects.checkout.inspect(cwd);
    if (inspected.kind !== "existing") throw new Error("Missing Project binding before prune confirmation.");
    await assertManagedRuntimePath(lockPath, inspected.identity.executionAccountHome);

    const lock = openNativeFileLock(lockPath);
    try {
        await lock.lock(true);

        const retained = await readRequest(location);

        if (retained?.approved.length) return await apply(retained);
        const request = admitRequest(location.binding, approved);
        if (!request.approved.length) {
            return retained ? await apply(retained) : { deleted: [], skipped: [] };
        }
        writeJsonAtomically(location.path, request);
        return await apply(request);
    } finally {
        lock.close();
    }
}

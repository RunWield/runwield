import type { RetentionKind } from "./policy.ts";

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertContainedPath, ensurePrivateDir, writeJsonAtomically } from "@runwield/resources/fs";
import { workRecordOwnerLayout } from "../work-record-files.ts";

export interface PruneCopy {
    repositoryId: string;
    path: string;
    digest: string;
    sourcePath?: string;
}

interface PruneEffect {
    projectId: string;
    owner: string;
    repositoryId: string;
    kind: RetentionKind;
    token: string;
    identity: string;
    copies: PruneCopy[];
    completed: boolean;
}
export function pruneEffect(kind: RetentionKind, token: string) {
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid confirmed prune identity.");
    const layout = workRecordOwnerLayout()!;
    const binding = {
        projectId: layout.identity.projectId,
        owner: layout.identity.personalOwner.identity,
        repositoryId: layout.identity.repositoryId,
        kind,
        token,
    };
    const path = join(layout.root, "internal", "retention", kind, token + ".json");
    return {
        async read(): Promise<PruneEffect | undefined> {
            await assertContainedPath(layout.identity.executionAccountHome, path);
            const bytes = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") throw error;
            });
            if (bytes === undefined) return;
            const value: PruneEffect = JSON.parse(bytes);
            if (
                value.projectId !== binding.projectId ||
                value.owner !== binding.owner ||
                value.repositoryId !== binding.repositoryId ||
                value.kind !== kind ||
                value.token !== token ||
                typeof value.identity !== "string" ||
                !Array.isArray(value.copies) ||
                typeof value.completed !== "boolean"
            )
                throw new Error("Prune recovery evidence belongs to another approval.");
            return value;
        },
        async write(identity: string, copies: PruneCopy[], completed: boolean) {
            await assertContainedPath(layout.identity.executionAccountHome, path);
            ensurePrivateDir(dirname(path));
            writeJsonAtomically(path, { ...binding, identity, copies, completed });
        },
    };
}

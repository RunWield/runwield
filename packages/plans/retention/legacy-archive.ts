import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { projects, type ProjectIdentity } from "@runwield/projects";
import { assertContainedPath, ContainedPathError, readContainedFileBytes } from "@runwield/resources/fs";
import { getArchivedPlansDir, projectRelativePath } from "../project-plan-catalog.ts";
import { executionWorktreePathExists } from "@runwield/project-runtime/retained-worktrees";
import { checkoutPlanDocuments } from "../checkout-plan-documents.ts";
import { readCheckoutPlan } from "../checkout-plan-read.ts";
import { readImportedExecutionPlanSnapshot } from "../execution-git-snapshot.ts";
import { inspectControllerDocumentWorktrees, type ControllerDocumentWorktree } from "../workflow-controller.ts";
import { EPIC_ARTIFACT_FILE_NAMES, parsePlanFrontMatter } from "../format.ts";

export type ArchivedPlanUnit = {
    name: string;
    planId: string | undefined;
    archivedAt: string | null | undefined;
    paths: string[];
    token?: string;
    protected?: boolean;
};

export const LEGACY_STAGE_PREFIX = ".wld-retention-stage-";

export interface ArchivedFile {
    name: string;
    identity: string;
    digest: string;
}

export interface LegacyArchiveUnit extends ArchivedPlanUnit {
    parent?: ArchivedFile;
    children: ArchivedFile[];
}

export interface LegacyArchivePins {
    plans: ReadonlySet<string>;
    names: ReadonlySet<string>;
}

export function legacyArchiveBinding(project: ProjectIdentity): string {
    return JSON.stringify([project.projectId, project.repositoryId, project.checkoutId, project.personalOwner]);
}

export function legacyArchiveToken(
    binding: string,
    name: string,
    parent: ArchivedFile,
    children: ArchivedFile[],
): string {
    return digest(JSON.stringify(["legacy-archive-v2", binding, name, parent, children]));
}

function digest(bytes: Buffer | string): string {
    return createHash("sha256").update(bytes).digest("hex");
}

export function ifMissing(error: NodeJS.ErrnoException) {
    if (error.code !== "ENOENT") throw error;
}

export function isLegacyArchiveComponent(name: string) {
    return typeof name === "string" && Boolean(name) && name !== "." && name !== ".." && !/[:/\\\0]/.test(name);
}

export async function archiveEntries(path: string) {
    return await readdir(path, { withFileTypes: true }).catch(ifMissing);
}

export async function readArchiveFile(root: string, path: string, name: string) {
    const before = await lstat(path, { bigint: true }).catch(ifMissing);
    if (!before?.isFile()) return;
    const bytes = await readContainedFileBytes(root, path).catch(ifMissing);
    const after = await lstat(path, { bigint: true }).catch(ifMissing);
    if (
        !bytes ||
        !after?.isFile() ||
        before.ctimeNs !== after.ctimeNs ||
        before.ino !== after.ino ||
        before.dev !== after.dev
    )
        return;
    return {
        file: { name, identity: [after.dev, after.ino, after.birthtimeNs].join("/"), digest: digest(bytes) },
        bytes,
    };
}

export async function collectLegacyArchivedPlanUnits(
    cwd: string,
    pins: LegacyArchivePins,
    execution: readonly ControllerDocumentWorktree[] = [],
): Promise<LegacyArchiveUnit[]> {
    cwd = await realpath(cwd);
    const project = projects.checkout.inspect(cwd);
    if (project.kind !== "existing") throw new Error("Retained archive preview requires an admitted checkout.");
    const root = getArchivedPlansDir(cwd);
    await assertContainedPath(cwd, root);
    const entries = await archiveEntries(root);
    if (!entries?.length) return [];
    const activeParents = new Set(
        (await checkoutPlanDocuments.open(cwd).listSaved()).flatMap(({ name, attrs }) => [
            ...(name.includes("/") ? [name.split("/")[0]] : []),
            ...(attrs.parentPlan ? [attrs.parentPlan] : []),
        ]),
    );
    const primary = projects.checkout.primaryRoot(cwd);
    const checked = await inspectControllerDocumentWorktrees(primary, execution);
    const executionParents = await Promise.all(checked.map((entry) => readExecutionParent(primary, entry)));
    for (const parent of executionParents) if (parent) activeParents.add(parent);
    const parentMayBeUnknown = executionParents.includes(undefined);
    const parents = new Map(
        entries
            .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
            .map(({ name }) => [name.slice(0, -3), { name, path: join(root, name) }]),
    );
    const names = new Set([
        ...parents.keys(),
        ...entries
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith(LEGACY_STAGE_PREFIX))
            .map(({ name }) => name),
    ]);
    const units: LegacyArchiveUnit[] = [];
    for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
        if (!isLegacyArchiveComponent(name)) continue;
        const parentFile = parents.get(name);
        const childDir = join(root, name);
        let blocked =
            parentMayBeUnknown ||
            activeParents.has(name) ||
            [...pins.names].some((pinned) => pinned === name || pinned.startsWith(name + "/"));
        const paths: string[] = [];
        const children: ArchivedFile[] = [];
        const parent = parentFile && (await readArchiveFile(cwd, parentFile.path, parentFile.name));
        const parentMetadata = parent && archiveMetadata(parent.bytes);
        if (parent && parentFile) paths.push(projectRelativePath(cwd, parentFile.path));
        if (
            !parentMetadata ||
            (parentMetadata.planId &&
                (pins.plans.has(parentMetadata.planId) || activeParents.has(parentMetadata.planId)))
        )
            blocked = true;
        try {
            await assertContainedPath(cwd, childDir);
            const directory = await lstat(childDir).catch(ifMissing);
            if (directory && !directory.isDirectory()) blocked = true;
            for (const entry of directory?.isDirectory() ? ((await archiveEntries(childDir)) ?? []) : []) {
                if (!entry.isFile() || !entry.name.endsWith(".md") || !isLegacyArchiveComponent(entry.name)) {
                    blocked = true;
                    continue;
                }
                const path = join(childDir, entry.name);
                paths.push(projectRelativePath(cwd, path));
                const child = await readArchiveFile(cwd, path, entry.name);
                if (!child) {
                    blocked = true;
                    continue;
                }
                children.push(child.file);
                if (EPIC_ARTIFACT_FILE_NAMES.some((artifact) => artifact === entry.name)) continue;
                const metadata = archiveMetadata(child.bytes);
                if (
                    !metadata ||
                    (metadata.planId && pins.plans.has(metadata.planId)) ||
                    pins.names.has(name + "/" + entry.name.slice(0, -3))
                )
                    blocked = true;
            }
        } catch (error) {
            if (!(error instanceof ContainedPathError)) throw error;
            blocked = true;
        }
        children.sort((a, b) => a.name.localeCompare(b.name));
        units.push({
            name,
            planId: parentMetadata?.planId,
            archivedAt: parentMetadata?.archivedAt,
            paths: paths.sort((a, b) => a.localeCompare(b)),
            parent: parent?.file,
            children,
            protected: blocked,
            token:
                parent && !blocked
                    ? legacyArchiveToken(legacyArchiveBinding(project.identity), name, parent.file, children)
                    : undefined,
        });
    }
    return units;
}

/** Null means a checked standalone Plan. Undefined means the relationship could not be verified. */
async function readExecutionParent(primary: string, entry: ControllerDocumentWorktree) {
    if (entry.documentUnavailable) {
        if (await executionWorktreePathExists(entry.path)) return;
        const snapshot = await readImportedExecutionPlanSnapshot(primary, entry);
        return snapshot ? snapshot.attrs.parentPlan || null : undefined;
    }
    const active = await readCheckoutPlan(entry.path, entry.planName);
    const saved =
        active.kind === "not_found" ? await readCheckoutPlan(entry.path, `archived/${entry.planName}`) : active;
    if (saved.kind === "loaded" && saved.hasFrontMatter && (!entry.planId || entry.planId === saved.attrs.planId)) {
        return saved.attrs.parentPlan || null;
    }
}

function archiveMetadata(bytes: Buffer) {
    try {
        return parsePlanFrontMatter(bytes.toString("utf8")).attrs;
    } catch {
        return undefined;
    }
}

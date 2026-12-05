import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { checkedProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { assertManagedRuntimePath } from "@runwield/project-runtime/owned-paths";
import { projects } from "@runwield/projects";
import {
    assertContainedPath,
    ensurePrivateDir,
    moveContainedFile,
    removeContainedCopy,
    syncParentDirectory,
    writeJsonAtomically,
} from "@runwield/resources/fs";
import { getArchivedPlansDir } from "../project-plan-catalog.ts";
import {
    archiveEntries,
    ifMissing,
    isLegacyArchiveComponent,
    LEGACY_STAGE_PREFIX,
    legacyArchiveBinding,
    legacyArchiveToken,
    readArchiveFile,
    type ArchivedFile,
    type LegacyArchiveUnit,
} from "./legacy-archive.ts";

interface LegacyPruneFamily {
    binding: string;
    token: string;
    stage: string;
    name: string;
    parent: ArchivedFile;
    children: ArchivedFile[];
}

interface LegacyPruneReservation extends LegacyPruneFamily {
    phase: "reserved";
    archiveIdentity: string;
}

interface LegacyPruneJournal extends LegacyPruneFamily {
    stageIdentity: string;
    phase: "staging" | "rolled_back" | "committed" | "done";
    childDirectoryIdentity?: string;
    preserved?: boolean;
    deleted?: boolean;
}

const directoryIdentityPattern = /^[0-9]+\/[0-9]+\/[0-9]+$/;
const reservationSuffix = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Open and settle one approved legacy family inside the caller's catalog lock. */
export async function openLegacyArchivePrune(cwd: string, token: string) {
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid confirmed prune identity.");
    const project = projects.checkout.inspect(cwd);
    if (project.kind !== "existing") throw new Error("Retained archive prune requires an admitted checkout.");
    const binding = legacyArchiveBinding(project.identity);
    const runtime = await checkedProjectRuntimeLayout(cwd);
    const runtimeDirectory = join(runtime.selected.transitionJournalsDir, "retained-archive-prune", token);
    const home = project.identity.executionAccountHome;
    await assertManagedRuntimePath(join(runtimeDirectory, "family.json"), home);
    const directory = join(await realpath(home), relative(home, runtimeDirectory));
    const path = join(directory, "family.json");
    cwd = await realpath(cwd);
    const root = getArchivedPlansDir(cwd);

    async function readJournal(): Promise<LegacyPruneReservation | LegacyPruneJournal | undefined> {
        const bytes = await readFile(path, "utf8").catch(ifMissing);
        if (bytes === undefined) return;
        const journal: LegacyPruneReservation | LegacyPruneJournal = JSON.parse(bytes);
        if (
            journal.binding !== binding ||
            journal.token !== token ||
            !isLegacyArchiveComponent(journal.stage) ||
            !journal.stage.startsWith(LEGACY_STAGE_PREFIX) ||
            !["reserved", "staging", "rolled_back", "committed", "done"].includes(journal.phase) ||
            (journal.phase === "reserved"
                ? !reservationSuffix.test(journal.stage.slice(LEGACY_STAGE_PREFIX.length)) ||
                  !directoryIdentityPattern.test(journal.archiveIdentity)
                : !directoryIdentityPattern.test(journal.stageIdentity)) ||
            (journal.phase === "done" && typeof journal.deleted !== "boolean") ||
            !isLegacyArchiveComponent(journal.name) ||
            journal.parent?.name !== journal.name + ".md" ||
            !Array.isArray(journal.children) ||
            journal.children.some(({ name }) => !isLegacyArchiveComponent(name) || !name.endsWith(".md")) ||
            legacyArchiveToken(binding, journal.name, journal.parent, journal.children) !== token
        )
            throw new Error("Retained archive prune journal does not match this approval.");
        return journal;
    }

    async function directoryIdentity(stage: string) {
        const info = await lstat(stage, { bigint: true }).catch(ifMissing);
        return info?.isDirectory() ? [info.dev, info.ino, info.birthtimeNs].join("/") : undefined;
    }

    function files(journal: LegacyPruneJournal) {
        return [journal.parent, ...journal.children].map((file, index) => ({
            file,
            index,
            original: index === 0 ? join(root, file.name) : join(root, journal.name, file.name),
            staged: join(root, journal.stage, String(index)),
        }));
    }

    async function matches(path: string, expected: ArchivedFile) {
        const actual = (await readArchiveFile(cwd, path, expected.name))?.file;
        return actual?.identity === expected.identity && actual.digest === expected.digest;
    }

    async function removeEmptyStage(stage: string) {
        await rmdir(stage).catch((error: NodeJS.ErrnoException) => {
            if (!["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(error.code ?? "")) throw error;
        });
        syncParentDirectory(stage);
    }

    async function clearJournal() {
        await unlink(path);
        syncParentDirectory(path);
    }

    async function recover(journal: LegacyPruneReservation | LegacyPruneJournal): Promise<boolean | undefined> {
        const stage = join(root, journal.stage);
        if (journal.phase === "reserved") {
            // No archive member moves until the stage identity is durable. Only retire the exact
            // reserved empty directory under the original archive root.
            await assertContainedPath(cwd, root);
            if ((await directoryIdentity(root)) === journal.archiveIdentity && (await directoryIdentity(stage))) {
                await assertContainedPath(cwd, stage);
                await removeEmptyStage(stage);
            }
            await clearJournal();
            return undefined;
        }
        await assertContainedPath(cwd, stage);
        const identity = await directoryIdentity(stage);
        const finished = journal.phase === "rolled_back" || journal.phase === "done";
        if (identity !== journal.stageIdentity && !(finished && identity === undefined))
            throw new Error(`Retained archive staging moved or changed at ${stage}.`);
        if (finished) {
            if (identity !== undefined) await removeEmptyStage(stage);
            if (journal.phase === "done") return journal.deleted;
            await clearJournal();
            return undefined;
        }

        const recovery = join(root, ".wld-recovered-archive-" + journal.stage.slice(LEGACY_STAGE_PREFIX.length));
        async function preserve(staged: string, name: string, original?: string) {
            await assertContainedPath(cwd, recovery);
            await mkdir(recovery, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "EEXIST") throw error;
            });
            const saved = join(recovery, name);
            await moveContainedFile(cwd, staged, cwd, saved);
            console.warn(`Retained archive recovery preserved ${original ?? staged} at ${saved}.`);
        }

        function recordConflict() {
            if (journal.phase === "committed" && !journal.preserved) {
                journal.preserved = true;
                writeJsonAtomically(path, journal);
            }
        }

        const familyDir = join(root, journal.name);
        for (const { file, index, original, staged } of files(journal)) {
            await assertContainedPath(cwd, staged);
            const stagedFile = await lstat(staged).catch(ifMissing);
            if (journal.phase === "committed") {
                const copyReceipt = join(directory, `file-${index}.json`);
                await assertContainedPath(directory, copyReceipt);
                if ((stagedFile && (await matches(staged, file))) || (await lstat(copyReceipt).catch(ifMissing))) {
                    let retained = false;
                    try {
                        retained = Boolean(
                            await removeContainedCopy(
                                stage,
                                staged,
                                file.digest,
                                copyReceipt,
                                undefined,
                                file.identity,
                            ),
                        );
                    } catch (error) {
                        // Cleanup can race a write through an existing editor handle. Preserve changed
                        // bytes below. Keep the batch pending if the interrupted effect is ambiguous.
                        if (!(await lstat(staged).catch(ifMissing)) || (await matches(staged, file))) throw error;
                    }
                    if (retained) recordConflict();
                }
            }
            if (!(await lstat(staged).catch(ifMissing))) continue;
            recordConflict();
            if (index && (await directoryIdentity(familyDir)) !== journal.childDirectoryIdentity) {
                await preserve(staged, `member-${index}.md`, original);
                continue;
            }
            try {
                await assertContainedPath(cwd, dirname(original));
                await moveContainedFile(cwd, staged, cwd, original);
                if (journal.phase === "committed")
                    console.warn(`Retained archive recovery restored newer bytes at ${original}.`);
            } catch (error) {
                const destination = await lstat(original).catch(ifMissing);
                const parent = await lstat(dirname(original)).catch(ifMissing);
                if (!destination && parent?.isDirectory()) throw error;
                // An editor can recreate the original name or move its parent directory during staging.
                await preserve(staged, `member-${index}.md`, original);
            }
        }
        if (
            journal.phase === "committed" &&
            journal.childDirectoryIdentity &&
            (await directoryIdentity(familyDir)) === journal.childDirectoryIdentity
        ) {
            await assertContainedPath(cwd, dirname(familyDir));
            await rmdir(familyDir).catch((error: NodeJS.ErrnoException) => {
                if (!["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(error.code ?? "")) throw error;
            });
            syncParentDirectory(familyDir);
        }

        const finishedJournal: LegacyPruneJournal =
            journal.phase === "staging"
                ? { ...journal, phase: "rolled_back" }
                : { ...journal, phase: "done", deleted: !journal.preserved };
        writeJsonAtomically(path, finishedJournal);
        return await recover(finishedJournal);
    }

    return {
        async recover() {
            const journal = await readJournal();
            return journal ? await recover(journal) : undefined;
        },
        async prune(unit: LegacyArchiveUnit) {
            if (!unit.parent || unit.token !== token || unit.protected) return false;
            await assertContainedPath(cwd, root);
            // Reserve the exact private name before creating it on the archive filesystem.
            const stageName = LEGACY_STAGE_PREFIX + randomUUID();
            const stage = join(root, stageName);
            const archiveIdentity = await directoryIdentity(root);
            if (!archiveIdentity) return false;
            if (await lstat(stage).catch(ifMissing)) throw new Error("The reserved archive stage already exists.");
            const family: LegacyPruneFamily = {
                binding,
                token,
                stage: stageName,
                name: unit.name,
                parent: unit.parent,
                children: unit.children,
            };
            const reservation: LegacyPruneReservation = { ...family, phase: "reserved", archiveIdentity };
            ensurePrivateDir(directory);
            writeJsonAtomically(path, reservation);
            if ((await directoryIdentity(root)) !== archiveIdentity)
                throw new Error("The archive directory changed during prune preparation.");
            await mkdir(stage, { mode: 0o700 });
            syncParentDirectory(stage);
            const stageIdentity = await directoryIdentity(stage);
            if (!stageIdentity) throw new Error("Could not verify private archive staging.");
            const journal: LegacyPruneJournal = {
                ...family,
                stageIdentity,
                childDirectoryIdentity: await directoryIdentity(join(root, unit.name)),
                phase: "staging",
            };
            writeJsonAtomically(path, journal);
            const members = files(journal);
            let verified = true;
            try {
                for (const { file, original, staged } of members) {
                    await assertContainedPath(cwd, original);
                    if (!(await matches(original, file))) {
                        verified = false;
                        break;
                    }
                    await assertContainedPath(cwd, stage);
                    if ((await directoryIdentity(stage)) !== stageIdentity)
                        throw new Error(`Retained archive staging moved or changed at ${stage}.`);
                    await moveContainedFile(cwd, original, cwd, staged);
                    syncParentDirectory(original);
                    syncParentDirectory(staged);
                }
                const familyDir = join(root, journal.name);
                await assertContainedPath(cwd, familyDir);
                if (
                    (await directoryIdentity(familyDir)) !== journal.childDirectoryIdentity ||
                    (await archiveEntries(familyDir))?.length
                )
                    verified = false;
                for (const { file, staged } of members) if (!(await matches(staged, file))) verified = false;
                if (await lstat(members[0].original).catch(ifMissing)) verified = false;
            } catch (error) {
                await recover(journal);
                throw error;
            }
            if (!verified) {
                await recover(journal);
                return false;
            }
            const committed: LegacyPruneJournal = { ...journal, phase: "committed" };
            writeJsonAtomically(path, committed);
            return Boolean(await recover(committed));
        },
    };
}

import { withWorktreeRegistryLockAtPath } from "@runwield/project-runtime/test-fixtures";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import {
    enterProjectRuntime,
    inspectProjectRuntimeReadAccess,
    resolveProjectRuntimeLayout,
} from "@runwield/project-runtime/layout";
import { spawnSync } from "node:child_process";
import { runtimeSourceArgs } from "../../testing/runtime-source-args.ts";
import { openNativeFileLock } from "../native-file-lock.ts";
import { getRunWieldRuntimeDir } from "@runwield/project-runtime/legacy-paths";

interface TransferCheckpointFile {
    digest: string;
    publishedDigest?: string;
}
interface TransferCheckpoint {
    phase: string;
    files: TransferCheckpointFile[];
}

const [command, root, boundary] = process.argv.slice(2);
if (command === "hold-registry") {
    const path = join(getRunWieldRuntimeDir(root), "internal", "worktrees.lock");
    await withWorktreeRegistryLockAtPath(path, async () => {
        console.log("held");
        setInterval(() => {}, 1000);
        await new Promise(() => {});
    });
} else if (command === "hold") {
    const path = join(getRunWieldRuntimeDir(root), "internal", boundary);
    await fs.mkdir(dirname(path), { recursive: true });
    const lock = openNativeFileLock(path);
    lock.lockSync(true);
    console.log("held");
    setInterval(() => {}, 1000);
    await new Promise(() => {});
} else if (command === "check-migration-lock") {
    const lock = openNativeFileLock(boundary, false);
    try {
        console.log(lock.tryLockSync(true) ? "migration lock was available" : "migration lock was held");
    } finally {
        lock.close();
    }
} else if (command === "detach-on-registry-lock-contention") {
    const { primary } = resolveProjectRuntimeLayout(root);
    const lock = openNativeFileLock(primary.worktreeRegistryLockPath);
    lock.lockSync(true);
    const schedule = globalThis.setTimeout;
    let removed = false;
    Object.defineProperty(globalThis, "setTimeout", {
        value: (...args: Parameters<typeof setTimeout>) => {
            // The native lock polls every 10 ms. Finish cleanup on the first poll.
            if (args[1] === 10 && !removed) {
                removed = true;
                try {
                    console.log(existsSync(primary.layoutMigrationJournalPath) ? "journal saved early" : "no journal");
                    const cleanup = spawnSync("git", ["worktree", "remove", boundary], { cwd: root, encoding: "utf8" });
                    if (cleanup.status !== 0) throw new Error(`Git worktree removal failed: ${cleanup.stderr}`);
                } finally {
                    lock.close();
                }
            }
            return schedule(...args);
        },
    });
    try {
        await enterProjectRuntime(root);
        if (!removed) throw new Error("Entry never waited for the registry lock.");
    } finally {
        if (!removed) lock.close();
        Object.defineProperty(globalThis, "setTimeout", { value: schedule });
    }
} else if (command === "change-prunable-sibling-after-realpath") {
    const originalRealpath = fs.realpath;
    const { primary } = resolveProjectRuntimeLayout(root);
    const effect = process.env.RW_PRUNABLE_EFFECT;
    const arriving = process.env.RW_PRUNABLE_ARRIVING;
    let observed = false;
    Object.defineProperty(fs, "realpath", {
        value: async (path: Parameters<typeof fs.realpath>[0]) => {
            const resolved = await originalRealpath(path);
            if (!observed && resolved === boundary) {
                observed = true;
                const lock = openNativeFileLock(primary.layoutMigrationLockPath, false);
                try {
                    if (lock.tryLockSync(true)) throw new Error("The first inventory must hold the migration lock");
                } finally {
                    lock.close();
                }
                if (effect === "remove-directory") await fs.rm(boundary, { recursive: true });
                if (effect === "prune-registration") {
                    const prune = spawnSync("git", ["worktree", "prune", "--expire", "now"], {
                        cwd: root,
                        encoding: "utf8",
                    });
                    if (prune.status !== 0) throw new Error(`Git worktree prune failed: ${prune.stderr}`);
                }
                if (arriving && effect !== "keep-registration") {
                    const add = spawnSync("git", ["worktree", "add", "-b", "arriving-prunable", arriving], {
                        cwd: root,
                        encoding: "utf8",
                    });
                    if (add.status !== 0) throw new Error(`Git worktree add failed: ${add.stderr}`);
                }
                console.log("checked prunable sibling path before the Git link lookup");
            }
            return resolved;
        },
    });
    try {
        await enterProjectRuntime(root);
    } finally {
        Object.defineProperty(fs, "realpath", { value: originalRealpath });
        if (!observed) throw new Error("Admission never resolved the prunable sibling path.");
    }
} else if (command === "inspect-after-directory-change") {
    const originalRead = fs.readdir;
    let changed = false;
    Object.defineProperty(fs, "readdir", {
        value: async (...args: Parameters<typeof fs.readdir>) => {
            if (!changed && String(args[0]) === boundary) {
                changed = true;
                if (process.argv[5] === "unreadable") await fs.chmod(boundary, 0);
                else {
                    await fs.rm(boundary, { recursive: true });
                    if (process.argv[5] === "file") await fs.writeFile(boundary, "not a directory");
                }
                console.log("directory-changed-before-read");
            }
            return await originalRead(...args);
        },
    });
    const result = await inspectProjectRuntimeReadAccess(root);
    if (!changed) throw new Error("Reader never reached the directory");
    console.log(JSON.stringify(result));
} else if (command === "inspect-after-transfer") {
    const originalRead = fs.readFile;
    let completed = false;
    Object.defineProperty(fs, "readFile", {
        value: async (...args: Parameters<typeof fs.readFile>) => {
            if (!completed && String(args[0]).endsWith("/layout-migration.json")) {
                // Finish the real writer after the reader observes the journal, before its open.
                completed = true;
                const writer = spawnSync(process.execPath, runtimeSourceArgs(["run", process.argv[1], "enter", root]), {
                    encoding: "utf8",
                });
                if (writer.status !== 0) throw new Error(`Transfer failed: ${writer.stdout} ${writer.stderr}`);
                console.log("transfer-completed-before-read");
            }
            return await originalRead(...args);
        },
    });
    const result = await inspectProjectRuntimeReadAccess(root);
    if (!completed) throw new Error("Reader never reached the transfer journal");
    console.log(JSON.stringify(result));
} else {
    const originalCopy = fs.copyFile;
    const originalRename = fs.rename;
    const originalRemove = fs.rm;
    let retiredSources = 0;
    const exit = (effect: string) => {
        if (effect === boundary) {
            console.log(`reached:${effect}`);
            process.exit(86);
        }
    };
    Object.defineProperty(fs, "copyFile", {
        value: async (...args: Parameters<typeof fs.copyFile>) => {
            await originalCopy(...args);
            exit("copy");
        },
    });
    Object.defineProperty(fs, "rename", {
        value: async (...args: Parameters<typeof fs.rename>) => {
            // Source-to-home rename is a cross-device operation in this environment.
            if (String(args[0]).startsWith(getRunWieldRuntimeDir(root)))
                throw Object.assign(new Error("cross device"), { code: "EXDEV" });
            if (String(args[0]).endsWith("/!link.runtime-copy")) exit("staged-payload-link");
            await originalRename(...args);
            if (String(args[1]).endsWith("/payload-link")) exit("payload-link");
            if (String(args[1]).endsWith("/!link")) exit("early-payload-link");
            if (String(args[1]).endsWith("layout-migration.json")) {
                const journal: TransferCheckpoint = JSON.parse(await fs.readFile(args[1], "utf8"));
                if (
                    journal.phase === "verified" &&
                    journal.files.some((file) => file.publishedDigest && file.publishedDigest !== file.digest)
                )
                    exit("mapping-intent");
                exit(journal.phase);
            }
            if (String(args[0]).endsWith(".runtime-mapping")) exit("mapping");
            if (String(args[1]).endsWith("layout.json")) exit("marker");
        },
    });
    Object.defineProperty(fs, "rm", {
        value: async (...args: Parameters<typeof fs.rm>) => {
            await originalRemove(...args);
            if (String(args[0]).startsWith(getRunWieldRuntimeDir(root))) {
                exit("retirement");
                if (++retiredSources === 2) exit("second-retirement");
            }
            if (String(args[0]).endsWith("layout-migration.json")) exit("cleanup");
        },
    });
    await enterProjectRuntime(root);
    console.log("complete");
}

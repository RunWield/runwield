import { test } from "node:test";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";
import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import {
    chmod,
    mkdir,
    writeFile,
    readFile,
    lstat,
    realpath,
    rename,
    rm,
    utimes,
    symlink,
    readlink,
    mkdtemp,
} from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { projects } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";
import { openNativeFileLock } from "@runwield/resources/fs";
import { runtimeSourceArgs } from "../../runtime-source-args.ts";
import { getHomeDir } from "@runwield/resources/home";
import { getRunWieldRuntimeDir } from "@runwield/project-runtime/legacy-paths";
import {
    enterProjectRuntime,
    resolveProjectRuntimeLayout,
    inspectProjectRuntimeReadAccess,
} from "@runwield/project-runtime/layout";

const fixture = defineCommittedGitFixture();
const driver = fileURLToPath(new URL("./testing/project-runtime-home-process-driver.ts", import.meta.url));
async function run(root: string, boundary = "", command = "enter", env?: Record<string, string>) {
    const child = spawn(process.execPath, runtimeSourceArgs(["run", driver, command, root, boundary]), {
        stdio: ["ignore", "pipe", "pipe"],
        env: env ? { ...process.env, ...env } : undefined,
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
        output += chunk;
    });
    child.stderr.on("data", (chunk) => {
        output += chunk;
    });
    const code = await new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("exit", resolve);
    });
    return { code, output };
}
for (const boundary of ["copy", "copying", "verified", "published", "retirement", "marker", "cleanup"]) {
    test(`home transfer resumes after ${boundary} with bytes and one authority intact`, async () => {
        const root = await realpath(await fixture.checkout());
        try {
            const source = join(getRunWieldRuntimeDir(root), "internal", "debug", "trace");
            await mkdir(dirname(source), { recursive: true });
            await writeFile(source, "retained\0bytes");
            const interrupted = await run(root, boundary);
            equal(interrupted.code, 86, interrupted.output);
            ok(interrupted.output.includes(`reached:${boundary}`), interrupted.output);
            const resumed = await run(root);
            equal(resumed.code, 0, resumed.output);
            const layout = resolveProjectRuntimeLayout(root);
            equal(await readFile(join(layout.primary.debugRoot, "trace"), "utf8"), "retained\0bytes");
            await rejects(() => lstat(join(getRunWieldRuntimeDir(root), "internal")), { code: "ENOENT" });
            const marker = await readFile(layout.primary.layoutMarkerPath, "utf8");
            equal((await run(root)).code, 0);
            equal(await readFile(layout.primary.layoutMarkerPath, "utf8"), marker);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
}

test("home transfer verifies published files and resumes after multiple retirements without a checkpoint", async () => {
    const root = await realpath(await fixture.checkout());
    try {
        const source = join(getRunWieldRuntimeDir(root), "internal", "debug");
        await mkdir(source, { recursive: true });
        for (const name of ["first", "second"]) await writeFile(join(source, name), name);

        const interrupted = await run(root, "second-retirement");
        equal(interrupted.code, 86, interrupted.output);
        const layout = resolveProjectRuntimeLayout(root);
        const checkpoint = JSON.parse(await readFile(layout.primary.layoutMigrationJournalPath, "utf8"));
        equal(checkpoint.phase, "published");
        equal(checkpoint.files.filter(({ retired }: { retired: boolean }) => retired).length, 0);
        for (const name of ["first", "second"]) await rejects(() => lstat(join(source, name)), { code: "ENOENT" });

        const destination = join(layout.primary.debugRoot, "second");
        await writeFile(destination, "changed");
        const blocked = await run(root);
        ok(blocked.code !== 0, blocked.output);
        ok(blocked.output.includes("Published runtime destination changed before retirement"), blocked.output);
        equal(await readFile(destination, "utf8"), "changed");

        await writeFile(destination, "second");
        const resumed = await run(root);
        equal(resumed.code, 0, resumed.output);
        for (const name of ["first", "second"]) {
            equal(await readFile(join(layout.primary.debugRoot, name), "utf8"), name);
        }
        await rejects(() => lstat(layout.primary.layoutMigrationJournalPath), { code: "ENOENT" });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

for (const boundary of ["copying", "marker"]) {
    test(`passive inspection survives transfer completion after observing the ${boundary} journal`, async () => {
        const root = await realpath(await fixture.checkout());
        try {
            const source = join(getRunWieldRuntimeDir(root), "internal", "debug", "trace");
            await mkdir(dirname(source), { recursive: true });
            await writeFile(source, "retained during read");
            const interrupted = await run(root, boundary);
            equal(interrupted.code, 86, interrupted.output);
            equal((await inspectProjectRuntimeReadAccess(root)).kind, "pending");
            const inspected = await run(root, "", "inspect-after-transfer");
            ok(inspected.output.includes("transfer-completed-before-read"), inspected.output);
            equal(inspected.code, 0, inspected.output);
            equal(JSON.parse(inspected.output.trim().split("\n").at(-1)!).kind, "ready");
            const layout = resolveProjectRuntimeLayout(root);
            equal(await readFile(join(layout.primary.debugRoot, "trace"), "utf8"), "retained during read");
            await rejects(() => lstat(layout.primary.layoutMigrationJournalPath), { code: "ENOENT" });
            equal((await inspectProjectRuntimeReadAccess(root)).kind, "ready");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
}

for (const problem of ["malformed", "unreadable"]) {
    test(`passive inspection preserves ${problem} transfer journal errors`, async () => {
        const root = await realpath(await fixture.checkout());
        try {
            const source = join(getRunWieldRuntimeDir(root), "internal", "debug", "trace");
            await mkdir(dirname(source), { recursive: true });
            await writeFile(source, "preserved");
            equal((await run(root, "copying")).code, 86);
            const path = resolveProjectRuntimeLayout(root).primary.layoutMigrationJournalPath;
            if (problem === "malformed") {
                await writeFile(path, "{");
                await rejects(() => inspectProjectRuntimeReadAccess(root), SyntaxError);
                equal(await readFile(path, "utf8"), "{");
            } else {
                await rm(path);
                await mkdir(path);
                await rejects(() => inspectProjectRuntimeReadAccess(root), { code: "EISDIR" });
                ok((await lstat(path)).isDirectory());
            }
            equal(await readFile(source, "utf8"), "preserved");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
}

for (const resource of [
    "controller/plans/one.json.lock",
    "plan-locks/one.lock",
    "work-record-supersession.lock",
    "worktrees.lock",
    "aged-worktrees.lock",
]) {
    test(`home adoption preserves source while a real writer holds ${resource}`, async () => {
        const root = await realpath(await fixture.checkout());
        const child = spawn(
            process.execPath,
            runtimeSourceArgs([
                "run",
                driver,
                resource.endsWith("worktrees.lock") ? "hold-registry" : "hold",
                root,
                resource,
            ]),
            {
                stdio: ["ignore", "pipe", "pipe"],
            },
        );
        try {
            await new Promise<void>((resolve, reject) => {
                child.stdout.once("data", () => resolve());
                child.once("error", reject);
                child.once("exit", () => reject(new Error("Writer exited before holding lock")));
            });
            const lockPath = join(getRunWieldRuntimeDir(root), "internal", resource.replace("aged-", ""));
            if (resource.startsWith("aged-")) await utimes(lockPath, new Date(0), new Date(0));
            await rejects(() => enterProjectRuntime(root), /writer is active/);
            ok(await lstat(lockPath));
            child.kill("SIGTERM");
            await new Promise((resolve) => child.once("exit", resolve));
            await enterProjectRuntime(root);
            await rejects(() => lstat(join(getRunWieldRuntimeDir(root), "internal")), { code: "ENOENT" });
        } finally {
            if (child.exitCode === null) child.kill("SIGTERM");
            await rm(root, { recursive: true, force: true });
        }
    });
}

test("simultaneous home transfers converge without extra copies", async () => {
    const root = await realpath(await fixture.checkout());
    try {
        const source = join(getRunWieldRuntimeDir(root), "internal", "debug", "trace");
        await mkdir(dirname(source), { recursive: true });
        await writeFile(source, "one copy");
        const results = await Promise.all([run(root), run(root)]);
        for (const result of results) equal(result.code, 0, result.output);
        equal(await readFile(join(resolveProjectRuntimeLayout(root).primary.debugRoot, "trace"), "utf8"), "one copy");
        await rejects(() => lstat(source), { code: "ENOENT" });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("ordinary subprocess ignores manual SSH environment when selecting its account home", async () => {
    const root = await realpath(await fixture.checkout());
    try {
        const child = spawn(process.execPath, runtimeSourceArgs(["run", driver, "enter", root]), {
            env: { ...process.env, SSH_CONNECTION: "192.0.2.1 1000 192.0.2.2 22", SSH_TTY: "/dev/pts/99" },
            stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        child.stderr.on("data", (chunk) => {
            output += chunk;
        });
        equal(await new Promise((resolve) => child.on("exit", resolve)), 0, output);
        ok(resolveProjectRuntimeLayout(root).primary.internalRoot.startsWith(join(getHomeDir(), ".wld", "projects")));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

interface TransferFixture {
    mappings: Array<{ source: string; destination: string }>;
    files: Array<{ source: string; destination: string }>;
}
test("escaped transfer mappings preserve source and never write outside the Project home", async () => {
    const root = await realpath(await fixture.checkout());
    try {
        const source = join(getRunWieldRuntimeDir(root), "internal", "debug", "trace");
        await mkdir(dirname(source), { recursive: true });
        await writeFile(source, "preserved");
        equal((await run(root, "copying")).code, 86);
        const layout = resolveProjectRuntimeLayout(root);
        const journal: TransferFixture = JSON.parse(await readFile(layout.primary.layoutMigrationJournalPath, "utf8"));
        const mapping = journal.mappings.find((entry) => entry.source.endsWith("debug"));
        ok(mapping);
        mapping.destination = join(root, "escaped");
        await writeFile(layout.primary.layoutMigrationJournalPath, JSON.stringify(journal));
        await rejects(() => enterProjectRuntime(root), /escapes/);
        equal(await readFile(source, "utf8"), "preserved");
        await rejects(() => lstat(join(root, "escaped")), { code: "ENOENT" });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

for (const boundary of ["verified", "published"])
    test(`changed ${boundary} destination preserves the original source on restart`, async () => {
        const root = await realpath(await fixture.checkout());
        try {
            const source = join(getRunWieldRuntimeDir(root), "internal", "debug", "trace");
            await mkdir(dirname(source), { recursive: true });
            await writeFile(source, "original");
            equal((await run(root, boundary)).code, 86);
            const destination = join(resolveProjectRuntimeLayout(root).primary.debugRoot, "trace");
            await writeFile(destination, "conflicting");
            const resumed = await run(root);
            ok(resumed.code !== 0, resumed.output);
            ok(/destination (changed|differs)/.test(resumed.output), resumed.output);
            equal(await readFile(source, "utf8"), "original");
            equal(await readFile(destination, "utf8"), "conflicting");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

for (const linkedOrigin of [false, true])
    for (const boundary of ["mapping-intent", "mapping", "published"]) {
        test(`registered fallback worktree from ${linkedOrigin ? "linked" : "primary"} checkout resumes after ${boundary}`, async () => {
            const root = await realpath(await fixture.checkout());
            const origin = linkedOrigin ? `${root}-linked` : root;
            const old = join(getRunWieldRuntimeDir(origin), "internal", "worktrees", "attempt");
            try {
                if (linkedOrigin) await git(root, ["worktree", "add", "-b", "linked-origin", origin]);
                await mkdir(dirname(old), { recursive: true });
                await mkdir(join(getRunWieldRuntimeDir(root), "internal"), { recursive: true });
                await git(root, ["worktree", "add", "-b", "repair-restart", old]);
                await writeFile(join(old, "dirty"), "keep repair");
                const head = await git(old, ["rev-parse", "HEAD"]);
                await writeFile(
                    join(getRunWieldRuntimeDir(root), "internal", "worktrees.json"),
                    JSON.stringify({
                        version: 2,
                        entries: [
                            {
                                id: "attempt",
                                planName: "demo",
                                planId: "demo-id",
                                baseBranch: "main",
                                baseRef: "HEAD",
                                baseCommit: head,
                                branch: "repair-restart",
                                path: old,
                                status: "active",
                                createdAt: "2026-01-01T00:00:00Z",
                                updatedAt: "2026-01-01T00:00:00Z",
                            },
                        ],
                    }),
                );
                const interrupted = await run(root, boundary);
                equal(interrupted.code, 86, interrupted.output);
                const resumed = await run(root);
                equal(resumed.code, 0, resumed.output);
                const layout = resolveProjectRuntimeLayout(root);
                const destination = join(layout.primary.fallbackWorktreesRoot, "attempt");
                equal(await git(destination, ["rev-parse", "HEAD"]), head);
                equal(await readFile(join(destination, "dirty"), "utf8"), "keep repair");
                ok((await git(root, ["worktree", "list", "--porcelain"])).includes(destination));
                ok((await readFile(layout.primary.worktreeRegistryPath, "utf8")).includes(destination));
                equal((await run(root)).code, 0);
                await rejects(() => lstat(old), { code: "ENOENT" });
            } finally {
                if (linkedOrigin) await rm(origin, { recursive: true, force: true });
                await rm(root, { recursive: true, force: true });
            }
        });
    }

for (const repository of ["worktrees", "plan-staging"])
    for (const boundary of ["", "payload-link", "early-payload-link", "staged-payload-link"]) {
        test(`${repository} payload symlinks survive home transfer${boundary ? ` restart after ${boundary}` : ""}`, async () => {
            const root = await realpath(await fixture.checkout());
            const old = join(getRunWieldRuntimeDir(root), "internal", repository, "attempt");
            try {
                await mkdir(dirname(old), { recursive: true });
                if (repository === "worktrees") await git(root, ["worktree", "add", "-b", "link-transfer", old]);
                else await git(root, ["clone", root, old]);
                await symlink("tracked-target", join(old, "tracked-link"));
                await git(old, ["add", "tracked-link"]);
                await symlink("missing-target", join(old, "payload-link"));
                await symlink("early-missing-target", join(old, "!link"));
                if (boundary) {
                    const interrupted = await run(root, boundary);
                    equal(interrupted.code, 86, interrupted.output);
                    if (boundary === "early-payload-link" || boundary === "staged-payload-link") {
                        const layout = resolveProjectRuntimeLayout(root).primary;
                        const destination = join(
                            repository === "worktrees" ? layout.fallbackWorktreesRoot : layout.publicationStagingRoot,
                            "attempt",
                        );
                        const link = boundary === "staged-payload-link" ? "!link.runtime-copy" : "!link";
                        equal(await readlink(join(destination, link)), "early-missing-target");
                        if (boundary === "staged-payload-link")
                            await rejects(() => lstat(join(destination, "!link")), { code: "ENOENT" });
                        await rejects(() => lstat(join(destination, ".git")), { code: "ENOENT" });
                    }
                }
                const resumed = await run(root);
                equal(resumed.code, 0, resumed.output);
                const layout = resolveProjectRuntimeLayout(root).primary;
                const destination = join(
                    repository === "worktrees" ? layout.fallbackWorktreesRoot : layout.publicationStagingRoot,
                    "attempt",
                );
                equal(await readlink(join(destination, "payload-link")), "missing-target");
                equal(await readlink(join(destination, "!link")), "early-missing-target");
                await rejects(() => lstat(join(destination, "!link.runtime-copy")), { code: "ENOENT" });
                equal(await readlink(join(destination, "tracked-link")), "tracked-target");
                ok((await git(destination, ["ls-files", "--stage"])).includes("120000"));
                await rejects(() => lstat(old), { code: "ENOENT" });
            } finally {
                await rm(root, { recursive: true, force: true });
            }
        });
    }

for (const altered of [false, true]) {
    test(`home transfer retains source when a staged payload link is ${altered ? "changed" : "unrecorded"}`, async () => {
        const root = await realpath(await fixture.checkout());
        const old = join(getRunWieldRuntimeDir(root), "internal", "worktrees", "attempt");
        try {
            await mkdir(dirname(old), { recursive: true });
            await git(root, ["worktree", "add", "-b", "staged-link-conflict", old]);
            await symlink("original-target", join(old, "!link"));
            const interrupted = await run(root, "staged-payload-link");
            equal(interrupted.code, 86, interrupted.output);
            const destination = join(resolveProjectRuntimeLayout(root).primary.fallbackWorktreesRoot, "attempt");
            const stage = join(destination, "!link.runtime-copy");
            equal(await readlink(stage), "original-target");
            await rejects(() => lstat(join(destination, ".git")), { code: "ENOENT" });
            const conflict = altered ? stage : join(destination, "!unrecorded.runtime-copy");
            if (altered) await rm(stage);
            await symlink("conflicting-target", conflict);
            await rejects(() => enterProjectRuntime(root), /symbolic link|unsupported file type/);
            equal(await readlink(join(old, "!link")), "original-target");
            equal(await readlink(conflict), "conflicting-target");
            await rejects(() => lstat(join(destination, "!link")), { code: "ENOENT" });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
}

test("fallback checkout keeps separately owned transition bytes across restart", () =>
    withProcessGlobalTestLock(async () => {
        const sandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
        const previousHome = process.env.HOME;
        const home = await mkdtemp(join(tmpdir(), "runtime-nested-home-"));
        process.env.HOME = home;
        delete process.env["WLD_TEST_SANDBOX_HOME"];
        const root = await realpath(await fixture.checkout());
        const old = join(getRunWieldRuntimeDir(root), "internal", "worktrees", "attempt");
        try {
            await mkdir(dirname(old), { recursive: true });
            await git(root, ["worktree", "add", "-b", "nested-runtime", old]);
            const source = join(getRunWieldRuntimeDir(old), "internal", "plan-transitions", "event.json");
            await mkdir(dirname(source), { recursive: true });
            await writeFile(source, "checkout-owned transition");
            const interrupted = await run(root, "copying");
            equal(interrupted.code, 86, interrupted.output);
            const selected = resolveProjectRuntimeLayout(old).selected;
            const resumed = await run(root);
            equal(resumed.code, 0, resumed.output);
            equal(
                await readFile(join(selected.transitionJournalsDir, "event.json"), "utf8"),
                "checkout-owned transition",
            );
            const moved = join(resolveProjectRuntimeLayout(root).primary.fallbackWorktreesRoot, "attempt");
            equal(resolveProjectRuntimeLayout(moved).selected.transitionJournalsDir, selected.transitionJournalsDir);
            await rejects(() => lstat(join(getRunWieldRuntimeDir(moved), "internal")), { code: "ENOENT" });
            equal((await run(root)).code, 0);
        } finally {
            if (sandboxHome !== undefined) process.env["WLD_TEST_SANDBOX_HOME"] = sandboxHome;
            if (previousHome === undefined) delete process.env.HOME;
            else process.env.HOME = previousHome;
            await rm(home, { recursive: true, force: true });
            await rm(root, { recursive: true, force: true });
        }
    }));

test("unknown lock-suffixed payload is verified and retained before retirement", async () => {
    const root = await realpath(await fixture.checkout());
    try {
        const source = join(getRunWieldRuntimeDir(root), "internal", "unrecognized", "package.lock");
        await mkdir(dirname(source), { recursive: true });
        await writeFile(source, "dependency lock bytes\0");
        const interrupted = await run(root, "published");
        equal(interrupted.code, 86, interrupted.output);
        const layout = resolveProjectRuntimeLayout(root);
        const journal: TransferFixture = JSON.parse(await readFile(layout.primary.layoutMigrationJournalPath, "utf8"));
        const saved = journal.files.find((file) => file.source === source);
        ok(saved);
        equal(await readFile(saved.destination, "utf8"), "dependency lock bytes\0");
        equal(await readFile(source, "utf8"), "dependency lock bytes\0");
        const resumed = await run(root);
        equal(resumed.code, 0, resumed.output);
        equal(await readFile(saved.destination, "utf8"), "dependency lock bytes\0");
        await rejects(() => lstat(source), { code: "ENOENT" });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("home admission leaves an already prunable absent sibling registration for recovery", async () => {
    const root = await realpath(await fixture.checkout());
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "home-admission-prunable-")));
    const absent = join(scratch, "absent");
    try {
        await git(root, ["worktree", "add", "-b", "absent-inventory", absent]);
        await rm(absent, { recursive: true });
        const before = await git(root, ["worktree", "list", "--porcelain"]);
        ok(before.includes(absent));
        ok(before.includes("prunable"));

        const admitted = await run(root);
        equal(admitted.code, 0, admitted.output);
        const layout = resolveProjectRuntimeLayout(root);
        const marker: { roots: string[] } = JSON.parse(await readFile(layout.primary.layoutMarkerPath, "utf8"));
        ok(marker.roots.includes(root));
        ok(!marker.roots.includes(absent));
        equal(await git(root, ["worktree", "list", "--porcelain"]), before);
    } finally {
        await rm(scratch, { recursive: true, force: true });
        await rm(root, { recursive: true, force: true });
    }
});

test("home admission sees an absent sibling after a passive read warmed the Git inventory", async () => {
    const root = await realpath(await fixture.checkout());
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "home-admission-warm-inventory-")));
    const sibling = join(scratch, "sibling");
    try {
        await git(root, ["worktree", "add", "-b", "warm-inventory", sibling]);
        const { primary } = await enterProjectRuntime(root);
        const before = await readFile(primary.layoutMarkerPath, "utf8");
        const marker: { roots: string[] } = JSON.parse(before);
        ok(marker.roots.includes(sibling));

        // Let the Git metadata age past the cache's timestamp-resolution window.
        await new Promise((resolve) => setTimeout(resolve, 150));
        equal((await inspectProjectRuntimeReadAccess(root)).kind, "ready");
        await rm(sibling, { recursive: true });
        const registration = await git(root, ["worktree", "list", "--porcelain"]);
        ok(registration.includes(sibling));
        ok(registration.includes("prunable"));

        await enterProjectRuntime(root);
        equal(await readFile(primary.layoutMarkerPath, "utf8"), before);
        equal(await git(root, ["worktree", "list", "--porcelain"]), registration);
    } finally {
        await rm(scratch, { recursive: true, force: true });
        await rm(root, { recursive: true, force: true });
    }
});

for (const effect of ["absent", "detached"] as const) {
    test(`home admission refreshes a warm inventory when a sibling becomes ${effect}`, async () => {
        const root = await realpath(await fixture.checkout());
        const scratch = await realpath(await mkdtemp(join(tmpdir(), "home-admission-warm-active-inventory-")));
        const sibling = join(scratch, "sibling");
        const arriving = join(scratch, "arriving");
        try {
            await git(root, ["worktree", "add", "-b", "warm-active-inventory", sibling]);
            const { primary } = await enterProjectRuntime(root);
            const before = await readFile(primary.layoutMarkerPath, "utf8");
            const registrationPath = join(root, ".git", "worktrees", "sibling", "gitdir");
            const backlink = await readFile(registrationPath, "utf8");
            const registration = await lstat(registrationPath);
            await new Promise((resolve) => setTimeout(resolve, 150));
            await enterProjectRuntime(root);

            if (effect === "absent") {
                await rm(sibling, { recursive: true });
                await enterProjectRuntime(root);
            } else {
                await rm(join(sibling, ".git"));
                const retained = join(getRunWieldRuntimeDir(sibling), "internal", "debug", "retained.txt");
                await mkdir(dirname(retained), { recursive: true });
                await writeFile(retained, "retained source\n");
                await rejects(() => enterProjectRuntime(root), /folders exist but whose .git links are missing/);
                equal(await readFile(retained, "utf8"), "retained source\n");
                await rm(sibling, { recursive: true });
            }
            equal(await readFile(primary.layoutMarkerPath, "utf8"), before);
            equal(await readFile(registrationPath, "utf8"), backlink);
            equal((await lstat(registrationPath)).ctimeMs, registration.ctimeMs);

            await git(root, ["worktree", "add", "-b", "warm-active-arriving", arriving]);
            const source = join(getRunWieldRuntimeDir(arriving), "internal", "debug", "arriving.txt");
            await mkdir(dirname(source), { recursive: true });
            await writeFile(source, "arriving source\n");
            await enterProjectRuntime(root);
            const current = resolveProjectRuntimeLayout(arriving).selected.internalRoot;
            equal(await readFile(join(current, "debug", "arriving.txt"), "utf8"), "arriving source\n");
            await rejects(() => lstat(source), { code: "ENOENT" });
        } finally {
            await rm(scratch, { recursive: true, force: true });
            await rm(root, { recursive: true, force: true });
        }
    });
}

test("home admission rechecks a marker update after cleanup releases the registry lock", async () => {
    const root = await realpath(await fixture.checkout());
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "home-admission-marker-update-")));
    const sibling = join(scratch, "departing");
    const arriving = join(scratch, "arriving");
    try {
        const { primary } = await enterProjectRuntime(root);
        await git(root, ["worktree", "add", "-b", "departing-marker-update", sibling]);
        await git(root, ["worktree", "add", "-b", "arriving-marker-update", arriving]);

        const result = await run(root, sibling, "detach-on-registry-lock-contention");
        equal(result.code, 0, result.output);
        ok(result.output.includes("no journal"), result.output);
        await rejects(() => lstat(primary.layoutMigrationJournalPath), { code: "ENOENT" });
        const marker: { roots: string[] } = JSON.parse(await readFile(primary.layoutMarkerPath, "utf8"));
        ok(marker.roots.includes(arriving));
        ok(!marker.roots.includes(sibling));
        await enterProjectRuntime(root);
    } finally {
        await rm(scratch, { recursive: true, force: true });
        await rm(root, { recursive: true, force: true });
    }
});

for (const effect of [
    "detached",
    "absent_after_inventory",
    "prunable_after_inventory",
    "detached_during_index",
    "registered_without_link",
    "foreign",
] as const) {
    const refreshesInventory = effect !== "registered_without_link" && effect !== "foreign";
    test(
        `home admission rechecks a sibling changed after Git inventory: ${effect}`,
        { skip: process.platform === "win32" },
        async () => {
            const root = await realpath(await fixture.checkout());
            const scratch = await realpath(await mkdtemp(join(tmpdir(), "home-admission-inventory-")));
            const gone = join(scratch, "sibling");
            const remaining = join(scratch, "remaining");
            const arriving = join(scratch, "arriving");
            const foreign = effect === "foreign" ? await fixture.checkout() : undefined;
            try {
                const realGit = await captureForegroundProcess("/bin/sh", {
                    cwd: root,
                    args: ["-c", "command -v git"],
                });
                equal(realGit.code, 0);
                const gitExecutable = new TextDecoder().decode(realGit.stdout).trim();
                const admitted = await projects.checkout.admit(root);
                if (admitted.kind !== "existing") throw new Error("Expected admitted Project.");
                await git(root, ["worktree", "add", "-b", "sibling-inventory", gone]);
                await git(root, ["worktree", "add", "-b", "remaining-inventory", remaining]);
                const originalSibling = await projects.checkout.admit(gone);
                if (originalSibling.kind !== "existing") throw new Error("Expected admitted sibling.");
                const foreignOwner = foreign && (await projects.checkout.admit(foreign));
                if (foreignOwner && foreignOwner.kind !== "existing")
                    throw new Error("Expected admitted foreign repository.");
                const foreignEvidence = foreignOwner && {
                    recordPath: join(
                        foreignOwner.identity.executionAccountHome,
                        ".wld",
                        "projects",
                        foreignOwner.identity.projectId,
                        "project.wld.json",
                    ),
                    history: projects.checkout.historicalRoots(foreignOwner.identity),
                    config: await readFile(join(foreignOwner.identity.checkoutRoot, ".git", "config"), "utf8"),
                    checkoutId: await readFile(
                        join(foreignOwner.identity.checkoutRoot, ".git", "runwield-checkout-id"),
                        "utf8",
                    ),
                };
                const recordBefore = foreignEvidence && (await readFile(foreignEvidence.recordPath, "utf8"));

                const remainingSource = join(getRunWieldRuntimeDir(remaining), "internal", "debug", "remain.txt");
                await mkdir(dirname(remainingSource), { recursive: true });
                await writeFile(remainingSource, "remaining checkout evidence\n");
                const detachedSource = join(getRunWieldRuntimeDir(gone), "internal", "debug", "original.txt");
                const arrivingSource = join(getRunWieldRuntimeDir(arriving), "internal", "debug", "arriving.txt");
                const oldLink = join(scratch, "old-git-link");
                const command = join(scratch, "git");
                await writeFile(
                    command,
                    `#!/bin/sh
add_arriving_checkout() {
    "$RW_INVENTORY_GIT" -C "$RW_INVENTORY_PRIMARY" worktree add -b arriving-inventory "$RW_INVENTORY_ARRIVING" > /dev/null || exit $?
    mkdir -p "$(dirname "$RW_INVENTORY_ARRIVING_SOURCE")" || exit $?
    printf '%s\\n' "arriving checkout evidence" > "$RW_INVENTORY_ARRIVING_SOURCE" || exit $?
    : > "$RW_INVENTORY_CHANGED"
}
detach_sibling() {
    "$RW_INVENTORY_GIT" -C "$RW_INVENTORY_PRIMARY" worktree remove "$RW_INVENTORY_SIBLING" || exit $?
    mkdir -p "$(dirname "$RW_INVENTORY_SOURCE")" || exit $?
    printf '%s\n' "detached checkout evidence" > "$RW_INVENTORY_SOURCE" || exit $?
    if [ "$RW_INVENTORY_EFFECT" != absent_after_inventory ]; then
        mkdir -p "$RW_INVENTORY_SIBLING" || exit $?
        printf '%s\n' "detached file" > "$RW_INVENTORY_SIBLING/late.txt" || exit $?
    fi
    add_arriving_checkout
}
if [ "$RW_INVENTORY_EFFECT" = detached_during_index ] && [ "$1" = ls-files ] && [ "$2" = -z ] && [ "$(pwd -P)" = "$RW_INVENTORY_SIBLING" ] && [ ! -f "$RW_INVENTORY_CHANGED" ]; then
    "$RW_INVENTORY_GIT" "$@" > "$RW_INVENTORY_INDEX" || exit $?
    detach_sibling
    cat "$RW_INVENTORY_INDEX"
    exit $?
fi
if [ "$1" = worktree ] && [ "$2" = list ] && [ "$3" = --porcelain ] && [ "$4" = -z ] && [ ! -f "$RW_INVENTORY_SNAPSHOT" ]; then
    if [ ! -f "$RW_INVENTORY_MIGRATION_LOCK" ]; then
        exec "$RW_INVENTORY_GIT" "$@"
    fi
    first_lock=$("$RW_INVENTORY_BUN" run --no-install "$RW_INVENTORY_DRIVER" check-migration-lock "$PWD" "$RW_INVENTORY_MIGRATION_LOCK") || exit $?
    if [ "$first_lock" != "migration lock was held" ]; then
        exec "$RW_INVENTORY_GIT" "$@"
    fi
    "$RW_INVENTORY_GIT" "$@" > "$RW_INVENTORY_SNAPSHOT" || exit $?
    case "$RW_INVENTORY_EFFECT" in
        detached|absent_after_inventory)
            detach_sibling
            ;;
        prunable_after_inventory)
            rm -r "$RW_INVENTORY_SIBLING" || exit $?
            add_arriving_checkout
            ;;
        registered_without_link)
            mv "$RW_INVENTORY_SIBLING/.git" "$RW_INVENTORY_OLD_LINK" || exit $?
            ;;
        foreign)
            mv "$RW_INVENTORY_SIBLING/.git" "$RW_INVENTORY_OLD_LINK" || exit $?
            mv "$RW_INVENTORY_FOREIGN/.git" "$RW_INVENTORY_SIBLING/.git" || exit $?
            ;;
    esac
    cat "$RW_INVENTORY_SNAPSHOT"
    exit $?
fi
if [ "$1" = worktree ] && [ "$2" = list ] && [ "$3" = --porcelain ] && [ "$4" = -z ] && [ -f "$RW_INVENTORY_CHANGED" ] && [ ! -f "$RW_INVENTORY_LOCK_CHECK" ]; then
    "$RW_INVENTORY_BUN" run --no-install "$RW_INVENTORY_DRIVER" check-migration-lock "$PWD" "$RW_INVENTORY_MIGRATION_LOCK" > "$RW_INVENTORY_LOCK_CHECK" || exit $?
fi
exec "$RW_INVENTORY_GIT" "$@"
`,
                );
                await chmod(command, 0o755);
                const snapshot = join(scratch, "first-worktree-list");
                const lockCheck = join(scratch, "confirming-read-lock-check");
                const result = await run(root, "", "enter", {
                    PATH: `${scratch}${delimiter}${process.env.PATH || ""}`,
                    RW_INVENTORY_GIT: gitExecutable,
                    RW_INVENTORY_PRIMARY: root,
                    RW_INVENTORY_SNAPSHOT: snapshot,
                    RW_INVENTORY_CHANGED: join(scratch, "sibling-detached"),
                    RW_INVENTORY_INDEX: join(scratch, "sibling-original-index"),
                    RW_INVENTORY_EFFECT: effect,
                    RW_INVENTORY_SIBLING: gone,
                    RW_INVENTORY_SOURCE: detachedSource,
                    RW_INVENTORY_OLD_LINK: oldLink,
                    RW_INVENTORY_FOREIGN: foreign || "",
                    RW_INVENTORY_ARRIVING: arriving,
                    RW_INVENTORY_ARRIVING_SOURCE: arrivingSource,
                    RW_INVENTORY_BUN: process.execPath,
                    RW_INVENTORY_DRIVER: driver,
                    RW_INVENTORY_LOCK_CHECK: lockCheck,
                    RW_INVENTORY_MIGRATION_LOCK: resolveProjectRuntimeLayout(root).primary.layoutMigrationLockPath,
                });
                ok((await readFile(snapshot, "utf8")).includes(gone));
                if (refreshesInventory) {
                    equal(result.code, 0, result.output);
                    const registration = (await git(root, ["worktree", "list", "--porcelain", "-z"]))
                        .split("\0\0")
                        .find((record) => record.startsWith(`worktree ${gone}\0`));
                    if (effect === "prunable_after_inventory") {
                        ok(registration?.includes("\0prunable "), registration ?? "Expected a prunable registration.");
                        await rejects(() => lstat(gone), { code: "ENOENT" });
                    } else {
                        equal(registration, undefined);
                        equal(await readFile(detachedSource, "utf8"), "detached checkout evidence\n");
                        if (effect === "absent_after_inventory") await rejects(() => lstat(gone), { code: "ENOENT" });
                        else equal(await readFile(join(gone, "late.txt"), "utf8"), "detached file\n");
                    }
                    await rejects(() => lstat(join(gone, ".wld-project.json")), { code: "ENOENT" });
                    equal(await readFile(lockCheck, "utf8"), "migration lock was available\n");
                    const arrived = projects.checkout.inspect(arriving);
                    ok(arrived.kind === "existing");
                    equal(arrived.identity.projectId, admitted.identity.projectId);
                    const migrated = resolveProjectRuntimeLayout(arriving).selected.internalRoot;
                    equal(
                        await readFile(join(migrated, "debug", "arriving.txt"), "utf8"),
                        "arriving checkout evidence\n",
                    );
                    await rejects(() => lstat(arrivingSource), { code: "ENOENT" });
                } else {
                    ok(result.code !== 0, result.output);
                    ok(result.output.includes("Linked checkout identity could not be admitted"), result.output);
                    ok((await git(root, ["worktree", "list", "--porcelain"])).includes(gone));
                    equal(await readFile(remainingSource, "utf8"), "remaining checkout evidence\n");
                    if (foreign && foreignOwner && foreignEvidence) {
                        const inspected = projects.checkout.inspect(gone);
                        ok(inspected.kind === "existing");
                        equal(inspected.identity.projectId, foreignOwner.identity.projectId);
                        equal(inspected.identity.repositoryId, foreignOwner.identity.repositoryId);
                        equal(inspected.identity.checkoutId, foreignOwner.identity.checkoutId);
                        equal(await readFile(foreignEvidence.recordPath, "utf8"), recordBefore);
                        equal(await readFile(join(gone, ".git", "config"), "utf8"), foreignEvidence.config);
                        equal(
                            await readFile(join(gone, ".git", "runwield-checkout-id"), "utf8"),
                            foreignEvidence.checkoutId,
                        );
                        await rename(join(gone, ".git"), join(foreign, ".git"));
                        const restored = projects.checkout.inspect(foreign);
                        ok(restored.kind === "existing");
                        equal(restored.identity.checkoutRoot, foreignOwner.identity.checkoutRoot);
                        equal(
                            JSON.stringify(projects.checkout.historicalRoots(restored.identity)),
                            JSON.stringify(foreignEvidence.history),
                        );
                    }
                    await rename(oldLink, join(gone, ".git"));
                    const retried = await run(root);
                    equal(retried.code, 0, retried.output);
                }
                const admittedRemaining = projects.checkout.inspect(remaining);
                ok(admittedRemaining.kind === "existing");
                equal(admittedRemaining.identity.projectId, admitted.identity.projectId);
                equal(admittedRemaining.identity.repositoryId, admitted.identity.repositoryId);
                const layout = resolveProjectRuntimeLayout(root);
                const indexedRoots = JSON.parse(await readFile(layout.primary.layoutMarkerPath, "utf8"));
                equal(indexedRoots.roots.includes(gone), !refreshesInventory);
                equal(indexedRoots.roots.includes(remaining), true);
                equal(indexedRoots.roots.includes(arriving), refreshesInventory);
            } finally {
                await rm(root, { recursive: true, force: true });
                await rm(scratch, { recursive: true, force: true });
                if (foreign) await rm(foreign, { recursive: true, force: true });
            }
        },
    );
}

test("registered checkout admission rechecks its Project owner after waiting for the identity lock", async () => {
    const root = await realpath(await fixture.checkout());
    const foreign = await realpath(await fixture.checkout());
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "checkout-identity-lock-")));
    const sibling = join(scratch, "sibling");
    try {
        await git(root, ["worktree", "add", "-b", "identity-lock-sibling", sibling]);
        const primary = await projects.checkout.admit(root);
        const originalSibling = await projects.checkout.admit(sibling);
        const foreignCheckout = await projects.checkout.admit(foreign);
        ok(primary.kind === "existing");
        ok(originalSibling.kind === "existing");
        ok(foreignCheckout.kind === "existing");
        const owner = primary.identity;
        const foreignIdentity = foreignCheckout.identity;
        equal(originalSibling.identity.projectId, owner.projectId);
        const recordPath = join(
            foreignIdentity.executionAccountHome,
            ".wld",
            "projects",
            foreignIdentity.projectId,
            "project.wld.json",
        );
        const record = await readFile(recordPath, "utf8");
        const history = projects.checkout.historicalRoots(foreignIdentity);
        const config = await readFile(join(foreign, ".git", "config"), "utf8");
        const registration = await readFile(join(foreign, ".git", "runwield-checkout-id"), "utf8");

        const lock = openNativeFileLock(join(root, ".git", ".runwield-project.lock"));
        lock.lockSync(true);
        let settled = false;
        const admission = projects.checkout.admitRegisteredGitCheckout(sibling, owner).then((result) => {
            settled = true;
            return result;
        });
        try {
            // Admission runs its first identity check synchronously before waiting on the held Git lock.
            await new Promise<void>((resolve) => setImmediate(resolve));
            equal(settled, false, "Admission must wait for the original repository's identity lock");
            await rename(join(sibling, ".git"), join(scratch, "original-git-link"));
            await rename(join(foreign, ".git"), join(sibling, ".git"));
        } finally {
            lock.close();
        }

        const result = await admission;
        ok(result.kind === "invalid", JSON.stringify(result));
        equal(result.message, "Error: Linked checkout identity does not match its Project owner.");
        const inspected = projects.checkout.inspect(sibling);
        ok(inspected.kind === "existing");
        equal(inspected.identity.projectId, foreignIdentity.projectId);
        equal(inspected.identity.repositoryId, foreignIdentity.repositoryId);
        equal(inspected.identity.checkoutId, foreignIdentity.checkoutId);
        equal(await readFile(join(sibling, ".git", "config"), "utf8"), config);
        equal(await readFile(join(sibling, ".git", "runwield-checkout-id"), "utf8"), registration);
        equal(await readFile(recordPath, "utf8"), record);
        await rename(join(sibling, ".git"), join(foreign, ".git"));
        const restored = projects.checkout.inspect(foreign);
        ok(restored.kind === "existing");
        equal(restored.identity.checkoutRoot, foreignIdentity.checkoutRoot);
        deepEqual(projects.checkout.historicalRoots(restored.identity), history);
    } finally {
        await rm(scratch, { recursive: true, force: true });
        await rm(foreign, { recursive: true, force: true });
        await rm(root, { recursive: true, force: true });
    }
});

for (const effect of ["remove-directory", "prune-registration", "keep-registration"] as const) {
    test(`home admission rechecks a prunable sibling after resolving its directory: ${effect}`, async () => {
        const root = await realpath(await fixture.checkout());
        const scratch = await realpath(await mkdtemp(join(tmpdir(), "home-admission-prunable-path-")));
        const sibling = join(scratch, "sibling");
        const arriving = join(scratch, "arriving");
        try {
            equal((await projects.checkout.admit(root)).kind, "existing");
            await git(root, ["worktree", "add", "-b", "prunable-path-sibling", sibling]);
            await rm(join(sibling, ".git"));
            const retained = join(sibling, "retained.txt");
            await writeFile(retained, "sibling bytes\n");
            const before = await git(root, ["worktree", "list", "--porcelain", "-z"]);
            const registration = before.split("\0\0").find((record) => record.startsWith(`worktree ${sibling}\0`));
            ok(registration?.includes("\0prunable "), before);

            const result = await run(root, sibling, "change-prunable-sibling-after-realpath", {
                RW_PRUNABLE_EFFECT: effect,
                RW_PRUNABLE_ARRIVING: arriving,
            });
            ok(result.output.includes("checked prunable sibling path before the Git link lookup"), result.output);
            const after = await git(root, ["worktree", "list", "--porcelain", "-z"]);
            const afterRegistration = after.split("\0\0").find((record) => record.startsWith(`worktree ${sibling}\0`));
            const { primary } = resolveProjectRuntimeLayout(root);
            if (effect === "keep-registration") {
                ok(result.code !== 0, result.output);
                ok(result.output.includes("Git still lists worktrees"), result.output);
                equal(after, before);
                await rejects(() => lstat(primary.layoutMarkerPath), { code: "ENOENT" });
            } else {
                equal(result.code, 0, result.output);
                const marker: { roots: string[] } = JSON.parse(await readFile(primary.layoutMarkerPath, "utf8"));
                ok(marker.roots.includes(arriving));
                ok(!marker.roots.includes(sibling));
                const arrived = projects.checkout.inspect(arriving);
                const owner = projects.checkout.inspect(root);
                ok(arrived.kind === "existing");
                ok(owner.kind === "existing");
                equal(arrived.identity.projectId, owner.identity.projectId);
            }
            if (effect === "remove-directory") {
                equal(afterRegistration, registration);
                await rejects(() => lstat(sibling), { code: "ENOENT" });
            } else {
                equal(afterRegistration, effect === "prune-registration" ? undefined : registration);
                equal(await readFile(retained, "utf8"), "sibling bytes\n");
            }
        } finally {
            await rm(scratch, { recursive: true, force: true });
            await rm(root, { recursive: true, force: true });
        }
    });
}

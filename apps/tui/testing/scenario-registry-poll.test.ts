import { test } from "node:test";
import { strictEqual, rejects } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { install } from "@sinonjs/fake-timers";
import { writeRuntimeExecutableFixture } from "../../../test-support/runtime-executable-fixture.ts";
import { withProcessGlobalTestLock } from "../../../test-support/process-global-lock.ts";
import { defineCommittedGitFixture, git } from "../../../test-support/git-test-fixture.ts";
import { enterProjectRuntime, ProjectRuntimeEntryRefusedError } from "@runwield/project-runtime/layout";
import { projects } from "@runwield/projects";
import { readScenarioRegistryForPoll } from "./scenario-registry-poll.ts";

const fixture = defineCommittedGitFixture({ "README.md": "# Registry polling\n" });

for (const retireGitLinkOnly of [false, true]) {
    const retired = retireGitLinkOnly ? "the checkout's Git link before its directory" : "the entire checkout";
    test(`Golden registry polling reads the remaining registry when publication removes ${retired} during inspection`, async () => {
        const root = await fs.realpath(await fixture.checkout());
        const linked = `${root}-linked`;
        const gitLink = join(linked, ".git");
        const originalLstat = fs.lstat;
        let removed = false;
        try {
            await git(root, ["worktree", "add", "-b", "cleanup-race", linked]);
            await enterProjectRuntime(linked);
            const linkContents = await fs.readFile(gitLink);
            Object.defineProperty(fs, "lstat", {
                value: async (...args: Parameters<typeof fs.lstat>) => {
                    const result = await originalLstat(...args);
                    if (!removed && String(args[0]) === gitLink) {
                        removed = true;
                        if (retireGitLinkOnly) await fs.unlink(gitLink);
                        else await git(root, ["worktree", "remove", "--force", linked]);
                    }
                    return result;
                },
            });
            strictEqual((await readScenarioRegistryForPoll(root))?.entries.length, 0);
            strictEqual(removed, true);
            if (retireGitLinkOnly) {
                strictEqual((await fs.stat(linked)).isDirectory(), true);
                await fs.writeFile(gitLink, linkContents);
                await git(root, ["worktree", "remove", "--force", linked]);
            }
            strictEqual((await readScenarioRegistryForPoll(root))?.entries.length, 0);
        } finally {
            fs.lstat = originalLstat;
            await rm(linked, { recursive: true, force: true });
            await rm(root, { recursive: true, force: true });
        }
    });
}

for (const prunable of [false, true]) {
    test(`registry polling ignores a sibling removed after resolving its ${prunable ? "prunable" : "live"} path`, async () => {
        const root = await fs.realpath(await fixture.checkout());
        const linked = `${root}-linked`;
        const originalRealpath = fs.realpath;
        let removed = false;
        try {
            await git(root, ["worktree", "add", "-b", "disappearing", linked]);
            const { primary } = await enterProjectRuntime(root);
            const markerBefore = await fs.readFile(primary.layoutMarkerPath, "utf8");
            if (prunable) await fs.unlink(join(linked, ".git"));
            Object.defineProperty(fs, "realpath", {
                value: async (...args: Parameters<typeof fs.realpath>) => {
                    const result = await originalRealpath(...args);
                    if (!removed && String(args[0]) === linked) {
                        removed = true;
                        await rm(linked, { recursive: true });
                    }
                    return result;
                },
            });
            strictEqual((await readScenarioRegistryForPoll(root))?.entries.length, 0);
            strictEqual(removed, true);
            strictEqual(await fs.readFile(primary.layoutMarkerPath, "utf8"), markerBefore);
        } finally {
            fs.realpath = originalRealpath;
            await rm(linked, { recursive: true, force: true });
            await rm(root, { recursive: true, force: true });
        }
    });
}

for (const outcome of [
    "retired",
    "still present",
    "replaced during Git listing",
    "another disconnected sibling",
    "another sibling replaced by a link to the primary checkout",
    "another sibling replaced by a dangling link",
    "another sibling replaced by a self-referential link",
] as const) {
    test(`registry polling rechecks a partly removed checkout with ${outcome}`, async () => {
        await withProcessGlobalTestLock(async () => {
            const root = await fs.realpath(await fixture.checkout());
            const linked = `${root}-linked`;
            const damaged = `${root}-z-damaged`;
            const bin = await mkdtemp(join(tmpdir(), "runwield-completing-retirement-git-"));
            const replacement = join(bin, "replacement");
            const replacementTargets = new Map([
                ["another sibling replaced by a link to the primary checkout", root],
                ["another sibling replaced by a dangling link", join(bin, "missing")],
                ["another sibling replaced by a self-referential link", damaged],
            ]);
            const replacementTarget = replacementTargets.get(outcome);
            const hasSecondSibling = outcome === "another disconnected sibling" || replacementTarget !== undefined;
            const originalPath = process.env.PATH || "";
            try {
                await git(root, ["worktree", "add", "-b", "partly-removed", linked]);
                if (hasSecondSibling) {
                    await git(root, ["worktree", "add", "-b", "damaged", damaged]);
                    await writeFile(join(damaged, "keep.txt"), "damaged sibling\n");
                }
                const { primary } = await enterProjectRuntime(root);
                const marker = await fs.readFile(primary.layoutMarkerPath, "utf8");
                await fs.unlink(join(linked, ".git"));
                if (hasSecondSibling) await fs.unlink(join(damaged, ".git"));
                if (outcome === "replaced during Git listing") {
                    await fs.mkdir(replacement);
                    await writeFile(join(replacement, "keep.txt"), "replacement\n");
                    const driver = join(bin, "git-fixture.ts");
                    await writeFile(
                        driver,
                        `
                        import { existsSync, renameSync } from "node:fs";
                        import { spawnSync } from "node:child_process";
                        const args = process.argv.slice(2);
                        const code = spawnSync("git", args, {
                            env: { ...process.env, PATH: ${JSON.stringify(originalPath)} },
                            stdio: "inherit",
                        }).status ?? 1;
                        const replacement = ${JSON.stringify(replacement)};
                        if (code === 0 && args[0] === "worktree" && args[1] === "list" && existsSync(replacement))
                            renameSync(replacement, ${JSON.stringify(linked)});
                        process.exit(code);
                    `,
                    );
                    await writeRuntimeExecutableFixture(join(bin, "git"), driver);
                }

                const clock = install({ toFake: ["setTimeout", "clearTimeout"] });
                try {
                    const inspection = readScenarioRegistryForPoll(root);
                    const settled = inspection.then(
                        () => true,
                        () => true,
                    );
                    while (!clock.countTimers()) {
                        strictEqual(
                            await Promise.race([settled, nextEventLoopTurn()]),
                            undefined,
                            "Registry inspection settled before the checkout had time to retire",
                        );
                    }
                    await clock.tickAsync(49);
                    strictEqual(clock.countTimers(), 1);
                    strictEqual((await fs.lstat(linked)).isDirectory(), true);

                    if (outcome !== "still present") {
                        await rm(linked, { recursive: true });
                        await git(root, ["worktree", "prune", "--expire", "now"]);
                        const registered = await git(root, ["worktree", "list", "--porcelain"]);
                        strictEqual(registered.includes(linked), false);
                        strictEqual(registered.includes(damaged), false);
                    }
                    if (replacementTarget) {
                        await rm(damaged, { recursive: true });
                        await fs.symlink(replacementTarget, damaged, "dir");
                    }
                    if (outcome === "replaced during Git listing")
                        process.env.PATH = `${bin}${delimiter}${originalPath}`;
                    await clock.tickAsync(1);

                    if (outcome === "retired") {
                        strictEqual((await inspection)?.entries.length, 0);
                        await rejects(fs.lstat(linked), { code: "ENOENT" });
                    } else if (outcome === "replaced during Git listing") {
                        await rejects(inspection, /retired checkout path was replaced/);
                        strictEqual(await fs.readFile(join(linked, "keep.txt"), "utf8"), "replacement\n");
                    } else {
                        const disconnected = outcome === "still present" ? linked : damaged;
                        await rejects(inspection, { reason: "invalid_registered_checkout", paths: [disconnected] });
                        const locator = await fs.lstat(disconnected);
                        if (replacementTarget) {
                            strictEqual(locator.isSymbolicLink(), true);
                            strictEqual(await fs.readlink(disconnected), replacementTarget);
                        } else {
                            strictEqual(locator.isDirectory(), true);
                            if (outcome === "another disconnected sibling")
                                strictEqual(await fs.readFile(join(damaged, "keep.txt"), "utf8"), "damaged sibling\n");
                        }
                    }
                    strictEqual(await fs.readFile(primary.layoutMarkerPath, "utf8"), marker);
                } finally {
                    clock.uninstall();
                }
            } finally {
                process.env.PATH = originalPath;
                await rm(bin, { recursive: true, force: true });
                await rm(damaged, { recursive: true, force: true });
                await rm(linked, { recursive: true, force: true });
                await rm(root, { recursive: true, force: true });
            }
        });
    });
}

for (const outcome of [
    "retirement",
    "two-retirements",
    "repeated-retirement",
    "present",
    "replaced",
    "selected-replaced",
    "primary-replaced",
    "locked-offline",
] as const) {
    test(`registry polling rechecks the ownership of a sibling after Git's listing fails during ${outcome}`, async () => {
        await withProcessGlobalTestLock(async () => {
            const root = await fs.realpath(await fixture.checkout());
            const linked = `${root}-linked`;
            const gitLink = join(linked, ".git");
            const second = `${root}-second`;
            const secondLink = join(second, ".git");
            const absent = `${root}-absent`;
            const selected = ["selected-replaced", "two-retirements", "primary-replaced"].includes(outcome)
                ? `${root}-selected`
                : root;
            const displaced = `${root}-displaced`;
            const bin = await mkdtemp(join(tmpdir(), "runwield-retirement-git-"));
            const observed = join(bin, "observed");
            const raced = join(bin, "raced");
            const reobserved = join(bin, "reobserved");
            const secondRace = join(bin, "second-race");
            const originalPath = process.env.PATH || "";
            const originalRealpath = fs.realpath;
            let reappeared = false;
            const foreign = ["replaced", "selected-replaced"].includes(outcome) ? await fixture.checkout() : "";
            try {
                if (foreign) await enterProjectRuntime(foreign);
                await git(root, ["worktree", "add", "-b", "retiring", linked]);
                if (outcome === "replaced") await git(root, ["worktree", "add", "-b", "unrelated", absent]);
                if (outcome === "two-retirements")
                    await git(root, ["worktree", "add", "-b", "retiring-second", second]);
                if (selected !== root) await git(root, ["worktree", "add", "-b", "selected", selected]);
                const { primary } = await enterProjectRuntime(selected);
                if (outcome === "replaced") await rm(absent, { recursive: true });
                const marker = await fs.readFile(primary.layoutMarkerPath, "utf8");
                const originalLink = await fs.readFile(gitLink, "utf8");
                const originalSecondLink = outcome === "two-retirements" ? await fs.readFile(secondLink, "utf8") : "";
                const selectedLink = await fs.lstat(join(selected, ".git"));
                const primaryLink = await fs.lstat(join(root, ".git"));
                const primaryHead = await git(root, ["rev-parse", "HEAD"]);
                const driver = join(bin, "git-fixture.ts");
                await writeFile(
                    driver,
                    `
                    import { cpSync, existsSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
                    import { spawnSync } from "node:child_process";
                    const args = process.argv.slice(2);
                    const env = { ...process.env, PATH: ${JSON.stringify(originalPath)} };
                    const run = (args) => spawnSync("git", args, { env, stdio: "inherit" }).status ?? 1;
                    if (args[0] === "worktree" && args[1] === "list") {
                        const observed = ${JSON.stringify(observed)};
                        const raced = ${JSON.stringify(raced)};
                        const link = ${JSON.stringify(gitLink)};
                        const secondLink = ${JSON.stringify(secondLink)};
                        const secondRace = ${JSON.stringify(secondRace)};
                        if (!existsSync(observed)) {
                            const code = run(args);
                            if (code === 0) {
                                writeFileSync(observed, "listed");
                                unlinkSync(link);
                            }
                            process.exit(code);
                        }
                        if (!existsSync(raced)) {
                            if (${outcome !== "present"}) {
                                writeFileSync(link, ${JSON.stringify(originalLink)});
                                const linked = ${JSON.stringify(linked)};
                                if (${outcome === "locked-offline"}) {
                                    const code = run(["worktree", "lock", "--reason", "offline", linked]);
                                    if (code !== 0) process.exit(code);
                                    rmSync(linked, { recursive: true, force: true });
                                } else {
                                    const code = run(["worktree", "remove", "--force", linked]);
                                    if (code !== 0) process.exit(code);
                                }
                            }
                            writeFileSync(raced, "interrupted");
                            // Git observed the sibling before removal, then failed resolving its admin path.
                            console.error(${JSON.stringify(`fatal: Invalid path '${join(root, ".git", "worktrees")}': No such file or directory`)});
                            process.exit(128);
                        }
                        const reobserved = ${JSON.stringify(reobserved)};
                        if (!existsSync(reobserved)) {
                            if (${outcome === "replaced"}) renameSync(${JSON.stringify(foreign)}, ${JSON.stringify(linked)});
                            if (${outcome === "selected-replaced"}) {
                                renameSync(${JSON.stringify(selected)}, ${JSON.stringify(displaced)});
                                renameSync(${JSON.stringify(foreign)}, ${JSON.stringify(selected)});
                            }
                            if (${outcome === "primary-replaced"}) {
                                const original = ${JSON.stringify(join(root, ".git"))};
                                const saved = ${JSON.stringify(join(root, "removed-administration"))};
                                renameSync(original, saved);
                                cpSync(saved, original, { recursive: true });
                            }
                            writeFileSync(reobserved, "reobserved");
                            if (${outcome === "repeated-retirement"}) {
                                const linked = ${JSON.stringify(linked)};
                                const code = run(["worktree", "add", linked, "retiring"]);
                                if (code !== 0) process.exit(code);
                                rmSync(linked, { recursive: true });
                                process.exit(run(args));
                            }
                            if (${outcome === "two-retirements"}) {
                                const code = run(args);
                                if (code === 0) unlinkSync(secondLink);
                                process.exit(code);
                            }
                        }
                        if (${outcome === "repeated-retirement"} && !existsSync(secondRace)) {
                            const linked = ${JSON.stringify(linked)};
                            rmSync(linked, { recursive: true });
                            const code = run(["worktree", "prune", "--expire", "now"]);
                            if (code !== 0) process.exit(code);
                            writeFileSync(secondRace, "retired again");
                            console.error("Git: the same registration retired again");
                            process.exit(128);
                        }
                        if (${outcome === "two-retirements"} && !existsSync(secondRace)) {
                            writeFileSync(secondLink, ${JSON.stringify(originalSecondLink)});
                            const code = run(["worktree", "remove", "--force", ${JSON.stringify(second)}]);
                            if (code !== 0) process.exit(code);
                            writeFileSync(secondRace, "retired");
                            console.error(${JSON.stringify(`fatal: Invalid path '${join(root, ".git", "worktrees")}': No such file or directory`)});
                            process.exit(128);
                        }
                    }
                    process.exit(run(args));`,
                );
                await writeRuntimeExecutableFixture(join(bin, "git"), driver);
                process.env.PATH = `${bin}${delimiter}${originalPath}`;
                if (outcome === "repeated-retirement") {
                    Object.defineProperty(fs, "realpath", {
                        value: async (...args: Parameters<typeof fs.realpath>) => {
                            if (!reappeared && String(args[0]) === linked) {
                                const retryObserved = await fs.stat(reobserved).catch(() => null);
                                if (retryObserved) {
                                    await fs.mkdir(linked);
                                    reappeared = true;
                                }
                            }
                            return await originalRealpath(...args);
                        },
                    });
                }
                if (outcome === "retirement" || outcome === "two-retirements") {
                    strictEqual((await readScenarioRegistryForPoll(selected))?.entries.length, 0);
                    await rejects(fs.lstat(linked), { code: "ENOENT" });
                    if (outcome === "two-retirements") {
                        await rejects(fs.lstat(second), { code: "ENOENT" });
                        strictEqual(await fs.readFile(secondRace, "utf8"), "retired");
                        const liveLink = await fs.lstat(join(selected, ".git"));
                        strictEqual(liveLink.ino, selectedLink.ino);
                        strictEqual(liveLink.dev, selectedLink.dev);
                    }
                } else if (outcome === "repeated-retirement") {
                    await rejects(readScenarioRegistryForPoll(root), /Git: the same registration retired again/);
                    strictEqual(reappeared, true);
                    strictEqual(await fs.readFile(secondRace, "utf8"), "retired again");
                    await rejects(fs.lstat(linked), { code: "ENOENT" });
                } else if (outcome === "primary-replaced") {
                    await rejects(readScenarioRegistryForPoll(selected), /Git link changed during admission/);
                    process.env.PATH = originalPath;
                    const survivingLink = await fs.lstat(join(selected, ".git"));
                    strictEqual(survivingLink.ino, selectedLink.ino);
                    strictEqual((await fs.lstat(join(root, ".git"))).ino === primaryLink.ino, false);
                    strictEqual(await git(selected, ["rev-parse", "HEAD"]), primaryHead);
                } else if (outcome === "replaced") {
                    await rejects(readScenarioRegistryForPoll(root), /retired checkout path was replaced/);
                    strictEqual((await fs.stat(gitLink)).isDirectory(), true);
                    await rejects(fs.lstat(foreign), { code: "ENOENT" });
                } else if (outcome === "selected-replaced") {
                    await rejects(readScenarioRegistryForPoll(selected), /Admitted Project checkout authority changed/);
                    strictEqual((await fs.stat(join(selected, ".git"))).isDirectory(), true);
                    strictEqual((await fs.stat(join(displaced, ".git"))).isFile(), true);
                } else if (outcome === "locked-offline") {
                    await rejects(readScenarioRegistryForPoll(root), /fatal: Invalid path/);
                    await rejects(fs.lstat(linked), { code: "ENOENT" });
                    process.env.PATH = originalPath;
                    const inventory = await git(root, ["worktree", "list", "--porcelain"]);
                    const locked = inventory.split("\n\n").find((record) => record.startsWith(`worktree ${linked}\n`));
                    strictEqual(locked?.includes("locked offline"), true);
                    strictEqual(locked?.includes("prunable"), false);
                } else {
                    await rejects(readScenarioRegistryForPoll(root), /fatal: Invalid path/);
                    strictEqual((await fs.stat(linked)).isDirectory(), true);
                }
                if (outcome === "present") await rejects(fs.lstat(reobserved), { code: "ENOENT" });
                else strictEqual(await fs.readFile(reobserved, "utf8"), "reobserved");
                strictEqual(await fs.readFile(raced, "utf8"), "interrupted");
                strictEqual(await fs.readFile(primary.layoutMarkerPath, "utf8"), marker);
            } finally {
                process.env.PATH = originalPath;
                fs.realpath = originalRealpath;
                await rm(linked, { recursive: true, force: true });
                await rm(second, { recursive: true, force: true });
                await rm(bin, { recursive: true, force: true });
                if (foreign) await rm(foreign, { recursive: true, force: true });
                if (selected !== root) await rm(selected, { recursive: true, force: true });
                await rm(displaced, { recursive: true, force: true });
                await rm(absent, { recursive: true, force: true });
                await rm(root, { recursive: true, force: true });
            }
        });
    });
}

test("Golden registry polling waits until entry admits a linked worktree in an unadopted Project", async () => {
    const root = await fixture.checkout();
    try {
        strictEqual((await projects.checkout.admit(root)).kind, "existing");
        const linked = `${root}-linked`;
        await git(root, ["worktree", "add", "-b", "unadmitted", linked]);
        try {
            strictEqual(await readScenarioRegistryForPoll(root), null);
            await enterProjectRuntime(root);
        } finally {
            await git(root, ["worktree", "remove", "--force", linked]);
        }
        const registry = await readScenarioRegistryForPoll(root);
        strictEqual(registry?.entries.length, 0);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("Golden registry polling reports failed Git evidence for a checkout that still exists", async () => {
    const root = await fs.realpath(await fixture.checkout());
    try {
        await enterProjectRuntime(root);
        await writeFile(join(root, ".git", "index"), "invalid index\n");
        await rejects(() => readScenarioRegistryForPoll(root), /index/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("Golden registry polling does not hide blocked authority", async () => {
    const root = await fixture.checkout();
    try {
        const layout = await enterProjectRuntime(root);
        await writeFile(layout.primary.layoutMarkerPath, "invalid marker\n");
        await rejects(() => readScenarioRegistryForPoll(root), ProjectRuntimeEntryRefusedError);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

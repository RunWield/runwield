import { test } from "node:test";
import { strictEqual, rejects } from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import fs from "node:fs/promises";
import { join } from "node:path";
import { defineCommittedGitFixture, git } from "../../../shared/git-test-fixture.ts";
import { enterProjectRuntime, ProjectRuntimeEntryRefusedError } from "@runwield/project-runtime/layout";
import { readScenarioRegistryForPoll } from "./scenario-registry-poll.ts";

const fixture = defineCommittedGitFixture({ "README.md": "# Registry polling\n" });

for (const retireGitLinkOnly of [false, true]) {
    const retired = retireGitLinkOnly ? "the checkout's Git link before its directory" : "the entire checkout";
    test(`Golden registry polling retries when publication removes ${retired} during inspection`, async () => {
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
            strictEqual(await readScenarioRegistryForPoll(root), null);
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

test("Golden registry polling waits for admission without reporting an absent worktree", async () => {
    const root = await fixture.checkout();
    try {
        await enterProjectRuntime(root);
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

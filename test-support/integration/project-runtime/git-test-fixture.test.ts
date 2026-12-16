import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";

import { defineGitFixture, git } from "../../git-test-fixture.ts";

test("Git fixture templates stay unchanged by automatic object maintenance", async () => {
    await withProcessGlobalTestLock(async () => {
        const root = await mkdtemp(join(tmpdir(), "git-fixture-maintenance-"));
        const previous = process.env.GIT_CONFIG_GLOBAL;
        let checkout: string | undefined;
        try {
            const config = join(root, "gitconfig");
            await writeFile(config, "[gc]\n\tauto = 1\n\tautoDetach = false\n");
            process.env.GIT_CONFIG_GLOBAL = config;
            const fixture = defineGitFixture(async (repo) => {
                // Enough loose objects in Git's sampled bucket to trigger host auto-GC.
                for (const index of [672, 1117, 1577]) {
                    await writeFile(join(repo, `${index}.txt`), `fixture object ${index}\n`);
                }
                await git(repo, ["add", "."]);
                await git(repo, ["commit", "-m", "Fixture objects"]);
            });
            checkout = await fixture.checkout();
            assertStringIncludes(await git(checkout, ["count-objects", "-v"]), "in-pack: 0\n");
            assertEquals(await git(checkout, ["fsck", "--full"]), "");
            assertEquals((await git(checkout, ["ls-tree", "--name-only", "HEAD"])).split("\n").length, 3);
        } finally {
            if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
            else process.env.GIT_CONFIG_GLOBAL = previous;
            if (checkout) await rm(checkout, { recursive: true });
            await rm(root, { recursive: true });
        }
    });
});

test("two checkouts of a Git fixture keep independent Plan edits", async () => {
    const fixture = defineGitFixture(async (repo) => {
        await git(repo, ["commit", "--allow-empty", "-m", "Seeded Project"]);
    });
    const [first, second] = await Promise.all([fixture.checkout(), fixture.checkout()]);
    try {
        const a = openPlanStore(await projects.open(first));
        const b = openPlanStore(await projects.open(second));
        const plan = await a.plans.write({ name: "demo", body: "first" });
        assertEquals(await b.plans.list(), []);
        await b.plans.write({ name: "demo", body: "second" });
        assertEquals((await a.plans.get(plan.id)).body, "first");
    } finally {
        await Promise.all([first, second].map((root) => rm(root, { recursive: true, force: true })));
    }
});

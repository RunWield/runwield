import { mkdir, mkdtemp, readFile, rename, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { projects } from "@runwield/projects";
import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";
import { openNativeMemory } from "@runwield/session-runtime/host/memory";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";
import { assertWorkflowBinaryCallsSupported, writeWorkflowBinaryFixtures } from "../../workflow-binary-fixtures.ts";

const fixture = defineCommittedGitFixture();

async function recall(cwd: string, boundCollection?: string) {
    return await withProcessGlobalTestLock(async () => {
        const temp = await mkdtemp(join(tmpdir(), "memory-collection-helper-"));
        const previousPath = process.env.PATH;
        try {
            const bin = await writeWorkflowBinaryFixtures(temp);
            process.env.PATH = [bin, previousPath].filter(Boolean).join(delimiter);
            const memory = openNativeMemory({ cwd, boundCollection });
            await memory.execute({ action: "recall", query: "fixture" });
            await assertWorkflowBinaryCallsSupported(temp);
            const calls = (await readFile(join(bin, "calls.log"), "utf8")).split(/\r?\n/);
            const init = calls.indexOf("init");
            assert(init >= 0);
            assert.equal(calls[init + 1], "--name");
            return calls[init + 2];
        } finally {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            await rm(temp, { recursive: true, force: true });
        }
    });
}

test("Memory uses the saved Project ID from the main checkout and linked worktree", async () => {
    const root = await fixture.checkout();
    const temp = await mkdtemp(join(tmpdir(), "memory-collection-"));
    const linked = join(temp, "linked");
    try {
        const project = await projects.open(root);
        await git(root, ["worktree", "add", "-b", "feature", linked]);
        const nested = join(linked, "nested");
        await mkdir(nested);
        for (const cwd of [root, linked, nested]) assert.equal(await recall(cwd), project.id);
    } finally {
        await Promise.all([temp, root].map((path) => rm(path, { recursive: true, force: true })));
    }
});

test("Memory keeps the same Project collection after a non-Git folder moves", async () => {
    const parent = await mkdtemp(join(tmpdir(), "memory-collection-"));
    const root = join(parent, "project");
    const moved = join(parent, "moved");
    try {
        await mkdir(root);
        assert.equal(projects.inspect(root), undefined);
        assert.deepEqual(await readdir(root), []);
        const id = await recall(root);
        assert(id);
        await rename(root, moved);
        assert.equal(await recall(moved), id);
    } finally {
        await rm(parent, { recursive: true, force: true });
    }
});

test("Memory uses an explicit collection without registering the current folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "memory-collection-"));
    try {
        assert.equal(await recall(root, "bound-project"), "bound-project");
        assert.equal(projects.inspect(root), undefined);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

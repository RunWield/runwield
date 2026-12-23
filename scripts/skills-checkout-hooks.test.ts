import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertEquals } from "../test-support/assertions.ts";
import { captureScriptProcess } from "./script-process.ts";

const hooks = fileURLToPath(new URL("../.githooks", import.meta.url));
const decoder = new TextDecoder();

async function git(cwd: string, ...args: string[]) {
    const result = await captureScriptProcess("git", { cwd, args });
    assertEquals(result.code, 0, `git ${args.join(" ")}: ${decoder.decode(result.stderr)}`);
    return decoder.decode(result.stdout).trim();
}

async function init(root: string, cwd: string) {
    await git(root, "init", "-b", "main", cwd);
    await git(cwd, "config", "user.name", "Fixture");
    await git(cwd, "config", "user.email", "fixture@example.test");
}

const updates = [
    ["merge", "--ff-only", "upstream"],
    ["rebase", "upstream"],
    ["switch", "upstream"],
];

for (const { name, update, localState } of [
    { name: "merge", update: updates[0], localState: "clean" },
    { name: "fast-forward rebase", update: updates[1], localState: "clean" },
    { name: "replaying rebase", update: updates[1], localState: "parent commit" },
    { name: "branch switch", update: updates[2], localState: "clean" },
    { name: "merge with skills edits", update: updates[0], localState: "edited" },
    {
        name: "merge with a skills branch",
        update: updates[0],
        localState: "branch",
    },
    {
        name: "merge with a detached skills commit",
        update: updates[0],
        localState: "detached commit",
    },
]) {
    test(`${name} ${localState === "clean" || localState === "parent commit" ? "checks out the new skills pin" : "preserves local skills work"}`, async () => {
        const root = await mkdtemp(join(tmpdir(), "runwield-skills-hook-"));
        try {
            const source = join(root, "source");
            const parent = join(root, "parent");
            const skills = join(parent, "skills");
            await init(root, source);
            await writeFile(join(source, "guide.txt"), "old\n");
            await git(source, "add", "guide.txt");
            await git(source, "commit", "-m", "old skill");
            const oldPin = await git(source, "rev-parse", "HEAD");

            await init(root, parent);
            await git(parent, "-c", "protocol.file.allow=always", "submodule", "add", source, "skills");
            await git(skills, "checkout", "--detach", oldPin);
            await git(parent, "commit", "-m", "old pin");
            await git(parent, "switch", "-c", "upstream");
            await writeFile(join(source, "guide.txt"), "new\n");
            await git(source, "commit", "-am", "new skill");
            const newPin = await git(source, "rev-parse", "HEAD");
            await git(skills, "fetch", "origin");
            await git(skills, "checkout", "--detach", newPin);
            await git(parent, "commit", "-am", "new pin");
            await git(parent, "switch", "main");
            await git(skills, "checkout", "--detach", oldPin);

            if (localState === "parent commit") await git(parent, "commit", "--allow-empty", "-m", "local commit");
            if (localState === "edited") await writeFile(join(skills, "guide.txt"), "local edit\n");
            if (localState === "branch") await git(skills, "switch", "-c", "local-skills");
            if (localState === "detached commit") {
                await git(
                    skills,
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=fixture@example.test",
                    "commit",
                    "--allow-empty",
                    "-m",
                    "local skill",
                );
            }
            const before = await git(skills, "rev-parse", "HEAD");
            await git(parent, "config", "core.hooksPath", hooks);
            await git(parent, ...update);
            assertEquals(await git(parent, "rev-parse", "HEAD:skills"), newPin);
            if (localState === "clean" || localState === "parent commit") {
                assertEquals(await git(skills, "rev-parse", "HEAD"), newPin);
                assertEquals(await git(parent, "status", "--porcelain", "--", "skills"), "");
            } else {
                assertEquals(await git(skills, "rev-parse", "HEAD"), before);
                if (localState === "edited")
                    assertEquals(await readFile(join(skills, "guide.txt"), "utf8"), "local edit\n");
                if (localState === "branch")
                    assertEquals(await git(skills, "branch", "--show-current"), "local-skills");
            }
        } finally {
            await rm(root, { recursive: true });
        }
    });
}

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projects } from "@runwield/projects";
import { isEmptyProjectDirectory } from "./empty-project.ts";

test("opening an empty Project leaves the welcome offer available", async () => {
    const root = await mkdtemp(join(tmpdir(), "empty-project-welcome-"));
    try {
        await projects.open(root);
        expect(await isEmptyProjectDirectory(root)).toBe(true);
        await mkdir(join(root, ".git"));
        expect(await isEmptyProjectDirectory(root)).toBe(true);
        await writeFile(join(root, "README.md"), "# Project\n");
        expect(await isEmptyProjectDirectory(root)).toBe(false);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

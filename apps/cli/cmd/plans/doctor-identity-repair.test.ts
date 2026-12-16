import { test, expect } from "bun:test";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { projects } from "@runwield/projects";
import { planCommandFixture } from "./plans-command-test-fixture.ts";

test("doctor leaves the checkout alone on check and restores the saved Project on repair", async () => {
    const { root, plans, run, project } = await planCommandFixture();
    const plan = await plans.write({ name: "kept", body: "Original" });
    const marker = join(root, ".wld", "project.json");
    await unlink(marker);
    await run("doctor", "--check");
    await expect(readFile(marker)).rejects.toThrow("ENOENT");
    expect(await run("doctor", "--repair")).toContain(project.id);
    expect(JSON.parse(await readFile(marker, "utf8")).id).toBe(project.id);
    expect((await projects.open(root)).id).toBe(project.id);
    expect(await run("read", plan.id, "--stdout")).toBe(plan.body);
});

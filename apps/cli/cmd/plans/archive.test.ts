import { test, expect } from "bun:test";
import { approvalHash } from "@runwield/plan-store";
import { planCommandFixture } from "./plans-command-test-fixture.ts";

test("bulk archive filters by parent status and never moves a family while a child is in use", async () => {
    const { plans, run } = await planCommandFixture();
    const sequence = await plans.write({ name: "setup", body: "Prepare", type: "sequence" });
    const child = await plans.write({ name: "first", body: "Install", parentId: sequence.id });
    const other = await plans.write({ name: "ready", body: "Already approved" });
    await plans.approve(other.id, approvalHash(other.body));
    const writer = await plans.lock(child.id, "desktop");
    const archive = () => run("archive", "--all", "--status", "draft");
    await expect(archive()).rejects.toThrow("in use");
    expect(await plans.list(true)).toHaveLength(0);
    await plans.unlock(writer);
    await archive();
    expect((await plans.list()).map((p) => p.id)).toEqual([other.id]);
    expect((await plans.get(child.id)).archived).toBe(true);
    await run("restore", sequence.id);
    expect((await plans.get(child.id)).parentId).toBe(sequence.id);
    expect(await plans.list(true)).toHaveLength(0);
});

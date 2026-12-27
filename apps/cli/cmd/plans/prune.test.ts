import { test, expect } from "bun:test";
import { planCommandFixture } from "./plans-command-test-fixture.ts";

test("prune waits for confirmation and keeps archived prerequisites of active Plans", async () => {
    const { plans, run } = await planCommandFixture();
    const keep = await plans.write({ name: "keep", body: "A prerequisite" });
    const active = await plans.write({ name: "later", body: "Waiting", dependencies: [keep.id] });
    const remove = await plans.write({ name: "old", body: "No longer needed" });
    await plans.archive(keep.id);
    await plans.archive(remove.id);
    const prune = (...flags: string[]) => run("prune", "--retention-days", "0", ...flags);
    const preview = await prune("--dry-run");
    expect(preview).toContain(remove.id);
    expect(preview).not.toContain(keep.id);
    await expect(prune()).rejects.toThrow("Confirm pruning");
    expect(await plans.list(true)).toHaveLength(2);
    await prune("--yes");
    expect((await plans.list(true)).map((p) => p.id)).toEqual([keep.id]);
    expect((await plans.get(active.id)).dependencies).toEqual([keep.id]);
});

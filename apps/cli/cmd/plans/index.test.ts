import { test, expect } from "bun:test";
import { planCommandFixture } from "./plans-command-test-fixture.ts";

test("list shows each active parent and child by name and ID and separates archived families", async () => {
    const { plans, run } = await planCommandFixture();
    expect(await run()).toContain("No saved plans");
    const epic = await plans.write({ name: "website", type: "epic", body: "Website" });
    const page = await plans.write({ name: "login", body: "Sign in", parentId: epic.id });
    const other = await plans.write({ name: "other", body: "Unrelated change" });
    expect(await run("list")).toContain(`website/login (${page.id})`);
    await plans.archive(epic.id);
    expect(await run()).not.toContain(page.id);
    expect(await run()).toContain(other.id);
    const archive = await run("list", "--archived");
    expect(archive).toContain(page.id);
    expect(archive).toContain(epic.id);
    expect(archive).not.toContain(other.id);
    await expect(run("history", epic.id)).rejects.toThrow("Unknown Plans command");
});

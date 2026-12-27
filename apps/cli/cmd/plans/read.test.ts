import { test, expect } from "bun:test";
import { planCommandFixture } from "./plans-command-test-fixture.ts";

test("read distinguishes a reused name from the archived ID and preserves body bytes", async () => {
    const { plans, run } = await planCommandFixture();
    const body = "# Old\r\n\r\n    sample\r\n";
    const old = await plans.write({ name: "assignment", body });
    await plans.archive(old.id);
    const fresh = await plans.write({ name: old.name, body: "Different Plan" });
    const read = (ref: string) => run("read", ref, "--stdout");
    expect(await read(old.id)).toBe(body);
    expect(await read("archived/" + old.name)).toBe(body);
    expect(await read(old.name)).toBe(fresh.body);
    expect(await read(fresh.id)).toBe(fresh.body);
    await expect(read("archived/missing")).rejects.toThrow("Archived Plan not found");
    await expect(run("read", "--stdout")).rejects.toThrow("Usage");
    await expect(run("read", old.id, "--stdout", "--no-open")).rejects.toThrow("Usage");
});

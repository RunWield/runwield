import { test, expect } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { planCommandFixture } from "./plans-command-test-fixture.ts";

test("folder import assigns IDs once and includes archived Markdown only on request", async () => {
    const { root, plans, run } = await planCommandFixture();
    const docs = join(root, "docs");
    await mkdir(join(docs, "archived"), { recursive: true });
    const source = join(docs, "first.md");
    const body = "# First\n\nKeep this file intact.\n";
    await writeFile(source, body);
    await writeFile(join(docs, "archived", "past.md"), "Past");
    await writeFile(join(docs, "read.txt"), "Not Markdown");
    await run("import", docs);
    const first = await plans.get("first");
    expect(first.body).toBe(body);
    expect(await plans.list(true)).toHaveLength(0);
    await plans.write({ id: first.id, body: "Saved revision" });
    await run("import", docs, "--include-archived");
    expect(await readFile(source, "utf8")).toBe(body);
    expect((await plans.get(first.id)).body).toBe("Saved revision");
    expect(await plans.list()).toHaveLength(1);
    expect((await plans.list(true)).map((p) => p.name)).toEqual(["past"]);
});

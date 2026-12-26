import { test, expect } from "bun:test";
import { mkdir, mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { planBodyHash, approvalHash } from "@runwield/plan-store";
import { planCommandFixture } from "./plans-command-test-fixture.ts";

test("a single Markdown file becomes an independent draft in the current Project", async () => {
    const { root, plans, run } = await planCommandFixture();
    const downloads = await mkdtemp(join(dirname(root), "downloads-"));
    const folder = join(downloads, "archived");
    await mkdir(folder);
    const path = join(folder, "My Plan.md");
    const body = "# My Plan\r\n\r\n1. Build it.  \r\n2. Test it.\r\n";
    await writeFile(path, body);
    await writeFile(join(folder, "unrelated.md"), "# Another file");
    const output = await run("import", path);
    expect(output).not.toContain("old wld");
    const saved = await plans.get("My Plan");
    expect(saved).toMatchObject({
        body,
        archived: false,
        type: "change",
        state: { status: "draft", approvedHash: null },
    });
    expect(output).toContain(`wld load-plan ${saved.id}`);
    expect(saved.parentId).toBeUndefined();
    expect(await readFile(path, "utf8")).toBe(body);
    await plans.write({
        id: saved.id,
        expectedHash: planBodyHash((await plans.get(saved.id)).body),
        body: "Saved revision",
    });
    expect(await run("import", path)).toContain(`wld load-plan ${saved.id}`);
    await unlink(path);
    expect(await run("read", saved.id, "--stdout")).toBe("Saved revision");

    await writeFile(join(root, "copied.md"), "# Copied");
    await writeFile(join(root, "ignore.md"), "# Ignore");
    await run("import", "./copied.md");
    expect((await plans.list()).map(({ name }) => name).sort()).toEqual(["My Plan", "copied"]);
    expect(await plans.list(true)).toHaveLength(0);
});

test("an archived Project file prints a read command and an external archived folder stays archived", async () => {
    const { root, plans, run } = await planCommandFixture();
    await mkdir(join(root, "archived"));
    await writeFile(join(root, "archived", "past.md"), "# Past");
    const output = await run("import", "./archived/past.md");
    const [past] = await plans.list(true);
    expect(output).toContain(`wld plans read ${past.id}`);
    expect(await run("read", past.id, "--stdout")).toBe("# Past");

    const downloads = await mkdtemp(join(dirname(root), "downloads-"));
    const folder = join(downloads, "archived", "release");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "old.md"), "# Old");
    await run("import", folder);
    expect((await plans.list(true)).map(({ name }) => name).sort()).toEqual(["old", "past"]);
});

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
    await plans.write({
        id: first.id,
        expectedHash: planBodyHash((await plans.get(first.id)).body),
        body: "Saved revision",
    });
    await run("import", docs, "--include-archived");
    expect(await readFile(source, "utf8")).toBe(body);
    expect((await plans.get(first.id)).body).toBe("Saved revision");
    expect(await plans.list()).toHaveLength(1);
    expect((await plans.list(true)).map((p) => p.name)).toEqual(["past"]);
});

test("default import preserves active and archived Epic families from docs/plans", async () => {
    const { root, plans, run } = await planCommandFixture();
    const docs = join(root, "docs", "plans");
    const epicBody =
        "---\r\nplanId: legacy-release\r\nclassification: PROJECT\r\nstatus: completed\r\n---\r\n\r\n# Release\r\n";
    const childBody = "---\nplanId: legacy-first\nstatus: approved\n---\n\n# First change\n\nKeep trailing spaces.  \n";
    const epicSource = join(docs, "release.md");
    const childSource = join(docs, "release", "01-first.md");
    const archivedEpicBody = epicBody.replace("# Release", "# Past release");
    const archivedEpicSource = join(docs, "archived", "past.md");
    const archivedChildSource = join(docs, "archived", "past", "01-first.md");
    await mkdir(join(docs, "release"), { recursive: true });
    await mkdir(join(docs, "archived", "past"), { recursive: true });
    await writeFile(epicSource, epicBody);
    await writeFile(childSource, childBody);
    await writeFile(join(docs, "release", "manual-qa.md"), "# QA checklist");
    await writeFile(archivedEpicSource, archivedEpicBody);
    await writeFile(archivedChildSource, childBody);

    await run("import");
    const epic = await plans.get("release");
    const child = await plans.get("01-first");
    expect(epic).toMatchObject({ type: "epic", body: epicBody, archived: false });
    expect(child).toMatchObject({
        type: "change",
        body: childBody,
        parentId: epic.id,
        archived: false,
    });
    expect(epic.state.status).toBe("draft");
    expect(child.state.status).toBe("draft");
    expect(epic.id).not.toBe("legacy-release");
    expect(child.id).not.toBe("legacy-first");
    expect(await plans.list()).toHaveLength(2);
    expect(await plans.list(true)).toHaveLength(0);

    await plans.write({
        id: child.id,
        expectedHash: planBodyHash((await plans.get(child.id)).body),
        body: "Saved revision",
    });
    const approved = await plans.approve(child.id, approvalHash("Saved revision"));
    await run("import", "--include-archived");
    expect(await plans.get(child.id)).toEqual(approved);
    expect(await plans.list()).toHaveLength(2);
    const archived = await plans.list(true);
    expect(archived).toHaveLength(2);
    const past = await plans.get("past");
    const pastChild = archived.find(({ parentId }) => parentId === past.id);
    expect(past).toMatchObject({
        type: "epic",
        body: archivedEpicBody,
        archived: true,
        state: { status: "draft", approvedHash: null },
    });
    if (!pastChild) throw new Error("Expected an archived child Plan");
    expect(pastChild.id).not.toBe(child.id);
    expect(await plans.get(pastChild.id)).toMatchObject({
        name: "01-first",
        type: "change",
        body: childBody,
        archived: true,
        state: { status: "draft", approvedHash: null },
    });
    expect(await readFile(epicSource, "utf8")).toBe(epicBody);
    expect(await readFile(childSource, "utf8")).toBe(childBody);
});

test("repeat folder import respects a saved Epic’s location and earlier single-file imports", async () => {
    const { root, plans, run } = await planCommandFixture();
    const docs = join(root, "docs", "plans");
    const folder = join(docs, "release");
    await mkdir(folder, { recursive: true });
    const first = join(folder, "first.md");
    await writeFile(first, "# First");
    await run("import", first);
    const saved = await plans.get("first");
    await writeFile(join(docs, "release.md"), "---\nclassification: PROJECT\n---\n# Epic");
    expect(await run("import")).toContain("previously imported separately");
    expect(await plans.get(saved.id)).toEqual(saved);
    const epic = await plans.get("release");
    await plans.archive(epic.id);
    await writeFile(join(folder, "later.md"), "# Later");
    await run("import");
    expect(await plans.get("later")).toMatchObject({ parentId: epic.id, archived: true });
    await plans.restore(epic.id);
    expect(await plans.get("later")).toMatchObject({ parentId: epic.id, archived: false });
});

test("an Epic named archived cannot claim the repository archive", async () => {
    const { root, plans, run } = await planCommandFixture();
    const docs = join(root, "docs", "plans");
    await mkdir(join(docs, "archived"), { recursive: true });
    await writeFile(join(docs, "archived.md"), "---\nclassification: PROJECT\n---\n# Epic");
    await writeFile(join(docs, "archived", "past.md"), "# Older Plan");
    await run("import", "--include-archived");
    const past = await plans.get("past");
    expect(past.archived).toBe(true);
    expect(past.parentId).toBeUndefined();
});

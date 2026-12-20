import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { env, execPath } from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { planBodyHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";
import { importNotice } from "./notice.ts";

const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));

async function fixture() {
    const root = await mkdtemp(join(getHomeDir(), "upgrade-"));
    const options = {
        cwd: root,
        env: {
            ...env,
            HOME: getHomeDir(),
            WLD_TEST_SANDBOX_HOME: getHomeDir(),
            MNEMOTECA_DB_PATH: join(root, "memories.db"),
            MNEMOTECA_FTS_ONLY: "1",
        },
    };
    const execute = promisify(execFile);
    return {
        root,
        async run(...args: string[]) {
            return (await execute(execPath, ["--no-env-file", "--no-install", cli, ...args], options)).stdout;
        },
        async memory(name: string, ...args: string[]) {
            return (await execute("mnemoteca", [...args, "--name", name], options)).stdout;
        },
    };
}

function legacyRecord(id: string, status: string) {
    return `---
kind: work_record
recordId: ${id}
createdAt: "2026-01-01T00:00:00.000Z"
status: ${status}
completionMode: verified
provenance:
  sourcePlans: [original]
---
# Historical change ${id}
`;
}

test("upgrade previews without admission, preserves draft edits and keeps historical evidence out of default search", async () => {
    const { root, run } = await fixture();
    const plansPath = join(root, "docs/plans");
    const wrPath = join(root, "docs/work-records");
    await mkdir(join(plansPath, "archived"), { recursive: true });
    await mkdir(wrPath, { recursive: true });
    await writeFile(join(plansPath, "current.md"), "---\nplanId: original\nstatus: approved\n---\n# Current");
    await writeFile(join(plansPath, "archived/old.md"), "# Old");
    const body = legacyRecord("one", "approved");
    await writeFile(join(wrPath, "completed.md"), body);
    await writeFile(join(wrPath, "pending.md"), legacyRecord("two", "pending_verification"));
    await writeFile(join(wrPath, "plain.md"), "# Plain record");
    expect(await run("import", "--dry-run", "--skip-memories")).toContain("3 Work Records");
    expect(projects.inspect(root)).toBeFalsy();
    const args = ["import", "--yes", "--skip-memories"];
    await run(...args);
    const { plans, workRecords } = openPlanStore(await projects.open(root));
    const plan = await plans.get("current");
    expect(plan.state.status).toBe("draft");
    expect((await plans.list(true)).map((entry) => entry.name)).toEqual(["old"]);
    expect(await workRecords.get("one")).toMatchObject({
        body,
        planIds: ["original"],
        archived: false,
        completionMode: "verified",
        createdAt: "2026-01-01T00:00:00.000Z",
    });
    expect(await workRecords.get("two")).toMatchObject({ archived: true });
    const search = await run("wr", "search", "Historical change");
    expect(search).toContain("completed (one)");
    expect(search).not.toContain("pending");
    await plans.write({ id: plan.id, expectedHash: planBodyHash((await plans.get(plan.id)).body), body: "Edited" });
    expect(await run(...args)).toContain("Work Records: 0 imported, 3 already saved.");
    expect((await plans.get(plan.id)).body).toBe("Edited");
    expect(await plans.list()).toHaveLength(1);
    expect(await workRecords.list(true)).toHaveLength(3);
    expect(await readFile(join(wrPath, "completed.md"), "utf8")).toBe(body);
});

test("unattended imports require explicit confirmation and conflicting records never overwrite saved work", async () => {
    const { root, run } = await fixture();
    const folder = join(root, "docs/work-records");
    await mkdir(folder, { recursive: true });
    const file = join(folder, "approved.md");
    const original = legacyRecord("existing", "approved");
    await writeFile(file, original);
    await expect(run("import", "--skip-memories")).rejects.toThrow("--yes");
    const { workRecords } = openPlanStore(await projects.open(root));
    expect(await workRecords.list(true)).toHaveLength(0);
    await run("import", "--yes", "--skip-memories");
    await writeFile(file, original + "A different record.");
    await expect(run("import", "--yes", "--skip-memories")).rejects.toThrow("conflicts with saved record");
    expect((await workRecords.get("existing")).body).toBe(original);
});

test.skipIf(!Bun.which("mnemoteca"))(
    "upgrade copies core and regular memories once and leaves the source collection intact",
    async () => {
        const { root, run, memory } = await fixture();
        const name = basename(root);
        const project = await projects.open(root);
        await memory(name, "init");
        await memory(name, "add", "Always remember", "-t", "core");
        await memory(name, "add", "One detail", "-t", "detail");
        await memory(project.id, "init");
        await memory(project.id, "add", "One detail", "-t", "detail");
        const list = (collection: string) => memory(collection, "list", "-f", "plain");
        const source = await list(name);
        expect(await run("import", "--dry-run")).toContain("1 new memory");
        expect(await list(project.id)).not.toContain("Always remember");
        await run("import", "--yes");
        expect(await memory(project.id, "list", "-t", "core", "-f", "plain")).toContain("Always remember");
        expect(await run("import", "--yes")).toContain("Nothing to import");
        const saved = await list(project.id);
        expect(saved.match(/One detail/g)).toHaveLength(1);
        expect(saved.match(/Always remember/g)).toHaveLength(1);
        expect(await list(name)).toBe(source);
        expect(await importNotice(project)).toBeUndefined();
    },
);

test.skipIf(!Bun.which("mnemoteca"))(
    "a renamed folder can import into a new Project without a pre-existing collection",
    async () => {
        const { root, run, memory } = await fixture();
        await memory("previous", "init");
        await memory("previous", "add", "Regular memory");
        expect(await run("import", "--dry-run")).toContain("--memory-source");
        await run("import", "--yes", "--memory-source", "previous");
        const project = await projects.open(root);
        expect(await memory(project.id, "list", "-f", "plain")).toContain("Regular memory");
        await expect(run("import", "--yes", "--memory-source", "global")).rejects.toThrow(
            "Choose a project memory collection",
        );
    },
);

test("the upgrade banner appears once per empty Project, including concurrent starts, and respects both Plan lists", async () => {
    const empty = await projects.open((await fixture()).root);
    const notices = await Promise.all([importNotice(empty), importNotice(empty)]);
    expect(notices.filter(Boolean)).toHaveLength(1);
    expect(notices.join("")).toContain("wld import");
    expect(await importNotice(await projects.open(empty.root))).toBeUndefined();
    expect(await importNotice(await projects.open((await fixture()).root))).toContain("wld import");
    for (const archived of [false, true]) {
        const project = await projects.open((await fixture()).root);
        await openPlanStore(project).plans.import({ body: "# Plan", name: "Plan", sourceKey: "source", archived });
        expect(await importNotice(project)).toBeUndefined();
    }
});

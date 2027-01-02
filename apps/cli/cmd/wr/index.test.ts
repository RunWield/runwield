import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env, execPath } from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";

const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));

async function run(cwd: string, args: string[], expectedCode = 0) {
    const child = Bun.spawn([execPath, "--no-env-file", "--no-install", cli, "wr", ...args], {
        cwd,
        env: { ...env, HOME: getHomeDir(), WLD_TEST_SANDBOX_HOME: getHomeDir() },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
    ]);
    assert.equal(code, expectedCode, stderr);
    return { stdout, stderr };
}

test("Work Record CLI imports Markdown, searches the saved content, and reads by Project and stable ID", async () => {
    const root = await mkdtemp(join(getHomeDir(), "work-record-cli-"));
    const outside = await mkdtemp(join(getHomeDir(), "work-record-outside-"));
    try {
        const body = "# Results\n\nA distinctive delivered change.\n";
        await writeFile(join(root, "results.md"), body);
        assert.match((await run(root, ["import", "results.md"])).stdout, /Imported Work Record results/);
        const project = await projects.open(root);
        const [record] = await openPlanStore(project).workRecords.list();
        assert.ok((await run(root, ["import", "results.md"])).stdout.includes(record.id));
        assert.equal((await run(outside, ["read", record.id, "--project", project.id, "--stdout"])).stdout, body);
        assert.ok((await run(root, ["search", "distinctive delivered"])).stdout.includes(record.id));
        assert.match((await run(outside, ["search", "distinctive delivered"])).stdout, /No Work Records found/);
    } finally {
        await Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]);
    }
});

test("Work Record CLI imports each Markdown file directly in a folder once and leaves sources intact", async () => {
    const root = await mkdtemp(join(getHomeDir(), "work-record-collection-"));
    try {
        const folder = join(root, "docs", "work-records");
        await mkdir(join(folder, "archived"), { recursive: true });
        const sources = [
            ["first.md", "# First result\n"],
            ["second.md", "# Second result\n"],
        ];
        for (const [file, body] of sources) await writeFile(join(folder, file), body);
        await writeFile(join(folder, "notes.txt"), "Not Markdown");
        await writeFile(join(folder, "archived", "old.md"), "Not a direct child");

        await run(root, ["import", "docs/work-records"]);
        const { workRecords } = openPlanStore(await projects.open(root));
        const records = await workRecords.list();
        assert.deepEqual(records.map(({ name, body }) => [name, body]).sort(), [
            ["first", "# First result\n"],
            ["second", "# Second result\n"],
        ]);
        await run(root, ["import", "docs/work-records"]);
        assert.deepEqual(await workRecords.list(), records);
        for (const [file, body] of sources) assert.equal(await readFile(join(folder, file), "utf8"), body);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("Work Record CLI archives and restores records and prunes only after confirmation", async () => {
    const root = await mkdtemp(join(getHomeDir(), "work-record-prune-"));
    try {
        const { workRecords } = openPlanStore(await projects.open(root));
        const first = await workRecords.write({ name: "cleanup", body: "Archive marker" });
        const second = await workRecords.write({ name: "active", body: "Keep this record" });
        await run(root, ["archive", first.id]);
        assert.equal((await run(root, ["search", "Archive marker"])).stdout, "[RunWield] No Work Records found.\n");
        assert.ok((await run(root, ["search", "Archive marker", "--all"])).stdout.includes(first.id));
        await run(root, ["restore", first.id]);
        assert.ok((await run(root, ["list"])).stdout.includes(first.id));
        await run(root, ["archive", first.id]);
        assert.match((await run(root, ["prune", "--dry-run", "--retention-days", "0"])).stdout, /Due: 0/);
        assert.match(
            (await run(root, ["prune", "--dry-run", "--retention-days", "0", "--keep-last", "0"])).stdout,
            /Due: 1/,
        );
        assert.equal((await workRecords.get(first.id)).archived, true);
        await run(root, ["prune", "--retention-days", "0", "--keep-last", "0"], 1);
        assert.equal((await workRecords.get(first.id)).archived, true);
        await run(root, ["prune", "--yes", "--retention-days", "0", "--keep-last", "0"]);
        await assert.rejects(() => workRecords.get(first.id), /Document not found/);
        assert.equal((await workRecords.get(second.id)).body, "Keep this record");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("Work Record CLI lists proposals and confirms or rejects a reviewed relationship", async () => {
    const root = await mkdtemp(join(getHomeDir(), "work-record-proposals-"));
    try {
        const { workRecords } = openPlanStore(await projects.open(root));
        const first = await workRecords.write({ name: "previous", body: "Original behavior" });
        const second = await workRecords.write({ name: "related", body: "Other behavior" });
        const successor = await workRecords.write({
            name: "replacement",
            body: "Replacement behavior",
            proposals: [
                { recordId: first.id, reason: "Replaced by the new behavior" },
                { recordId: second.id, reason: "May also have changed" },
            ],
        });
        assert.match((await run(root, ["supersede"])).stdout, /Replaced by the new behavior/);
        await run(root, ["supersede", successor.id.toUpperCase(), "--confirm", first.id.toUpperCase()]);
        await run(root, ["supersede", successor.id, "--reject", second.id]);
        const current = await run(root, ["list"]);
        assert.ok(!current.stdout.includes(first.id));
        assert.ok(current.stdout.includes(second.id));
        assert.ok((await run(root, ["list", "--all"])).stdout.includes(first.id));
        assert.match((await run(root, ["supersede"])).stdout, /No pending Work Record/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("Work Record backfill dry run lists only completed Plans without a record", async () => {
    const root = await mkdtemp(join(getHomeDir(), "work-record-backfill-"));
    try {
        const { plans, workRecords } = openPlanStore(await projects.open(root));
        const verified = await plans.write({ name: "completed", body: "# Complete" });
        await plans.write({ name: "draft", body: "# Draft" });
        const writer = await plans.lock(verified.id, "test");
        await plans.advance(writer, { type: "user_verify", note: "I checked it.", at: "2026-12-15T00:00:00Z" });
        await plans.unlock(writer);
        const { stdout } = await run(root, ["backfill", "--dry-run"]);
        assert.match(stdout, /1 eligible Plan/);
        assert.ok(stdout.includes(verified.id));
        assert.doesNotMatch(stdout, /draft/);
        assert.deepEqual(await workRecords.list(true), []);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("Work Record folder imports preserve identity, status, and source Plans and refuse conflicting content", async () => {
    const root = await mkdtemp(join(getHomeDir(), "wr-import-"));
    const origin = await projects.open(await mkdtemp(join(getHomeDir(), "wr-source-")));
    const source = openPlanStore(origin);
    const plan = await source.plans.write({ name: "source", body: "approved content" });
    const record = await source.workRecords.write({
        name: "evidence",
        body: "result\r\n",
        planIds: [plan.id],
        completionMode: "user_verified",
    });
    const folder = join(origin.path, "work-records", record.name);
    await run(root, ["import", folder]);
    await run(root, ["import", join(folder, "body.md")]);
    const destination = openPlanStore(await projects.open(root));
    assert.deepEqual(await destination.workRecords.list(), [record]);
    await writeFile(join(folder, "body.md"), "changed");
    await run(root, ["import", folder], 1);
    assert.deepEqual(await destination.workRecords.get(record.id), record);
});

test("CORE-WR-5: CLI search shows full ranked results while list sorts by name", async () => {
    const root = await mkdtemp(join(getHomeDir(), "work-record-cli-ranked-"));
    try {
        const { workRecords } = openPlanStore(await projects.open(root));
        const planId = crypto.randomUUID();
        const earlier = await workRecords.write({
            name: "alphabetical",
            body: "Mentions an orchard among several topics.",
        });
        const best = await workRecords.write({
            name: "top-result",
            body: "# Orchard\n\n## Summary\nThe orchard grows fruit.\n\nA second paragraph.\n\n## Notes\nExcluded notes.",
            planIds: [planId],
            completionMode: "verified",
            proposals: [{ recordId: earlier.id, reason: "Replaced" }],
        });
        await workRecords.decide(best.id, earlier.id, "confirm");
        await workRecords.archive(best.id);
        const { stdout } = await run(root, ["search", "orchard", "--all"]);
        assert(stdout.indexOf(best.id) < stdout.indexOf(earlier.id), stdout);
        assert(stdout.includes(`${best.name} (${best.id}) [archived]`));
        assert(stdout.includes(`${earlier.name} (${earlier.id}) [superseded by ${best.id}]`));
        assert(stdout.includes("completionMode: verified"));
        assert(stdout.includes(`sourcePlans: ${planId}`));
        assert(stdout.includes("Summary:\n      The orchard grows fruit.\n      \n      A second paragraph."));
        assert(!stdout.includes("Excluded notes."));
        const last = await workRecords.write({ name: "z-last", body: "An unrelated record." });
        const list = (await run(root, ["list", "--all"])).stdout;
        assert.deepEqual(
            Array.from(list.matchAll(/\(([0-9a-f-]{36})\)/g), (match) => match[1]),
            [earlier.id, best.id, last.id],
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

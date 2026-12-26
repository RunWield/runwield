import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env, execPath } from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { planBodyHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";

const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));

function spawnCli(cwd: string, ...args: string[]) {
    return Bun.spawn([execPath, "--no-env-file", "--no-install", cli, ...args], {
        cwd,
        env: { ...env, HOME: getHomeDir(), WLD_TEST_SANDBOX_HOME: getHomeDir() },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
    });
}

async function runImport(cwd: string, path: string) {
    const child = spawnCli(cwd, "plans", "import", path);
    const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
    ]);
    assert.equal(code, 0, stderr);
    return stdout;
}

test("wld reimport keeps local edits and the stable ID when a Project moves", async () => {
    const fixture = await mkdtemp(join(getHomeDir(), "import-source-"));
    const projectRoot = join(fixture, "project");
    const movedRoot = join(fixture, "moved");
    try {
        await mkdir(join(projectRoot, "archived"), { recursive: true });
        await writeFile(join(projectRoot, "archived", "decision.md"), "# Imported decision");
        assert.match(await runImport(projectRoot, "archived/decision.md"), /Imported Plan decision/);
        const project = await projects.open(projectRoot);
        const { plans } = openPlanStore(project);
        const [entry] = await plans.list(true);
        assert.ok(entry);
        assert.equal((await plans.get(entry.id)).sourceKey, "project:archived/decision.md");
        await plans.restore(entry.id);
        await plans.write({
            id: entry.id,
            expectedHash: planBodyHash((await plans.get(entry.id)).body),
            body: "# Local edits",
        });
        await rename(projectRoot, movedRoot);
        await writeFile(join(movedRoot, "archived", "decision.md"), "# Changed source");
        assert.match(await runImport(movedRoot, join(movedRoot, "archived")), /Already imported Plan decision/);
        const reopened = await projects.open(movedRoot);
        assert.equal(reopened.id, project.id);
        assert.deepEqual(
            (await plans.list()).map(({ id }) => id),
            [entry.id],
        );
        assert.deepEqual(await plans.list(true), []);
        assert.equal((await plans.get(entry.id)).body, "# Local edits");
    } finally {
        await rm(fixture, { recursive: true, force: true });
    }
});

test("wld reimport distinguishes same-named external files without storing their absolute paths", async () => {
    const fixture = await mkdtemp(join(getHomeDir(), "import-external-"));
    const projectRoot = join(fixture, "project");
    const firstRoot = join(fixture, "first");
    const secondRoot = join(fixture, "second");
    const first = join(firstRoot, "same.md");
    const second = join(secondRoot, "same.md");
    try {
        await Promise.all([projectRoot, firstRoot, secondRoot].map((path) => mkdir(path)));
        await Promise.all([writeFile(first, "# First"), writeFile(second, "# Second")]);
        await runImport(projectRoot, first);
        await runImport(projectRoot, second);
        assert.match(await runImport(projectRoot, firstRoot), /Already imported Plan same/);
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const entries = await plans.list();
        assert.equal(entries.length, 2);
        const imported = await Promise.all(entries.map(({ id }) => plans.get(id)));
        assert.deepEqual(new Set(imported.map(({ body }) => body)), new Set(["# First", "# Second"]));
        for (const plan of imported) assert.match(plan.sourceKey ?? "", /^external:[a-f0-9]{64}$/);
        assert.notEqual(imported[0].sourceKey, imported[1].sourceKey);
    } finally {
        await rm(fixture, { recursive: true, force: true });
    }
});

test("wld read leaves an unregistered folder unchanged", async () => {
    const root = await mkdtemp(join(getHomeDir(), "read-new-folder-"));
    try {
        const child = spawnCli(root, "plans", "read", "missing", "--stdout");
        const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        assert.equal(code, 1);
        assert.match(stderr, /No saved Project for this folder/);
        await assert.rejects(access(join(root, ".wld", "project.json")), { code: "ENOENT" });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test(
    "wld browser read displays only its Plan's referenced attachments with the view token",
    { timeout: 10000 },
    async () => {
        const root = await mkdtemp(join(getHomeDir(), "read-attachments-"));
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const plan = await plans.write({ name: "with-attachments", body: "# Attachments" });
        const other = await plans.write({ name: "another-plan", body: "# Other Plan" });
        const png = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+tmioAAAAASUVORK5CYII=",
            "base64",
        );
        const image = await plans.attach(plan.id, png);
        const download = await plans.attach(plan.id, new TextEncoder().encode("<script>window.active = true</script>"));
        const unreferenced = await plans.attach(plan.id, new Uint8Array([3, 4, 5]));
        const foreign = await plans.attach(other.id, new Uint8Array([6, 7, 8]));
        const body = [
            `![Screenshot](attachments/${image})`,
            `[Download](./attachments/${download})`,
            `[Other](attachments/${foreign})`,
        ].join("\n\n");
        await plans.write({ id: plan.id, expectedHash: planBodyHash((await plans.get(plan.id)).body), body });
        await plans.archive(plan.id);

        const child = spawnCli(root, "plans", "read", plan.id, "--no-open");
        const stderr = new Response(child.stderr).text();
        const reader = child.stdout.getReader();
        const decoder = new TextDecoder();
        let output = "";
        try {
            let match: RegExpExecArray | null = null;
            while (!match) {
                const chunk = await reader.read();
                if (chunk.done) throw new Error(await stderr);
                output += decoder.decode(chunk.value, { stream: true });
                match = /Plan read-only view: (https?:\/\/[^\s]+)\s/.exec(output);
            }
            const url = new URL(match[1]);
            const token = url.searchParams.get("token");
            assert.ok(token);
            assert.equal(url.hostname, "127.0.0.1");
            const page = await fetch(url);
            const html = await page.text();
            assert.match(page.headers.get("content-security-policy") ?? "", /img-src 'self'/);
            assert.ok(html.includes(`src="/attachments/${image}?token=${token}"`));
            assert.ok(html.includes(`href="/attachments/${download}?token=${token}"`));
            assert.ok(!html.includes(project.path));

            const attachment = (digest: string, tokenValue = token) =>
                fetch(new URL(`/attachments/${digest}?token=${tokenValue}`, url));
            const valid = await attachment(image);
            assert.equal(valid.status, 200);
            assert.equal(valid.headers.get("content-type"), "image/png");
            assert.deepEqual(Buffer.from(await valid.arrayBuffer()), png);
            const binary = await attachment(download);
            assert.equal(binary.headers.get("content-type"), "application/octet-stream");
            assert.match(binary.headers.get("content-disposition") ?? "", /^attachment;/);
            assert.equal(binary.headers.get("x-content-type-options"), "nosniff");
            assert.equal((await fetch(new URL(`/attachments/${image}`, url))).status, 404);
            assert.equal((await attachment(image, "bad-token")).status, 404);
            assert.equal((await attachment(foreign)).status, 404);
            assert.equal((await attachment(unreferenced)).status, 404);
            assert.equal((await attachment("..%2fbody.md")).status, 404);

            const closed = await fetch(new URL(`/api/review/exit?token=${token}`, url), { method: "POST" });
            assert.equal(closed.status, 200);
            assert.equal(await child.exited, 0, await stderr);
        } finally {
            child.kill();
            reader.releaseLock();
            await child.exited;
            await rm(root, { recursive: true, force: true });
        }
    },
);

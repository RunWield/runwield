import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { Terminal } from "bun";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env, execPath, platform } from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { planBodyHash, openPlanStore } from "@runwield/plan-store";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { openRegistry, projects } from "@runwield/projects";
import { getHomeDir } from "@runwield/resources/home";

const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));

function spawnCli(cwd: string, args: string[]) {
    return Bun.spawn([execPath, "--no-env-file", "--no-install", cli, ...args], {
        cwd,
        env: { ...env, HOME: getHomeDir(), WLD_TEST_SANDBOX_HOME: getHomeDir() },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
    });
}

async function run(cwd: string, args: string[], expectedCode = 0) {
    const child = spawnCli(cwd, args);
    const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
    ]);
    assert.equal(code, expectedCode, stderr);
    return { stdout, stderr };
}

interface PromptReply {
    prompt: string | RegExp;
    reply: string;
}

async function runInteractive(cwd: string, args: string[], replies: PromptReply[]) {
    let output = "";
    let answered = 0;
    const terminal = new Terminal({
        cols: 140,
        rows: 36,
        data(_terminal, bytes) {
            output += Buffer.from(bytes).toString();
            const next = replies[answered];
            if (!next || !output.match(next.prompt)) return;
            answered++;
            terminal.write(next.reply);
        },
    });
    const child = Bun.spawn([execPath, "--no-env-file", "--no-install", cli, ...args], {
        cwd,
        env: { ...env, HOME: getHomeDir(), WLD_TEST_SANDBOX_HOME: getHomeDir(), BUN_FEATURE_FLAG_NO_ORPHANS: "0" },
        terminal,
    });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
        assert.equal(await child.exited, 0, output);
        assert.equal(answered, replies.length, output);
        return output;
    } finally {
        clearTimeout(timeout);
        terminal.close();
    }
}

function checkout() {
    return mkdtemp(join(getHomeDir(), "plan-store-cli-"));
}

test("wld imports, lists, reads, archives, and restores Plans by stable ID", async () => {
    const root = await checkout();
    try {
        const sources = join(root, "documents");
        await mkdir(sources);
        const markdown = "# Draft Plan\n\nValidate the draft.\n";
        await writeFile(join(sources, "draft.md"), markdown);
        await writeFile(join(sources, "notes.txt"), "Ignore.");
        const imported = await run(root, ["plans", "import", sources]);
        const id = /Imported Plan draft \(([^)]+)\)/.exec(imported.stdout)?.[1];
        assert.ok(id, imported.stdout);
        assert.match((await run(root, ["plans", "list"])).stdout, new RegExp(id));
        assert.equal((await run(root, ["plans", "read", "draft", "--stdout"])).stdout, markdown);

        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "epic", type: "epic", body: "# Epic" });
        const child = await plans.write({ name: "child", parentId: epic.id, body: "# Child" });
        assert.match((await run(root, ["plans"])).stdout, /epic\/child/);

        await run(root, ["plans", "archive", epic.id]);
        assert.doesNotMatch((await run(root, ["plans"])).stdout, /epic|child/);
        assert.match((await run(root, ["plans", "archive"])).stdout, /epic\/child/);
        assert.equal((await run(root, ["plans", "read", child.id, "--stdout"])).stdout, "# Child");
        await run(root, ["plans", "restore", "epic"]);
        assert.match((await run(root, ["plans"])).stdout, new RegExp(child.id));
        assert.equal((await plans.get(child.id)).parentId, epic.id);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("wld deletes directly, previews transitive dependents, and preserves independent Work Records", async () => {
    const root = await checkout();
    try {
        const project = await projects.open(root);
        const { plans, workRecords } = openPlanStore(project);
        const base = await plans.write({ name: "base", type: "sequence", body: "# Base" });
        const child = await plans.write({ name: "child", parentId: base.id, body: "# Child" });
        const other = await plans.write({ name: "other", body: "# Unrelated prerequisite" });
        const first = await plans.write({ name: "first", body: "# First", dependencies: [child.id, other.id] });
        const last = await plans.write({ name: "last", body: "# Last", dependencies: [first.id] });
        const record = await workRecords.write({ name: "shipped", body: "# Kept record", planIds: [child.id] });
        const preview = await run(root, ["plans", "delete", base.id], 1);
        assert.match(preview.stdout, /first depends on child/);
        assert.match(preview.stdout, /last depends on first/);
        assert.match(preview.stderr, /Choose --cascade or --no-cascade/);
        assert.deepEqual((await plans.get(first.id)).dependencies, [child.id, other.id]);

        const tree = join(project.path, "worktrees", child.id);
        const staged = join(project.path, "staging", last.id);
        await mkdir(tree, { recursive: true });
        await mkdir(staged, { recursive: true });
        await writeFile(join(tree, "work.txt"), "unpublished");
        await writeFile(join(staged, "publish.txt"), "still staged");
        const registry = openRegistry(project);
        await registry.setWorktree(child.id, `worktrees/${child.id}`);
        await registry.linkSession(child.id, "kept-session");
        const destructive = await run(root, ["plans", "delete", "base", "--cascade"], 1);
        assert.match(destructive.stdout, /discard unpublished work/);
        assert.match(destructive.stdout, new RegExp(child.id));
        assert.match(destructive.stdout, new RegExp(last.id));
        assert.equal(await readFile(join(tree, "work.txt"), "utf8"), "unpublished");
        assert.equal(await readFile(join(staged, "publish.txt"), "utf8"), "still staged");

        await run(root, ["plans", "delete", "base", "--no-cascade", "--yes"]);
        assert.deepEqual((await plans.get(first.id)).dependencies, [other.id]);
        assert.deepEqual((await plans.get(last.id)).dependencies, [first.id]);
        assert.equal(await registry.get(child.id), undefined);
        await assert.rejects(readFile(join(tree, "work.txt"), "utf8"), { code: "ENOENT" });
        assert.equal((await run(root, ["wr", "read", record.id, "--stdout"])).stdout, "# Kept record");

        const newBase = await plans.write({ name: "new-base", body: "# New base" });
        await plans.write({ id: first.id, dependencies: [newBase.id, other.id] });
        await run(root, ["plans", "delete", newBase.id, "--cascade", "--yes"]);
        assert.deepEqual(
            (await plans.list()).map(({ id }) => id),
            [other.id],
        );
        await assert.rejects(readFile(join(staged, "publish.txt"), "utf8"), { code: "ENOENT" });
        assert.match((await run(root, ["wr", "search", "kept record"])).stdout, new RegExp(record.id));
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test(
    "wld lets interactive deletion cancel or take the default cascade choice",
    { skip: platform === "win32" },
    async () => {
        const root = await checkout();
        try {
            const { plans } = openPlanStore(await projects.open(root));
            const base = await plans.write({ name: "base", body: "# Base" });
            const child = await plans.write({ name: "dependent", body: "# Dependent", dependencies: [base.id] });
            const args = ["plans", "delete", base.id];
            const prompt = "Cascade deletion to dependent Plans";
            assert.match(await runInteractive(root, args, [{ prompt, reply: "cancel\r" }]), /Plan deletion canceled/);
            assert.deepEqual((await plans.get(child.id)).dependencies, [base.id]);
            assert.match(await runInteractive(root, args, [{ prompt, reply: "\r" }]), /Deleted 1 Plan/);
            assert.deepEqual((await plans.get(child.id)).dependencies, []);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    },
);

test("wld links a fresh clone to the selected saved Project", { skip: platform === "win32" }, async () => {
    const fixture = await checkout();
    const remote = "https://example.invalid/team/choice.git";
    const [firstRoot, secondRoot, clone] = ["first", "second", "clone"].map((name) => join(fixture, name));
    const configureRemote = (root: string) => {
        execFileSync("git", ["-C", root, "init", "--quiet"]);
        execFileSync("git", ["-C", root, "remote", "add", "origin", remote]);
    };
    try {
        await Promise.all([firstRoot, secondRoot, clone].map((root) => mkdir(root)));
        configureRemote(firstRoot);
        await projects.open(firstRoot);
        await projects.open(secondRoot);
        configureRemote(secondRoot);
        const second = await projects.open(secondRoot);
        const { plans } = openPlanStore(second);
        const plan = await plans.write({ name: "saved-in-second", body: "# Second project" });

        configureRemote(clone);
        const refused = await run(clone, ["plans"], 1);
        assert.match(refused.stderr, /Choose a saved Project or create a new one/);
        const output = await runInteractive(
            clone,
            ["plans"],
            [
                { prompt: "This clone matches known Projects", reply: "second" },
                { prompt: /→[^\r\n]*second/, reply: "\r" },
            ],
        );
        assert.match(output, new RegExp(plan.id));
        assert.equal((await projects.open(clone)).id, second.id);
        assert.match((await run(clone, ["plans"])).stdout, /saved-in-second/);
    } finally {
        await rm(fixture, { recursive: true, force: true });
    }
});

test("wld previews retention, prunes the whole family, and reads Work Records without a checkout", async () => {
    const root = await checkout();
    const outside = await checkout();
    try {
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "done", type: "epic", body: "# Done" });
        const child = await plans.write({ name: "child", parentId: epic.id, body: "# Child" });
        const active = await plans.write({ name: "draft", body: "# Active" });
        await run(root, ["plans", "archive", "done"]);
        assert.match((await run(root, ["plans", "prune", "--dry-run"])).stdout, /Due: 0/);
        assert.match((await run(root, ["plans", "prune", "--retention-days", "1", "--yes"])).stdout, /Due: 0/);
        assert.match((await run(root, ["plans", "prune", "--retention-days", "0", "--dry-run"])).stdout, /Due: 1/);
        assert.equal((await plans.get(child.id)).archived, true);
        await setCustomSetting("plans", { archiveRetentionDays: 0 }, "project", root);
        await run(root, ["plans", "prune", "--yes"]);
        assert.deepEqual(await plans.list(true), []);
        assert.deepEqual(
            (await plans.list()).map(({ id }) => id),
            [active.id],
        );

        const source = join(root, "record.md");
        const body = "# Ship report\n\nSearchable outcome.\n";
        await writeFile(source, body);
        const imported = await run(root, ["wr", "import", source]);
        const id = /Imported Work Record record \(([^)]+)\)/.exec(imported.stdout)?.[1];
        assert.ok(id, imported.stdout);
        assert.match((await run(root, ["wr"])).stdout, new RegExp(id));
        assert.match((await run(root, ["wr", "search", "SEARCHABLE", "outcome"])).stdout, new RegExp(id));
        assert.equal((await run(outside, ["wr", "read", id, "--project", project.id, "--stdout"])).stdout, body);
        assert.doesNotMatch((await run(outside, ["wr", "list"])).stdout, new RegExp(id));
    } finally {
        await Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]);
    }
});

test("wld serves the saved Plan in the read-only browser view", { timeout: 5000 }, async () => {
    const root = await checkout();
    const { plans } = openPlanStore(await projects.open(root));
    const plan = await plans.write({ name: "browser", body: "# Saved browser Markdown" });
    const child = spawnCli(root, ["plans", "read", plan.id, "--no-open"]);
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
        const html = await (await fetch(url)).text();
        assert.match(html, /Saved browser Markdown/);
        const exitUrl = new URL("/api/review/exit", url);
        const token = url.searchParams.get("token");
        assert.ok(token);
        exitUrl.searchParams.set("token", token);
        const closed = await fetch(exitUrl, {
            method: "POST",
            headers: { "content-type": "application/json", "x-runwield-review-token": token },
            body: JSON.stringify({ reviewType: "plan" }),
        });
        assert.equal(closed.status, 200);
        assert.equal(await child.exited, 0, await stderr);
    } finally {
        child.kill();
        reader.releaseLock();
        await rm(root, { recursive: true, force: true });
    }
});

test("wld preserves the system-directory warning and serves help without acknowledgement", async () => {
    const home = getHomeDir();
    const blocked = await run(home, ["plans"], 1);
    assert.match(blocked.stderr, /--allow-system-directory/);
    assert.match((await run(home, ["plans", "--help"])).stdout, /wld plans delete/);
    assert.match((await run(home, ["--allow-system-directory", "plans"])).stdout, /No saved plans found/);
});

test("doctor reads without creating a marker and keeps damaged Plans visible", async () => {
    const root = await checkout();
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const a = await plans.write({ name: "first", body: "draft" });
    const b = await plans.write({ name: "second", body: "proposal" });
    await plans.approve(b.id, (await plans.review(b.id)).hash);
    await writeFile(join(project.path, "plans", b.name, "body.md"), "external");
    const file = join(project.path, "plans", a.name, a.id + ".json");
    await writeFile(file, "broken");
    const marker = join(root, ".wld", "project.json");
    await rm(marker);
    const check = await run(root, ["plans", "doctor", "--check"]);
    assert.match(check.stdout, /first .*needs attention/);
    assert.match(check.stdout, /second .*changed after approval/);
    await assert.rejects(readFile(marker), { code: "ENOENT" });
    await run(root, ["plans", "doctor", "--repair"]);
    assert.equal(JSON.parse(await readFile(marker, "utf8")).id, project.id);
    assert.equal(await readFile(file, "utf8"), "broken");
});

test(
    "interactive unlock leaves the previous client in control until confirmed",
    { skip: platform === "win32" },
    async () => {
        const root = await checkout();
        const { plans } = openPlanStore(await projects.open(root));
        const plan = await plans.write({ name: "draft", body: "original" });
        const writer = await plans.lock(plan.id, "Desktop");
        const args = ["plans", "unlock", plan.id];
        await runInteractive(root, args, [{ prompt: "Desktop will lose write access", reply: "\r" }]);
        await plans.write(
            { id: plan.id, expectedHash: planBodyHash((await plans.get(plan.id)).body), body: "saved" },
            writer,
        );
        await runInteractive(root, args, [{ prompt: "Desktop will lose write access", reply: "y\r" }]);
        await assert.rejects(
            plans.write(
                { id: plan.id, expectedHash: planBodyHash((await plans.get(plan.id)).body), body: "late" },
                writer,
            ),
            /lock lost/,
        );
        assert.equal((await plans.get(plan.id)).body, "saved");
        await plans.unlock(await plans.lock(plan.id, "TUI"));
    },
);

test("a positive archive retention period removes only the older family", async () => {
    const root = await checkout();
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const older = await plans.write({ name: "expired", type: "epic", body: "old" });
    await plans.write({ name: "child", parentId: older.id, body: "child" });
    const recent = await plans.write({ name: "recent", body: "new" });
    await plans.archive(older.id);
    await plans.archive(recent.id);
    const file = join(project.path, "archive", "plans", older.name, older.id + ".json");
    const metadata = JSON.parse(await readFile(file, "utf8"));
    await writeFile(
        file,
        JSON.stringify({ ...metadata, archivedAt: new Date(Date.now() - 35 * 86400000).toISOString() }),
    );
    await run(root, ["plans", "prune", "--retention-days", "30", "--yes"]);
    assert.deepEqual(
        (await plans.list(true)).map((entry) => entry.id),
        [recent.id],
    );
});

test("browsing a fresh Project creates neither a checkout marker nor a saved Project", async () => {
    const root = await checkout();
    const before = projects.list();
    for (const args of [
        ["plans"],
        ["plans", "prune", "--dry-run"],
        ["plans", "archive", "--all", "--status", "draft"],
        ["wr"],
        ["wr", "search", "missing"],
    ])
        await run(root, args);
    await run(root, ["plans", "read", "missing", "--stdout"], 1);
    await run(root, ["wr", "read", "missing", "--stdout"], 1);
    await assert.rejects(readFile(join(root, ".wld", "project.json")), { code: "ENOENT" });
    assert.deepEqual(projects.list(), before);
});

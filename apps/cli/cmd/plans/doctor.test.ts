import { test, expect } from "bun:test";
import { lstat, mkdir, readFile, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { approvalHash } from "@runwield/plan-store";
import { openRegistry, projectGit } from "@runwield/projects";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { deliveredWorktreeFixture } from "../../../../test-support/fixtures/delivered-worktree.ts";
import { configureFixtureIdentity, git } from "../../../../test-support/git-test-fixture.ts";
import { planCommandFixture } from "./plans-command-test-fixture.ts";

test("doctor reports a missing worktree and an external change without approving edits or breaking an active writer", async () => {
    const { project, plans, run } = await planCommandFixture();
    const plan = await plans.write({ name: "approved", body: "Accepted text" });
    const approved = await plans.approve(plan.id, approvalHash(plan.body));
    const writer = await plans.lock(plan.id, "TUI");
    await openRegistry(project).setWorktree(plan.id, `worktrees/${plan.id}`);
    await writeFile(join(project.path, "plans", plan.name, "body.md"), "New instructions");
    const report = await run("doctor", "--repair");
    expect(report).toContain("changed after approval");
    expect(report).toContain("needs worktree");
    const current = await plans.checkWriter(writer);
    expect(current.body).toBe("New instructions");
    expect(current.state.approvedHash).toBe(approved.state.approvedHash);
    await plans.unlock(writer);
});

test("CORE-PUB-19: doctor repairs delivered leftovers", async () => {
    const { root, project, plans, run } = await planCommandFixture();
    await git(root, ["init", "-b", "main"]);
    await configureFixtureIdentity(root);
    await writeFile(join(root, ".gitignore"), ".wld/\n");
    await git(root, ["add", ".gitignore"]);
    await git(root, ["commit", "-m", "Project baseline"]);
    const parent = await plans.write({ name: "family", type: "epic", body: "# Epic" });
    const safe = await deliveredWorktreeFixture(project, "safe-child", parent.id);
    await plans.unlock(safe.writer);
    await plans.archive(parent.id);
    const unsafe = await deliveredWorktreeFixture(project, "local-work");
    await plans.unlock(unsafe.writer);
    await writeFile(join(unsafe.path, "keep.txt"), "untracked work\n");
    const inUse = await deliveredWorktreeFixture(project, "in-use");
    const unfinished = await plans.write({ name: "unfinished", body: "# Finish later" });
    const pending = await projectGit.prepareWorktree(project, unfinished.id, "main");
    const stage = join(project.path, "staging", safe.delivered.id);
    await git(root, ["worktree", "add", "--detach", stage, safe.commit]);

    const snapshot = async () => [
        await git(root, ["worktree", "list", "--porcelain"]),
        await git(root, ["for-each-ref", "refs/heads", "refs/runwield/plan-branches"]),
        await readFile(join(project.path, "registry.json"), "utf8"),
    ];
    const before = await snapshot();
    const report = await run("doctor");
    expect(report).toContain(`Safe to clean up: ${safe.path} (${safe.branch})`);
    expect(report).toContain(`Keep ${unsafe.path} (${unsafe.branch})`);
    expect(report).toContain(`Safe to remove publication staging checkout ${stage}`);
    expect(report).not.toContain(pending.path);
    expect(await snapshot()).toEqual(before);

    await workflowExecutionPreferences.update(root, "project", { key: "cleanupMergedWorktrees", enabled: false });
    const disabled = await run("doctor", "--repair");
    expect(disabled).not.toContain(safe.path);
    expect(disabled).not.toContain(unsafe.path);
    expect(disabled).toContain(`Removed publication staging checkout ${stage}`);
    expect((await snapshot()).slice(1)).toEqual(before.slice(1));
    expect(await git(safe.path, ["branch", "--show-current"])).toBe(safe.branch);
    await workflowExecutionPreferences.update(root, "project", { key: "cleanupMergedWorktrees", enabled: true });

    const repaired = await run("doctor", "--repair");
    expect(repaired).toContain(`Removed worktree ${safe.path}`);
    expect(repaired).toContain(`Keep ${unsafe.path}`);
    expect(repaired).toMatch(/in-use.*Skipped cleanup because the Plan is in use/);
    await expect(lstat(safe.path)).rejects.toThrow("ENOENT");
    expect(await git(root, ["branch", "--list", safe.branch, safe.planningBranch])).toBe("");
    expect((await plans.get(safe.delivered.id)).archived).toBe(true);
    expect(await safe.registry.get(safe.delivered.id)).toEqual({ sessions: [safe.sessionId] });
    expect(await readFile(join(unsafe.path, "keep.txt"), "utf8")).toBe("untracked work\n");
    expect(await git(inUse.path, ["branch", "--show-current"])).toBe(inUse.branch);
    expect(await plans.checkWriter(inUse.writer)).toMatchObject({ id: inUse.delivered.id });
    expect(await git(pending.path, ["branch", "--show-current"])).toBe(pending.branch);
    await plans.unlock(inUse.writer);
});

test("CORE-PUB-19: plain doctor does not run Git filters, hooks, or filesystem monitors", async () => {
    const { root, project, plans, run } = await planCommandFixture();
    await git(root, ["init", "-b", "main"]);
    await configureFixtureIdentity(root);
    await writeFile(join(root, ".gitattributes"), "*.txt filter=log\n");
    await git(root, ["add", ".gitattributes"]);
    await git(root, ["commit", "-m", "Project baseline"]);
    const delivered = await deliveredWorktreeFixture(project, "no-side-effects");
    await plans.unlock(delivered.writer);
    const hooks = join(root, "fixture-hooks");
    const log = join(root, "git-program-ran");
    await mkdir(hooks);
    const script = `#!/bin/sh\nprintf 'ran\\n' >> '${log}'\n`;
    const filter = join(hooks, "filter");
    await writeFile(filter, `${script}cat\n`, { mode: 0o755 });
    await writeFile(join(hooks, "post-index-change"), script, { mode: 0o755 });
    await git(root, ["config", "filter.log.clean", `"${filter}"`]);
    await git(root, ["config", "core.hooksPath", hooks]);
    const monitor = join(hooks, "monitor");
    await writeFile(monitor, script, { mode: 0o755 });
    await git(root, ["config", "core.fsmonitor", monitor]);
    const report = await run("doctor");
    expect(report).toContain(`Safe to clean up: ${delivered.path}`);
    await expect(lstat(log)).rejects.toThrow("ENOENT");
});

test("CORE-PUB-19: plain doctor leaves a shared Git index untouched", async () => {
    const { root, project, plans, run } = await planCommandFixture();
    await git(root, ["init", "-b", "main"]);
    await configureFixtureIdentity(root);
    await git(root, ["commit", "--allow-empty", "-m", "Project baseline"]);
    const delivered = await deliveredWorktreeFixture(project, "split-index");
    await plans.unlock(delivered.writer);
    await git(delivered.path, ["update-index", "--split-index"]);
    const gitDir = await git(delivered.path, ["rev-parse", "--absolute-git-dir"]);
    const shared = (await readdir(gitDir)).find((name) => name.startsWith("sharedindex."));
    expect(shared).toBeDefined();
    const file = join(gitDir, shared ?? "missing");
    const earlier = new Date("2026-01-01T00:00:00Z");
    await utimes(file, earlier, earlier);
    const report = await run("doctor");
    expect(report).toContain(`Keep ${delivered.path}`);
    expect((await lstat(file)).mtimeMs).toBe(earlier.getTime());
});

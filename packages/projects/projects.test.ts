import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { getHomeDir } from "@runwield/resources/home";
import { openRegistry, ProjectChoiceRequiredError, projectGit, projects } from "./index.ts";

let fixture: string;
let savedProjects: string;

beforeEach(async () => {
    const home = await realpath(getHomeDir());
    fixture = await mkdtemp(join(home, "project-test-"));
    savedProjects = join(getHomeDir(), ".wld", "projects");
});

afterEach(async () => {
    await Promise.all([
        rm(fixture, { recursive: true, force: true }),
        rm(savedProjects, { recursive: true, force: true }),
    ]);
});

function git(root: string, ...args: string[]) {
    execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
}

async function folder(name: string, remote?: string) {
    const root = join(fixture, name);
    await mkdir(root);
    if (remote) {
        git(root, "init");
        git(root, "remote", "add", "origin", remote);
    }
    return root;
}

function identity(root: string) {
    return join(root, ".wld", "project.json");
}

test("concurrent first opens share a Project and create one saved folder", async () => {
    const root = await folder("plain");
    const results = await Promise.all(Array.from({ length: 8 }, () => projects.open(root)));
    const first = results[0]!;
    expect(results).toEqual(Array(8).fill(first));
    expect(first).toEqual({ id: first.id, root, path: join(savedProjects, first.id) });
    expect(await readdir(savedProjects)).toEqual([first.id]);
    expect(await projects.byId(first.id)).toEqual(first);

    const nested = join(root, "nested");
    await mkdir(nested);
    expect(await projects.open(nested)).toEqual(first);
});

test("recreation verifies a recorded implementation commit and claims the expected worktree only after confirmation", async () => {
    const root = await folder("recreation");
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Test User");
    git(root, "config", "user.email", "test@example.com");
    await writeFile(join(root, "source.txt"), "base\n");
    git(root, "add", "source.txt");
    git(root, "commit", "-qm", "Base");
    function rev(cwd: string, ref: string) {
        return execFileSync("git", ["-C", cwd, "rev-parse", ref], { encoding: "utf8" }).trim();
    }
    const baseCommit = rev(root, "HEAD");
    const baselineTree = rev(root, "HEAD^{tree}");
    const project = await projects.open(root);
    const planId = "missing";
    const registry = openRegistry(project);
    const path = join(project.path, "worktrees", planId);
    const branch = `wld/${planId}`;
    git(root, "worktree", "add", "--detach", path, baseCommit);
    await writeFile(join(path, "source.txt"), "implementation\n");
    git(path, "commit", "-qam", "Implementation");
    const implementationCommit = rev(path, "HEAD");
    git(root, "worktree", "remove", path);

    const execution = { baseCommit, baselineTree, implementationCommit };
    const missing = await projectGit.inspectMissingWorktree(project, planId, execution);
    expect(missing).toMatchObject({ path, branch, startCommit: implementationCommit, keepsCommits: true });
    expect(await registry.get(planId)).toBeUndefined();
    git(root, "branch", branch, baseCommit);
    await expect(projectGit.recreateWorktree(project, planId, execution, missing!)).rejects.toThrow(
        "changed after confirmation",
    );
    expect(await registry.get(planId)).toBeUndefined();
    git(root, "branch", "-d", branch);
    git(root, "replace", implementationCommit, baseCommit);
    await projectGit.recreateWorktree(project, planId, execution, missing!);
    expect(rev(path, "HEAD")).toBe(implementationCommit);
    expect(await readFile(join(path, "source.txt"), "utf8")).toBe("implementation\n");
    git(root, "--no-replace-objects", "worktree", "remove", path);
    const existingBranch = await projectGit.inspectMissingWorktree(project, planId, execution);
    await projectGit.recreateWorktree(project, planId, execution, existingBranch!);
    expect(await readFile(join(path, "source.txt"), "utf8")).toBe("implementation\n");
    git(root, "replace", "-d", implementationCommit);
    expect(await registry.get(planId)).toMatchObject({ worktree: `worktrees/${planId}` });

    await registry.setWorktree(planId, undefined);
    await writeFile(join(path, "user.txt"), "Pending work in the surviving folder.\n");
    const unregistered = await projectGit.inspectMissingWorktree(project, planId, execution);
    expect(unregistered).toMatchObject({ path, branch, startCommit: implementationCommit });
    expect(await registry.get(planId)).toBeUndefined();
    await projectGit.recreateWorktree(project, planId, execution, unregistered!);
    expect((await projectGit.worktree(project, planId))?.path).toBe(path);
    expect(await readFile(join(path, "user.txt"), "utf8")).toBe("Pending work in the surviving folder.\n");
});

async function interruptRecreation(root: string) {
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Test User");
    git(root, "config", "user.email", "test@example.com");
    git(root, "add", ".");
    git(root, "commit", "-qm", "Base");
    const rev = (ref: string) => execFileSync("git", ["-C", root, "rev-parse", ref], { encoding: "utf8" }).trim();
    const execution = { baseCommit: rev("HEAD"), baselineTree: rev("HEAD^{tree}") };
    const project = await projects.open(root);
    const planId = "interrupted";
    const registry = openRegistry(project);
    const missing = (await projectGit.inspectMissingWorktree(project, planId, execution))!;
    const { path, branch, startCommit } = missing;
    await writeFile(join(root, ".git", "hooks", "post-checkout"), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
    await expect(projectGit.recreateWorktree(project, planId, execution, missing)).rejects.toThrow("worktree add");
    expect(await registry.get(planId)).toMatchObject({ pendingRecreationSetup: { checkoutComplete: false } });
    return {
        path,
        registry,
        planId,
        finish: () => projectGit.finishRecreationSetup(project, planId, path, branch, startCommit),
    };
}

test("R4-10: resumes a complete checkout with more than 1 MiB of committed paths", async () => {
    const root = await folder("large-tree");
    // The paths and record separators exceed the previous 1 MiB limit.
    for (let start = 0; start < 4300; start += 100) {
        await Promise.all(
            Array.from({ length: 100 }, (_, index) =>
                writeFile(join(root, `file-${start + index}`.padEnd(240, "x")), "content\n"),
            ),
        );
    }
    const { finish, registry, planId } = await interruptRecreation(root);
    await finish();
    expect((await registry.get(planId))?.pendingRecreationSetup).toBeUndefined();
});

test.skipIf(process.platform !== "linux")("R4-11: a UTF-8 lookalike cannot hide a missing committed file", async () => {
    const root = await folder("byte-paths");
    const rawName = Buffer.from([0xff]);
    await writeFile(Buffer.concat([Buffer.from(`${root}/`), rawName]), "raw name\n");
    await writeFile(join(root, "\uFFFD"), "UTF-8 name\n");
    const { path, finish, registry, planId } = await interruptRecreation(root);
    const rawFile = Buffer.concat([Buffer.from(`${path}/`), rawName]);
    await unlink(rawFile);

    await expect(finish()).rejects.toThrow("Restore the missing committed files");
    expect(await registry.get(planId)).toMatchObject({ pendingRecreationSetup: { checkoutComplete: false } });
    expect(await readFile(join(path, "\uFFFD"), "utf8")).toBe("UTF-8 name\n");
    await writeFile(rawFile, "raw name\n");
    await finish();
    expect((await registry.get(planId))?.pendingRecreationSetup).toBeUndefined();
});

test("a Git URI recovers the saved ID at a different checkout and leaves credentials out of both files", async () => {
    const oldRoot = await folder("original", "https://user:password@HOST.example/Team/Repo.git?token=secret#data");
    const old = await projects.open(oldRoot);
    expect(old.gitUri).toBe("https://host.example/Team/Repo");
    await writeFile(join(old.path, "saved.txt"), "saved work");
    expect(JSON.parse(await readFile(identity(oldRoot), "utf8"))).toEqual({ id: old.id });
    expect(await readFile(join(old.path, "project.json"), "utf8")).not.toMatch(/user|password|secret|#data/);

    await rm(oldRoot, { recursive: true });
    expect(await projects.byId(old.id)).toEqual(old);
    const newRoot = await folder("new-checkout", "someone@host.example:Team/Repo.git");
    const moved = await projects.open(newRoot);
    expect(moved).toEqual({ ...old, root: newRoot });
    expect(JSON.parse(await readFile(identity(newRoot), "utf8"))).toEqual({ id: old.id });
    expect(await readFile(join(moved.path, "saved.txt"), "utf8")).toBe("saved work");
    expect(await projects.byId(old.id)).toEqual(moved);
    expect(await projects.open(newRoot)).toEqual(moved);
});

test("relink writes only the ID and Git config tracks remote changes", async () => {
    const remote = "https://host.example/Team/Repo.git";
    const saved = await projects.open(await folder("original", remote));
    const root = await folder("replacement", remote);
    projects.relinkSync(saved.id, root);
    expect(JSON.parse(await readFile(identity(root), "utf8"))).toEqual({ id: saved.id });

    git(root, "remote", "set-url", "origin", "git@host.example:Team/Renamed.git");
    const updated = await projects.open(root);
    expect(updated.id).toBe(saved.id);
    expect(updated.gitUri).toBe("https://host.example/Team/Renamed");
    expect(await projects.byId(saved.id)).toEqual(updated);
    expect(JSON.parse(await readFile(identity(root), "utf8"))).toEqual({ id: saved.id });
});

test("opening a legacy marker drops its Git URI without copying it into a new saved record", async () => {
    const root = await folder("legacy");
    await mkdir(join(root, ".wld"));
    const legacy = { id: "existing", gitUri: "https://host.example/Team/Old" };
    await writeFile(identity(root), JSON.stringify(legacy));
    expect(projects.identify(root).id).toBe(legacy.id);
    expect(JSON.parse(await readFile(identity(root), "utf8"))).toEqual(legacy);

    const project = await projects.open(root);
    expect(project.id).toBe(legacy.id);
    expect(project.gitUri).toBeUndefined();
    expect(JSON.parse(await readFile(identity(root), "utf8"))).toEqual({ id: legacy.id });
    expect(await projects.byId(project.id)).toEqual(project);
});

test("a checkout marker keeps the ID after moving a plain folder and can restore a lost saved record", async () => {
    const origin = await folder("plain");
    const first = await projects.open(origin);
    await rm(join(first.path, "project.json"));
    const moved = join(fixture, "renamed");
    await rename(origin, moved);
    const project = await projects.open(moved);
    expect(project).toEqual({ ...first, root: moved });
    expect(await projects.byId(first.id)).toEqual(project);
});

test("a plain folder with a lost marker recovers its ID from the same path", async () => {
    const root = await folder("plain");
    const first = await projects.open(root);
    await rm(identity(root));
    expect(await projects.open(root)).toEqual(first);

    await rm(identity(root));
    const moved = join(fixture, "other");
    await rename(root, moved);
    expect((await projects.open(moved)).id).not.toBe(first.id);
    expect(await projects.byId(first.id)).toEqual(first);
});

test("a new Git URI at a previously used path gets its own Project", async () => {
    const root = await folder("plain", "ssh://git@host.example:22/Team/old.git");
    const first = await projects.open(root);
    await rm(identity(root));
    git(root, "remote", "set-url", "origin", "https://host.example/Team/new.git/");
    const second = await projects.open(root);
    expect(second.id).not.toBe(first.id);
    expect(second.gitUri).toBe("https://host.example/Team/new");
});

test("ambiguous Git matches offer saved Projects and can remember either selection", async () => {
    const remote = "https://host.example/sample.git";
    const first = await projects.open(await folder("first", remote));
    const secondRoot = await folder("second");
    const secondPlain = await projects.open(secondRoot);
    git(secondRoot, "init");
    git(secondRoot, "remote", "add", "origin", remote);
    const second = await projects.open(secondRoot);
    expect(second.id).toBe(secondPlain.id);
    expect(second.id).not.toBe(first.id);

    const chooser = await folder("chooser", remote);
    try {
        await projects.open(chooser);
        throw new Error("Expected Project choice");
    } catch (error) {
        expect(error).toBeInstanceOf(ProjectChoiceRequiredError);
        if (!(error instanceof ProjectChoiceRequiredError)) throw error;
        expect(error.root).toBe(chooser);
        expect(error.candidates).toContainEqual(first);
        expect(error.candidates).toContainEqual(second);
    }
    expect(await projects.open(chooser, { choice: second.id })).toEqual({ ...second, root: chooser });
    expect((await projects.open(chooser)).id).toBe(second.id);

    const other = await folder("other", remote);
    const fresh = await projects.open(other, { choice: "new" });
    expect([first.id, second.id]).not.toContain(fresh.id);
    expect(await projects.open(other)).toEqual(fresh);
});

test("opening a Git subfolder or linked worktree uses the primary checkout's identity", async () => {
    const root = await folder("primary", "file:///local/repo.git");
    git(
        root,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
    );
    const linked = join(fixture, "linked");
    git(root, "worktree", "add", "--detach", linked);
    const nested = join(linked, "subfolder");
    await mkdir(nested);

    const linkedProject = await projects.open(nested);
    expect(linkedProject.root).toBe(root);
    expect(linkedProject.gitUri).toBeUndefined();
    expect(await projects.open(root)).toEqual(linkedProject);
    expect(await projects.open(linked)).toEqual(linkedProject);
});

test("registry keeps concurrent updates and persists them independently from checkout availability", async () => {
    const project = await projects.open(await folder("project"));
    const registry = openRegistry(project);
    const other = openRegistry(project);
    const worktree = "worktrees/build";
    await Promise.all([
        registry.setWorktree("plan", worktree),
        registry.linkSession("plan", "first"),
        other.linkSession("plan", "second"),
        registry.linkSession("plan", "first"),
        other.linkSession("another-plan", "third"),
    ]);

    await rm(project.root, { recursive: true });
    const saved = await projects.byId(project.id);
    const reopened = openRegistry(saved!);
    const entry = await reopened.get("plan");
    expect(entry?.worktree).toBe(worktree);
    expect(entry?.sessions.toSorted()).toEqual(["first", "second"]);
    await reopened.setWorktree("plan", undefined);
    expect(await reopened.get("plan")).toEqual({ sessions: entry!.sessions });
    await reopened.remove("plan");
    expect(await reopened.get("plan")).toBeUndefined();
    expect(await reopened.get("another-plan")).toEqual({ sessions: ["third"] });
});

test("a leftover branch without a worktree does not block other Plans or lose Session links", async () => {
    const project = await projects.open(await folder("project"));
    await writeFile(
        join(project.path, "registry.json"),
        JSON.stringify({
            retired: { branch: "plan/retired", sessions: ["original"] },
            active: { worktree: "worktrees/active", branch: "plan/active", sessions: ["current"] },
        }),
    );
    const registry = openRegistry(project);
    const active = { worktree: "worktrees/active", branch: "plan/active", sessions: ["current"] };
    expect(await registry.get("active")).toEqual(active);
    expect(await registry.get("retired")).toEqual({ sessions: ["original"] });
    await registry.linkSession("retired", "later");
    const reopened = openRegistry(project);
    expect(await reopened.get("retired")).toEqual({ sessions: ["original", "later"] });
    expect(await reopened.get("active")).toEqual(active);
});

test("registry rejects invalid IDs and worktree paths outside the saved Project", async () => {
    const project = await projects.open(await folder("project"));
    const registry = openRegistry(project);
    const escaped = join(fixture, "outside");
    await mkdir(escaped);
    const worktrees = join(project.path, "worktrees");
    await mkdir(worktrees);
    await symlink(escaped, join(worktrees, "link"), "junction");

    await expect(registry.setWorktree("plan", "worktrees/link")).rejects.toThrow("Symbolic link");
    await expect(registry.setWorktree("plan", "worktrees/nested/other")).rejects.toThrow("directly inside");
    await expect(registry.setWorktree("plan", "../outside")).rejects.toThrow("directly inside");
    await expect(registry.setWorktree("plan", "C:\\outside")).rejects.toThrow("directly inside");
    await expect(registry.linkSession("plan", "../../session")).rejects.toThrow("Invalid registry ID");
    await expect(registry.get("../plan")).rejects.toThrow("Invalid registry ID");
    expect(await registry.get("plan")).toBeUndefined();
});

test("registry gives each worktree to at most one Plan under concurrent registration", async () => {
    const project = await projects.open(await folder("project"));
    const first = openRegistry(project);
    const second = openRegistry(project);
    const updates = await Promise.allSettled([
        first.setWorktree("one", "worktrees/shared"),
        second.setWorktree("two", "worktrees/Shared"),
    ]);
    expect(updates.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    const rejected = updates.find(({ status }) => status === "rejected");
    if (rejected?.status !== "rejected") throw new Error("Expected one conflicting registration");
    expect(rejected.reason).toBeInstanceOf(Error);
    expect(rejected.reason.message).toContain("already registered");
});

test("inspection matches a new checkout without rebinding or creating anything", async () => {
    const uri = "git@host.example:team/inspect.git";
    const original = await folder("original", uri);
    expect(projects.inspect(original)).toBeUndefined();
    expect(projects.list()).toEqual([]);
    expect(await readdir(original)).toEqual([".git"]);
    const saved = projects.openSync(original);
    const fresh = await folder("fresh", uri);
    const nested = join(fresh, "nested");
    await mkdir(nested);
    expect(projects.primaryRoot(nested)).toBe(fresh);
    expect(projects.inspect(nested)).toEqual({ ...saved, root: fresh });
    expect(projects.byIdSync(saved.id)).toEqual(saved);
    expect(projects.list()).toEqual([saved]);
    expect(await readdir(fresh)).not.toContain(".wld");
    expect(await projects.open(nested)).toEqual({ ...saved, root: fresh });
    expect(projects.byIdSync(saved.id)?.root).toBe(fresh);
});

test("explicit relink recovers a plain folder without a marker and protects other Projects", async () => {
    const original = await folder("original");
    const saved = projects.openSync(original);
    const other = projects.openSync(await folder("other"));
    const git = await folder("git-repository", "https://host.example/other.git");
    await writeFile(join(saved.path, "saved.txt"), "saved work");
    const moved = join(fixture, "moved");
    await rename(original, moved);
    await rm(identity(moved));

    expect(() => projects.relinkSync(saved.id, other.root)).toThrow("different Project");
    expect(() => projects.relinkSync(saved.id, git)).toThrow("different Project");
    expect(await readdir(git)).toEqual([".git"]);
    expect(projects.byIdSync(saved.id)).toEqual(saved);
    expect(projects.relinkSync(saved.id, moved)).toEqual({ ...saved, root: moved });
    expect(projects.inspect(moved)?.id).toBe(saved.id);
    expect(await readFile(join(saved.path, "saved.txt"), "utf8")).toBe("saved work");
});

test("releasing a delivered worktree compares the path and keeps Session links", async () => {
    const project = await projects.open(await folder("delivery"));
    const registry = openRegistry(project);
    await registry.addCheckout({
        id: "checkout",
        sessionId: "planning",
        targetBranch: "main",
        baseCommit: "base",
        createdAt: "2026-01-01",
    });
    await registry.bindCheckout("checkout", "change");
    await registry.setWorktreeBranch("change", "worktrees/checkout", "plan/change");
    await registry.linkSession("change", "execution");
    await expect(registry.releaseWorktree("change", "worktrees/old-checkout")).rejects.toThrow("registration changed");
    expect(await registry.get("change")).toEqual({
        worktree: "worktrees/checkout",
        branch: "plan/change",
        sessions: ["execution"],
    });
    expect((await registry.checkouts())[0]?.planId).toBe("change");
    await registry.releaseWorktree("change", "worktrees/checkout");
    expect(await registry.get("change")).toEqual({ sessions: ["execution"] });
    expect(await registry.checkouts()).toEqual([]);
});

test("named planning branches reject invalid or occupied branches before claiming a checkout", async () => {
    const root = await folder("named-planning");
    git(root, "init", "-q", "-b", "main");
    git(root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "Base");
    const project = await projects.open(root);
    const registry = openRegistry(project);
    const source = {
        sessionId: "planning",
        targetBranch: "main",
        startCommit: await projectGit.branchHead(root, "main"),
    };
    const tree = await projectGit.createPlanningCheckout(project, { ...source, planId: "first", branch: "plan/first" });
    expect((await projectGit.worktree(project, "first"))?.branch).toBe("plan/first");
    expect(() => git(root, "show-ref", "--verify", `refs/heads/wld/${tree.checkout.id}`)).toThrow();
    const registryPath = join(project.path, "registry.json");
    const checkoutPath = join(project.path, "checkouts.json");
    const before = await Promise.all([readFile(registryPath), readFile(checkoutPath)]);
    await expect(
        projectGit.createPlanningCheckout(project, { ...source, planId: "second", branch: "plan/first" }),
    ).rejects.toThrow("already checked out");
    for (const branch of ["-invalid", "HEAD"]) {
        await expect(
            projectGit.createPlanningCheckout(project, { ...source, planId: "second", branch }),
        ).rejects.toThrow("Invalid worktree branch");
        expect(await Promise.all([readFile(registryPath), readFile(checkoutPath)])).toEqual(before);
    }
    expect(await registry.get("second")).toBeUndefined();
});

test("R2-7: restores a reused planning branch at the recorded opening commit", async () => {
    const root = await folder("reused-planning");
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.com");
    git(root, "commit", "--allow-empty", "-qm", "Base");
    const startCommit = await projectGit.branchHead(root, "main");
    const branch = "plan/reused";
    git(root, "switch", "-c", branch);
    git(root, "commit", "--allow-empty", "-qm", "Saved planning work");
    const openingCommit = await projectGit.branchHead(root, branch);
    git(root, "switch", "main");
    const project = await projects.open(root);
    const tree = await projectGit.createPlanningCheckout(project, {
        sessionId: "planner",
        planId: "reused",
        targetBranch: "main",
        startCommit,
        branch,
    });
    expect(execFileSync("git", ["-C", tree.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(
        openingCommit,
    );
    const saved = (await projectGit.planningCheckoutFor(project, "reused"))!;
    expect(saved.baseCommit).toBe(openingCommit);

    git(root, "worktree", "remove", tree.path);
    git(root, "branch", "-D", branch);
    const reopened = await projectGit.openPlanningCheckout(project, saved);
    expect(reopened.path).toBe(tree.path);
    expect(reopened.branch).toBe(branch);
    expect(execFileSync("git", ["-C", reopened.path, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(
        openingCommit,
    );
});

test("R2-8: rejects both directions of a branch prefix conflict without claiming the Epic checkout", async () => {
    const root = await folder("conflicting-epic");
    git(root, "init", "-q", "-b", "main");
    git(root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "Base");
    const project = await projects.open(root);
    const registry = openRegistry(project);
    const startCommit = await projectGit.branchHead(root, "main");
    const open = (branch: string) =>
        projectGit.createPlanningCheckout(project, {
            sessionId: "architect",
            planId: "family",
            targetBranch: "main",
            startCommit,
            branch,
        });

    for (const [existing, requested] of [
        ["epic", "epic/family"],
        ["epic/family", "epic"],
    ] as const) {
        git(root, "branch", existing);
        await expect(open(requested)).rejects.toThrow();
        expect(await registry.checkouts()).toEqual([]);
        expect(await registry.get("family")).toBeUndefined();
        expect(await projectGit.branchHead(root, existing)).toBe(startCommit);
        git(root, "branch", "-d", existing);
    }
    expect((await open("epic/family")).branch).toBe("epic/family");
});

for (const [claimed, requested] of [
    ["epic/shared", "epic/shared"],
    ["epic/shared", "epic"],
    ["epic", "epic/shared"],
] as const) {
    test(`R2-8: rejects ${requested} while ${claimed} is claimed without a Git ref`, async () => {
        const root = await folder("pending-named-planning");
        git(root, "init", "-q", "-b", "main");
        git(
            root,
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "--allow-empty",
            "-qm",
            "Base",
        );
        const project = await projects.open(root);
        const registry = openRegistry(project);
        const startCommit = await projectGit.branchHead(root, "main");
        const checkout = {
            id: "first-checkout",
            sessionId: "first-session",
            pendingPlanId: "first",
            pendingBranch: claimed,
            targetBranch: "main",
            baseCommit: startCommit,
            createdAt: new Date().toISOString(),
        };
        // Pause the first request at each saved step before Git attaches its worktree.
        await registry.addCheckout(checkout);
        const requestSecond = () =>
            projectGit.createPlanningCheckout(project, {
                sessionId: "second-session",
                planId: "second",
                targetBranch: "main",
                startCommit,
                branch: requested,
            });
        for (const step of ["pending", "bound"]) {
            if (step === "bound") expect(await registry.bindCheckout(checkout.id, "first", claimed)).toBe(true);
            const before = await registry.checkouts();
            await expect(requestSecond()).rejects.toThrow(/already (claimed|registered)/);
            expect(await registry.checkouts()).toEqual(before);
            expect(await registry.get("second")).toBeUndefined();
            expect(await projectGit.worktree(project, "first")).toBeUndefined();
        }
        expect((await projectGit.prepareWorktree(project, "first", "main")).branch).toBe(claimed);
    });
}

test("branch assignment removes temporary planning and execution refs", async () => {
    const root = await folder("assign-branches");
    git(root, "init", "-q", "-b", "main");
    git(root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "Base");
    const project = await projects.open(root);
    const epic = await projectGit.createPlanningCheckout(project, {
        sessionId: "architect",
        targetBranch: "main",
        startCommit: await projectGit.branchHead(root, "main"),
        planId: "family",
    });
    const change = await projectGit.prepareWorktree(project, "change", "main");
    for (const [planId, oldBranch, newBranch] of [
        ["family", epic.branch, "epic/family"],
        ["change", change.branch, "plan/change"],
    ] as const) {
        const next = await projectGit.useWorktreeBranch(project, planId, newBranch);
        expect((await projectGit.worktree(project, planId))?.branch).toBe(newBranch);
        expect(await projectGit.branchHead(root, newBranch)).toBe(await projectGit.branchHead(root, "main"));
        expect(next.ownedBranch).toBe(newBranch);
        expect(() => git(root, "show-ref", "--verify", `refs/heads/${oldBranch}`)).toThrow();
    }
});

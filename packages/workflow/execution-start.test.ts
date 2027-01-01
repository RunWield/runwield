import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
    link,
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    readdir,
    readlink,
    rm,
    symlink,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalHash, openPlanStore, PlanInUse, planRevision } from "@runwield/plan-store";
import { captureReviewCandidate, captureWorktreeTree, openRegistry, projectGit, projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import { SetupMovedHistory, SetupNeedsCommand, workflowExecutionSetup } from "./execution-setup.ts";
import { ExecutionStartCanceled, startActiveExecutionWorkflow } from "./execution-start.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { openCheckoutWorkflow } from "./checkout.ts";
import { ensurePlanBranch } from "./plan-branch.ts";
import { finishPlanPublication, publishValidatedPlan, verifyPublication } from "./publication.ts";
import {
    preparePublicationRepair,
    PublicationConflict,
    publishExecutionWorktreeIsolated,
    sealPublicationRepair,
} from "./isolated-publication.ts";
import type { ExecutionPreparationHost } from "./host-contract.ts";
import type { ActiveExecutionWorkflow } from "./state.ts";
import type { StagingMerge } from "./validation-attempt.ts";

const directories: string[] = [];

afterEach(async () => {
    await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function git(cwd: string, ...args: string[]) {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

async function fixture(withGit = false) {
    const cwd = await mkdtemp(join(tmpdir(), "runwield-execution-start-"));
    directories.push(cwd);
    if (withGit) {
        git(cwd, "init", "-q", "-b", "main");
        git(cwd, "config", "user.name", "Test User");
        git(cwd, "config", "user.email", "test@example.com");
        await writeFile(join(cwd, "source.txt"), "before\n");
        git(cwd, "add", "source.txt");
        git(cwd, "commit", "-qm", "Initial checkout");
    }
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    async function approve(name: string, dependencies?: string[]) {
        const plan = await plans.write({ name, body: `# ${name}\n\nUpdate the source.`, dependencies });
        return await plans.approve(plan.id, approvalHash(plan.body));
    }
    return { cwd, project, plans, approve };
}

function executionHost(cwd: string, choose: ExecutionPreparationHost["requestInteraction"]): ExecutionPreparationHost {
    let workflow: ActiveExecutionWorkflow | null = null;
    return {
        cwd,
        assertLive() {},
        getActiveWorkflow: () => workflow,
        setActiveWorkflow: (next) => {
            workflow = next;
        },
        setWorkflowContext() {},
        recordPlanAssociation() {},
        emitStatus() {},
        requestInteraction: choose,
        setupInteraction: {
            requestCommand: () => Promise.resolve(null),
            emitStatus() {},
            trackCancellation: () => () => {},
        },
    };
}

async function recoverySnapshot(project: Awaited<ReturnType<typeof projects.open>>, id: string) {
    async function registryFile(file: string) {
        try {
            return await readFile(join(project.path, file), "utf8");
        } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
            throw error;
        }
    }
    return {
        plan: planRevision(await openPlanStore(project).plans.get(id)),
        registry: await registryFile("registry.json"),
        checkouts: await registryFile("checkouts.json"),
        refs: git(project.root, "show-ref"),
        worktrees: git(project.root, "worktree", "list", "--porcelain"),
    };
}

const proceed = { outcome: "selected", value: "proceed" };
const cancel = { outcome: "selected", value: "cancel" };

describe("execution with the Plan Store", () => {
    test("reuses a bound Planner checkout with no registered branch and rejects an unrelated branch", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("legacy-planner");
        const tree = await projectGit.createPlanningCheckout(project, {
            sessionId: "planning-session",
            targetBranch: "main",
            startCommit: git(cwd, "rev-parse", "HEAD"),
            planId: plan.id,
        });
        const registry = openRegistry(project);
        const entry = await registry.get(plan.id);
        await writeFile(
            join(project.path, "registry.json"),
            JSON.stringify({ [plan.id]: { ...entry, branch: undefined } }),
        );
        await writeFile(join(tree.path, "source.txt"), "planner notes\n");
        git(tree.path, "switch", "-c", "unrelated");
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id })).rejects.toThrow(
            `Restore ${tree.branch}`,
        );
        expect((await registry.get(plan.id))?.branch).toBeUndefined();
        expect((await plans.get(plan.id)).state.executionId).toBeUndefined();
        expect(git(tree.path, "branch", "--show-current")).toBe("unrelated");
        git(tree.path, "switch", tree.branch);
        const attempt = await startActiveExecutionWorkflow({ project, planId: plan.id });
        try {
            expect(attempt.executionCwd).toBe(tree.path);
            expect(attempt.worktreeBranch).toBe(tree.branch);
            expect((await registry.get(plan.id))?.branch).toBe(tree.branch);
            expect(await readFile(join(tree.path, "source.txt"), "utf8")).toBe("planner notes\n");
        } finally {
            await plans.unlock(attempt.writer!);
        }
    });
    test("checks dependencies before creating a worktree and preserves the attempt on restart", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const blocker = await approve("dependency");
        const plan = await approve("dependent", [blocker.id]);
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id })).rejects.toThrow(blocker.id);
        expect(await openRegistry(project).get(plan.id)).toBeUndefined();
        await plans.advance(await plans.lock(blocker.id, "user"), {
            type: "user_verify",
            at: new Date().toISOString(),
            note: "Checked manually.",
        });
        const first = await startActiveExecutionWorkflow({
            project,
            planId: plan.id,
            expectedRevision: planRevision(plan),
        });
        expect(first.executionId).toBeTruthy();
        expect(first.worktreeBaseBranch).toBe("main");
        expect(first.baselineTree).toBe(git(cwd, "rev-parse", "HEAD^{tree}"));
        expect(first.executionCwd).toBe(join(project.path, "worktrees", plan.id));
        expect(first.worktreeBranch).toBe("plan/dependent");
        expect(git(cwd, "branch", "--list", "wld/*")).toBe("");
        expect(await readFile(join(first.executionCwd!, "source.txt"), "utf8")).toBe("before\n");
        await writeFile(join(first.executionCwd!, "source.txt"), "after\n");
        await plans.unlock(first.writer!);
        setExactProjectCustomSetting("worktree_setup_command", "exit 7", cwd);
        const second = await startActiveExecutionWorkflow({ project, planId: plan.id });
        expect(second.executionId).toBe(first.executionId);
        expect(second.executionCwd).toBe(first.executionCwd);
        expect(second.baselineTree).toBe(first.baselineTree);
        const workflow = await openCheckoutWorkflow({ cwd, planName: plan.name, planId: plan.id });
        const attempt = await workflow.resumeSavedAttempt({ workflow: second });
        const result = await attempt.acceptCompletion({ executionReport: "Changed source file." });
        expect(result.implementationCommit).toBe(git(second.executionCwd!, "rev-parse", "HEAD"));
        expect((await plans.get(plan.id)).state).toMatchObject({
            status: "implemented",
            executionId: first.executionId,
            progress: "Changed source file.",
        });
        expect(await attempt.acceptCompletion({})).toEqual(result);
        await attempt.release();
    });

    test("CORE-EXEC-23: recreates a missing worktree and continues with its commits", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("keep-commits");
        const workflow = await openCheckoutWorkflow({ cwd, planName: plan.name, planId: plan.id });
        const first = await workflow.startOrResume();
        const { executionCwd: path, worktreeBranch: branch, writer } = first.state;
        await writeFile(join(path!, "committed.txt"), "Kept.\n");
        git(path!, "add", "committed.txt");
        git(path!, "commit", "-qm", "Save implementation");
        const tip = git(path!, "rev-parse", "HEAD");
        await writeFile(join(path!, "staged.txt"), "Lost.\n");
        git(path!, "add", "staged.txt");
        await writeFile(join(path!, "unstaged.txt"), "Also lost.\n");
        await plans.advance(writer!, { type: "progress", description: "Old progress" });
        await plans.saveValidationCheckpoint(writer!, "old checkpoint", planRevision(await plans.get(plan.id)));
        await rm(path!, { recursive: true });

        let acceptedDefault = false;
        const next = await startActiveExecutionWorkflow({
            project,
            planId: plan.id,
            writer,
            host: executionHost(cwd, ({ prompt, options }) => {
                expect(prompt).toContain(path!);
                expect(prompt).toContain("cannot recover uncommitted changes");
                expect(prompt).toContain(`Commits on ${branch} since the saved baseline are kept.`);
                expect(options[0]?.label).toStartWith("Yes");
                expect(options[0]?.value).toBe("proceed");
                acceptedDefault = true;
                return Promise.resolve({ outcome: "selected", value: options[0]!.value });
            }),
        });
        try {
            expect(acceptedDefault).toBe(true);
            expect(next).toMatchObject({
                executionStarted: true,
                executionCwd: path,
                worktreeBranch: branch,
                baselineTree: first.state.baselineTree,
                worktreeBaseCommit: first.state.worktreeBaseCommit,
            });
            expect(next.executionId).not.toBe(first.state.executionId);
            expect(await readFile(join(path!, "committed.txt"), "utf8")).toBe("Kept.\n");
            await expect(lstat(join(path!, "staged.txt"))).rejects.toMatchObject({ code: "ENOENT" });
            await expect(lstat(join(path!, "unstaged.txt"))).rejects.toMatchObject({ code: "ENOENT" });
            expect(git(path!, "diff", "--cached", "--name-only")).toBe("");
            expect(git(path!, "rev-parse", "HEAD")).toBe(tip);
            await expect(first.acceptCompletion({ executionReport: "Old completion" })).rejects.toThrow(
                /attempt|execution/i,
            );
            const saved = await plans.get(plan.id);
            expect(saved.state.progress).toBeNull();
            expect(saved.validationCheckpoint).toBeUndefined();
        } finally {
            await plans.unlock(next.writer!);
        }
    });

    test("CORE-EXEC-23: recreates a worktree whose registration was removed", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("missing-registration");
        const registry = openRegistry(project);
        const tree = await projectGit.createPlanningCheckout(project, {
            planId: plan.id,
            sessionId: "planner-session",
            targetBranch: "main",
            startCommit: git(cwd, "rev-parse", "HEAD"),
        });
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        await plans.unlock(first.writer!);
        await writeFile(join(tree.path, "old-planning-branch.txt"), "Keep on the old branch.\n");
        git(tree.path, "add", "old-planning-branch.txt");
        git(tree.path, "commit", "-qm", "Save work on the old planning branch");
        const tip = git(tree.path, "rev-parse", "HEAD");
        await rm(tree.path, { recursive: true });
        const links = (await registry.get(plan.id))!.sessions;
        await writeFile(join(project.path, "registry.json"), JSON.stringify({ [plan.id]: { sessions: links } }));
        await writeFile(join(project.path, "checkouts.json"), "{}\n");

        let acceptedDefault = false;
        const next = await startActiveExecutionWorkflow({
            project,
            planId: plan.id,
            host: executionHost(cwd, ({ prompt, options }) => {
                expect(prompt).toContain("Work starts again from the saved baseline.");
                expect(options[0]?.value).toBe("proceed");
                acceptedDefault = true;
                return Promise.resolve({ outcome: "selected", value: options[0]!.value });
            }),
        });
        try {
            expect(acceptedDefault).toBe(true);
            expect(next.executionId).not.toBe(first.executionId);
            expect(next.baselineTree).toBe(first.baselineTree);
            expect(next.executionCwd).toBe(join(project.path, "worktrees", plan.id));
            expect(git(next.executionCwd!, "branch", "--show-current")).toBe(`wld/${plan.id}`);
            expect(git(next.executionCwd!, "rev-parse", "HEAD")).toBe(first.worktreeBaseCommit!);
            expect(git(cwd, "rev-parse", `refs/heads/${tree.branch}`)).toBe(tip);
            expect((await registry.get(plan.id))?.sessions).toEqual(links);
        } finally {
            await plans.unlock(next.writer!);
        }
    });

    test("CORE-EXEC-23: reconnects a named planning worktree after losing its registration", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("lost-named-registration");
        const startCommit = git(cwd, "rev-parse", "HEAD");
        const { branch } = await ensurePlanBranch({
            projectRoot: cwd,
            planId: plan.id,
            planName: plan.name,
            sourceCommit: startCommit,
        });
        const tree = await projectGit.createPlanningCheckout(project, {
            planId: plan.id,
            sessionId: "planner-session",
            targetBranch: "main",
            startCommit,
            branch,
        });
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        await plans.unlock(first.writer!);
        const registry = openRegistry(project);
        await writeFile(join(tree.path, "source.txt"), "committed work\n");
        git(tree.path, "commit", "-qam", "Keep this commit");
        const tip = git(tree.path, "rev-parse", "HEAD");
        await writeFile(join(tree.path, "notes.txt"), "pending work\n");
        await registry.setWorktree(plan.id, undefined);
        let confirmed = false;
        const next = await startActiveExecutionWorkflow({
            project,
            planId: plan.id,
            host: executionHost(cwd, () => {
                confirmed = true;
                return Promise.resolve(proceed);
            }),
        });
        try {
            expect(confirmed).toBe(true);
            expect(next.executionId).not.toBe(first.executionId);
            expect(next.baselineTree).toBe(first.baselineTree);
            expect(next.executionCwd).toBe(tree.path);
            expect(next.worktreeBranch).toBe(branch);
            expect((await registry.get(plan.id))?.branch).toBe(branch);
            expect(git(tree.path, "rev-parse", "HEAD")).toBe(tip);
            expect(await readFile(join(tree.path, "notes.txt"), "utf8")).toBe("pending work\n");
        } finally {
            await plans.unlock(next.writer!);
        }
    });

    test("CORE-EXEC-23: R6-12 recreates a sparse worktree at the confirmed commit", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        await mkdir(join(cwd, "excluded"));
        await writeFile(join(cwd, "excluded", "tracked.txt"), "Outside the sparse checkout.\n");
        git(cwd, "add", "excluded");
        git(cwd, "commit", "-qm", "Add a path to exclude");
        git(cwd, "sparse-checkout", "set", "--no-cone", "/source.txt");
        const plan = await approve("sparse-recreation");
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        const path = first.executionCwd!;
        await plans.unlock(first.writer!);
        git(cwd, "worktree", "remove", "--", path);

        const host = executionHost(cwd, () => Promise.resolve(proceed));
        const next = await startActiveExecutionWorkflow({ project, planId: plan.id, host });
        await plans.unlock(next.writer!);
        expect(next).toMatchObject({ executionStarted: true, executionCwd: path, worktreeRecreated: true });
        expect(next.executionId).not.toBe(first.executionId);
        expect(git(path, "rev-parse", "HEAD")).toBe(first.worktreeBaseCommit!);
        expect(await readFile(join(path, "source.txt"), "utf8")).toBe("before\n");
        await expect(lstat(join(path, "excluded", "tracked.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    });

    test.skipIf(process.platform === "win32")(
        "CORE-EXEC-23: R6-13 indexes a reconnected worktree without repeating setup",
        async () => {
            const { cwd, project, plans, approve } = await fixture(true);
            await writeFile(join(cwd, ".git", "info", "exclude"), "installed.txt\nindexed.txt\n");
            setExactProjectCustomSetting("worktree_setup_command", "echo setup >> installed.txt", cwd);
            const plan = await approve("reconnect-prepared");
            const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
            const path = first.executionCwd!;
            await plans.unlock(first.writer!);
            await openRegistry(project).setWorktree(plan.id, undefined);

            const bin = join(cwd, "bin");
            await mkdir(bin);
            await writeFile(
                join(bin, "cymbal"),
                '#!/bin/sh\n[ "$1 $2" = "index ." ] && echo indexed >> indexed.txt\n',
                {
                    mode: 0o755,
                },
            );
            const host = executionHost(cwd, () => Promise.resolve(proceed));
            const next = await withProcessGlobalTestLock(async () => {
                const previous = process.env.PATH;
                process.env.PATH = `${bin}:${previous ?? ""}`;
                try {
                    return await startActiveExecutionWorkflow({ project, planId: plan.id, host });
                } finally {
                    if (previous === undefined) delete process.env.PATH;
                    else process.env.PATH = previous;
                }
            });
            await plans.unlock(next.writer!);
            expect(next).toMatchObject({ executionStarted: true, executionCwd: path, worktreeRecreated: true });
            expect(await readFile(join(path, "installed.txt"), "utf8")).toBe("setup\n");
            expect(await readFile(join(path, "indexed.txt"), "utf8")).toBe("indexed\n");
        },
    );

    for (const choice of ["select No", "close the question"]) {
        test(`CORE-EXEC-24: declining recreation changes nothing (${choice})`, async () => {
            const { cwd, project, plans, approve } = await fixture(true);
            const plan = await approve("decline-recreation");
            const worktree = await projectGit.createPlanningCheckout(project, {
                planId: plan.id,
                sessionId: "planner-session",
                targetBranch: "main",
                startCommit: git(cwd, "rev-parse", "HEAD"),
            });
            const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
            await rm(worktree.path, { recursive: true });
            const before = await recoverySnapshot(project, plan.id);
            let answered = false;
            await expect(
                startActiveExecutionWorkflow({
                    project,
                    planId: plan.id,
                    existingExecution: first,
                    host: executionHost(cwd, ({ prompt, options }) => {
                        expect(prompt).toContain(worktree.path);
                        const no = options.find(({ label }) => label.startsWith("No,"));
                        expect(no).toBeDefined();
                        answered = true;
                        return Promise.resolve(
                            choice === "select No"
                                ? { outcome: "selected", value: no!.value }
                                : { outcome: "canceled" },
                        );
                    }),
                }),
            ).rejects.toBeInstanceOf(ExecutionStartCanceled);
            expect(answered).toBe(true);
            expect(await recoverySnapshot(project, plan.id)).toEqual(before);
            await expect(lstat(worktree.path)).rejects.toMatchObject({ code: "ENOENT" });
            await plans.unlock(await plans.lock(plan.id, "another client"));
        });
    }

    for (const problem of [
        "unrelated destination",
        "locked worktree",
        "checked out elsewhere",
        "diverged branch",
        "missing base",
        "different baseline tree",
        "publication staging",
        "outside the Project",
    ]) {
        test(`does not offer to recreate an unsafe worktree (${problem})`, async () => {
            const { cwd, project, plans, approve } = await fixture(true);
            const plan = await approve("unsafe-recreation");
            const path = join(project.path, "worktrees", plan.id);
            const branch = "plan/unsafe-recreation";
            const baseCommit = git(cwd, "rev-parse", "HEAD");
            const baseTree = git(cwd, "rev-parse", "HEAD^{tree}");
            const missing = "a".repeat(baseCommit.length);
            if (problem === "missing base" || problem === "different baseline tree") {
                const writer = await plans.lock(plan.id, "saved execution");
                await plans.start(writer, undefined, {
                    mode: "worktree",
                    baseBranch: "main",
                    baseCommit: problem === "missing base" ? missing : baseCommit,
                    baselineTree: problem === "different baseline tree" ? missing : baseTree,
                });
                await plans.unlock(writer);
            } else {
                const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
                await plans.unlock(first.writer!);
                if (problem === "locked worktree") git(cwd, "worktree", "lock", "--reason", "external drive", path);
                await rm(path, { recursive: true });
            }
            let expected: string;
            switch (problem) {
                case "unrelated destination":
                    await openRegistry(project).setWorktree(plan.id, undefined);
                    await mkdir(path);
                    await writeFile(join(path, "valuable.txt"), "Preserve me.\n");
                    expected = `The destination ${path} is not a verified Project worktree`;
                    break;
                case "locked worktree":
                    expected = `Git worktree ${path} is locked`;
                    break;
                case "checked out elsewhere": {
                    const other = join(cwd, "other");
                    git(cwd, "worktree", "remove", "--", path);
                    git(cwd, "worktree", "add", "--", other, branch);
                    expected = `Branch ${branch} is already checked out`;
                    break;
                }
                case "diverged branch":
                    git(
                        cwd,
                        "update-ref",
                        `refs/heads/${branch}`,
                        git(cwd, "commit-tree", baseTree, "-m", "Independent root"),
                    );
                    expected = `Branch ${branch} does not contain saved base commit ${baseCommit}`;
                    break;
                case "missing base":
                    expected = `Saved base commit ${missing} is missing`;
                    break;
                case "different baseline tree":
                    expected = `does not match baseline tree ${missing}`;
                    break;
                case "outside the Project": {
                    await symlink(cwd, path, "junction");
                    expected = `Symbolic link in storage path: ${path}`;
                    break;
                }
                default: {
                    const staging = join(project.path, "staging", plan.id);
                    await mkdir(staging, { recursive: true });
                    expected = "Continue publication recovery";
                }
            }
            const before = await recoverySnapshot(project, plan.id);
            await expect(
                startActiveExecutionWorkflow({
                    project,
                    planId: plan.id,
                    host: executionHost(cwd, () => {
                        throw new Error("Recovery must not ask");
                    }),
                }),
            ).rejects.toThrow(expected);
            expect(await recoverySnapshot(project, plan.id)).toEqual(before);
            if (problem === "unrelated destination")
                expect(await readFile(join(path, "valuable.txt"), "utf8")).toBe("Preserve me.\n");
        });
    }

    test("requires a host that can confirm recreation", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("unattended-recreation");
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        await plans.unlock(first.writer!);
        await rm(first.executionCwd!, { recursive: true });
        const before = await recoverySnapshot(project, plan.id);
        for (const host of [undefined, executionHost(cwd, () => Promise.resolve({ outcome: "unsupported" }))]) {
            await expect(startActiveExecutionWorkflow({ project, planId: plan.id, host })).rejects.toThrow(
                `The worktree at ${first.executionCwd} is missing. Load the Plan in wld and choose Resume execution.`,
            );
            expect(await recoverySnapshot(project, plan.id)).toEqual(before);
        }
    });

    test("retries setup after recreating a worktree", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("setup-after-recreation");
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        await plans.unlock(first.writer!);
        await rm(first.executionCwd!, { recursive: true });
        await writeFile(join(cwd, ".git", "info", "exclude"), "installed.txt\n");
        setExactProjectCustomSetting("worktree_setup_command", "exit 7", cwd);
        const acceptingHost = executionHost(cwd, () => Promise.resolve(proceed));
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id, host: acceptingHost })).rejects.toThrow(
            "failed (exit 7)",
        );
        const restarted = await plans.get(plan.id);
        expect(restarted.state.executionId).not.toBe(first.executionId);
        const host = executionHost(cwd, () => {
            throw new Error("Recreation must not ask again");
        });
        host.setupInteraction.requestCommand = ({ defaultValue }) => {
            expect(defaultValue).toBe("exit 7");
            return Promise.resolve("echo run >> installed.txt; echo adjusted > source.txt");
        };
        const next = await startActiveExecutionWorkflow({ project, planId: plan.id, host });
        expect(next.executionStarted).toBe(true);
        expect(next.executionId).toBe(restarted.state.executionId);
        expect(next.setupHookAdjustment?.files).toEqual(["source.txt"]);
        expect(next.baselineTree).toBe(first.baselineTree);
        await plans.unlock(next.writer!);
        const resumed = await startActiveExecutionWorkflow({ project, planId: plan.id });
        expect(await readFile(join(next.executionCwd!, "installed.txt"), "utf8")).toBe("run\n");
        expect(resumed.executionId).toBe(next.executionId);
        expect(resumed.setupHookAdjustment).toEqual(next.setupHookAdjustment);
        await plans.unlock(resumed.writer!);
    });

    test("retries setup when it was canceled before writing a receipt", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("setup-canceled-after-recreation");
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        await plans.unlock(first.writer!);
        await rm(first.executionCwd!, { recursive: true });
        const hooks = join(cwd, ".git", "hooks");
        await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        const acceptingHost = executionHost(cwd, () => Promise.resolve(proceed));
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id, host: acceptingHost })).rejects.toThrow(
            "Worktree setup canceled",
        );
        const host = executionHost(cwd, () => {
            throw new Error("Recreation must not ask again");
        });
        let asked = false;
        host.setupInteraction.requestCommand = () => {
            asked = true;
            return Promise.resolve("");
        };
        const next = await startActiveExecutionWorkflow({ project, planId: plan.id, host });
        expect(asked).toBe(true);
        expect(next.executionStarted).toBe(true);
        expect(next.worktreeRecreated).toBe(true);
        await plans.unlock(next.writer!);
        const resumed = await startActiveExecutionWorkflow({ project, planId: plan.id });
        expect(resumed.executionId).toBe(next.executionId);
        expect(resumed.worktreeRecreated).toBeUndefined();
        await plans.unlock(resumed.writer!);
    });

    test("recreation keeps the confirmed implementation commit when Git cannot create the branch on the first try", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("interrupted-branch-creation");
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        const path = first.executionCwd!;
        const branch = first.worktreeBranch!;
        await writeFile(join(path, "source.txt"), "kept implementation\n");
        git(path, "commit", "-qam", "Implement");
        const tip = git(path, "rev-parse", "HEAD");
        await plans.advance(first.writer!, { type: "implement", commit: tip });
        const draft = await plans.advance(first.writer!, { type: "return_to_planning" });
        await plans.unlock(first.writer!);
        await plans.approve(plan.id, approvalHash(draft.body));
        git(cwd, "worktree", "remove", "--", path);
        git(cwd, "branch", "-D", "--", branch);
        const lock = join(cwd, ".git", "refs", "heads", `${branch}.lock`);
        await mkdir(join(cwd, ".git", "refs", "heads", "plan"), { recursive: true });
        await writeFile(lock, "");
        const host = executionHost(cwd, () => Promise.resolve(proceed));
        const before = await plans.get(plan.id);
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id, host })).rejects.toThrow(".lock");
        expect((await plans.get(plan.id)).state.executionId).not.toBe(before.state.executionId);
        await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
        await rm(lock);

        const next = await startActiveExecutionWorkflow({ project, planId: plan.id, host });
        await plans.unlock(next.writer!);
        expect(git(path, "rev-parse", "HEAD")).toBe(tip);
        expect(await readFile(join(path, "source.txt"), "utf8")).toBe("kept implementation\n");
    });

    test.each(["ordinary", "assume-unchanged"])("R2-7: retry waits for missing files (%s)", async (entry) => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("incomplete-checkout");
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        const path = first.executionCwd!;
        await plans.unlock(first.writer!);
        git(cwd, "worktree", "remove", "--", path);
        const hook = join(cwd, ".git", "hooks", "post-checkout");
        const mark = entry === "assume-unchanged" ? "git update-index --assume-unchanged source.txt || exit 1\n" : "";
        await writeFile(hook, `#!/bin/sh\n${mark}rm source.txt\nexit 7\n`, { mode: 0o755 });
        const host = executionHost(cwd, () => Promise.resolve(proceed));
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id, host })).rejects.toThrow("worktree add");
        expect(git(path, "rev-parse", "HEAD")).toBe(first.worktreeBaseCommit!);
        await expect(lstat(join(path, "source.txt"))).rejects.toMatchObject({ code: "ENOENT" });
        await writeFile(join(path, "local.txt"), "Keep this edit.\n");
        const before = await recoverySnapshot(project, plan.id);

        await expect(startActiveExecutionWorkflow({ project, planId: plan.id })).rejects.toThrow(
            "Restore the missing committed files",
        );
        expect(await recoverySnapshot(project, plan.id)).toEqual(before);
        expect(await readFile(join(path, "local.txt"), "utf8")).toBe("Keep this edit.\n");
        await rm(hook);
        if (entry === "assume-unchanged") git(path, "update-index", "--no-assume-unchanged", "source.txt");
        git(path, "restore", "--source=HEAD", "--worktree", "--", "source.txt");
        const next = await startActiveExecutionWorkflow({ project, planId: plan.id });
        await plans.unlock(next.writer!);
        expect(next.executionStarted).toBe(true);
        expect(await readFile(join(path, "source.txt"), "utf8")).toBe("before\n");
    });

    test("recreation does not start if setup switches branches at the confirmed commit", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("setup-switches-branch");
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        const path = first.executionCwd!;
        const commit = git(path, "rev-parse", "HEAD");
        await plans.unlock(first.writer!);
        git(cwd, "worktree", "remove", "--", path);
        git(cwd, "branch", "other", commit);
        setExactProjectCustomSetting("worktree_setup_command", "git switch other", cwd);
        const host = executionHost(cwd, () => Promise.resolve(proceed));

        // Shared setup rejects a branch change before recreation reaches its final checkout check.
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id, host })).rejects.toBeInstanceOf(
            SetupMovedHistory,
        );
        expect(git(path, "branch", "--show-current")).toBe("other");
        expect(git(path, "rev-parse", "HEAD")).toBe(commit);
        expect(host.getActiveWorkflow()).toBeNull();
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id })).rejects.toThrow(
            `Restore ${first.worktreeBranch} to continue`,
        );
        git(path, "switch", first.worktreeBranch!);
        host.setupInteraction.requestCommand = () => Promise.resolve("");
        const next = await startActiveExecutionWorkflow({ project, planId: plan.id, host });
        await plans.unlock(next.writer!);
        expect(next.worktreeBranch).toBe(first.worktreeBranch!);
        expect(next.worktreeRecreated).toBe(true);
    });

    test("recreation retries the captured Project files before starting execution", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("interrupted-project-files");
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        const path = first.executionCwd!;
        await plans.unlock(first.writer!);
        git(cwd, "worktree", "remove", "--", path);
        await mkdir(join(cwd, "docs"));
        await writeFile(join(cwd, "docs", "domain-language.md"), "Captured guidance.\n");
        const hook = join(cwd, ".git", "hooks", "post-checkout");
        await writeFile(hook, "#!/bin/sh\nmkdir -p docs\necho 'Keep these edits' > docs/domain-language.md\n", {
            mode: 0o755,
        });
        const host = executionHost(cwd, () => Promise.resolve(proceed));
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id, host })).rejects.toThrow(
            "Project setup changed during worktree creation",
        );
        const doc = join(path, "docs", "domain-language.md");
        expect(await readFile(doc, "utf8")).toBe("Keep these edits\n");
        await writeFile(join(cwd, "docs", "domain-language.md"), "Later Project edit.\n");
        await rm(doc);
        const restarted = await plans.get(plan.id);
        const next = await startActiveExecutionWorkflow({
            project,
            planId: plan.id,
            host: executionHost(cwd, () => {
                throw new Error("Recreation must not ask again");
            }),
        });
        await plans.unlock(next.writer!);
        expect(next.executionId).toBe(restarted.state.executionId);
        expect(await readFile(doc, "utf8")).toBe("Captured guidance.\n");
    });

    test("recreation does not take a held Plan off hold when the worktree is missing", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("held-without-worktree");
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        await plans.advance(first.writer!, { type: "set_status", status: "on_hold" });
        await plans.unlock(first.writer!);
        await rm(first.executionCwd!, { recursive: true });
        const before = await recoverySnapshot(project, plan.id);
        const host = executionHost(cwd, () => {
            throw new Error("A held Plan must not offer recreation");
        });
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id, host })).rejects.toThrow(
            "The saved worktree is missing. Recover the worktree before resuming.",
        );
        expect(await recoverySnapshot(project, plan.id)).toEqual(before);
    });

    test("recreation rejects a branch that moves during Git worktree creation, including on retry", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("branch-race-on-recreation");
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        const path = first.executionCwd!;
        const confirmedTip = git(path, "rev-parse", "HEAD");
        await plans.unlock(first.writer!);
        git(cwd, "worktree", "remove", "--", path);
        git(cwd, "commit", "--allow-empty", "-qm", "Unconfirmed commit");
        const otherTip = git(cwd, "rev-parse", "HEAD");
        const hook = join(cwd, ".git", "hooks", "post-checkout");
        await writeFile(hook, `#!/bin/sh\ngit update-ref HEAD ${otherTip}\n`, { mode: 0o755 });
        const host = executionHost(cwd, () => Promise.resolve(proceed));
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id, host })).rejects.toThrow(
            "changed after confirmation",
        );
        expect(git(path, "rev-parse", "HEAD")).toBe(otherTip);
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id })).rejects.toThrow(
            "changed after confirmation",
        );
        git(path, "update-ref", "HEAD", confirmedTip, otherTip);
        const next = await startActiveExecutionWorkflow({ project, planId: plan.id });
        await plans.unlock(next.writer!);
        expect(next.executionStarted).toBe(true);
    });

    test("restores the planning checkout before first execution without asking about recreation", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("first-start-without-planning-folder");
        const checkout = await projectGit.createPlanningCheckout(project, {
            planId: plan.id,
            sessionId: "planner-session",
            targetBranch: "main",
            startCommit: git(cwd, "rev-parse", "HEAD"),
        });
        git(cwd, "worktree", "remove", "--", checkout.path);
        const started = await startActiveExecutionWorkflow({ project, planId: plan.id });
        expect(started.executionCwd).toBe(checkout.path);
        expect(started.worktreeBranch).toBe(checkout.branch);
        expect(started.executionStarted).toBe(true);
        await plans.unlock(started.writer!);
    });

    test("asks again if recreation stops after the attempt restarts", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("interrupted-recreation");
        const first = await startActiveExecutionWorkflow({ project, planId: plan.id });
        await rm(first.executionCwd!, { recursive: true });
        const before = await plans.get(plan.id);
        const restarted = await plans.restartExecution(first.writer!, planRevision(before), first.worktreeBaseCommit!);
        await plans.unlock(first.writer!);
        let asked = false;
        const next = await startActiveExecutionWorkflow({
            project,
            planId: plan.id,
            host: executionHost(cwd, () => {
                asked = true;
                return Promise.resolve(proceed);
            }),
        });
        expect(asked).toBe(true);
        expect(next.executionId).not.toBe(restarted.state.executionId);
        expect(next.executionCwd).toBe(first.executionCwd);
        await plans.unlock(next.writer!);
    });

    for (const autoMerge of [false, true]) {
        test(`first execution reuses and refreshes the saved login checkout with automatic merge ${autoMerge ? "on" : "off"}`, async () => {
            const { cwd, project, plans } = await fixture(true);
            git(cwd, "switch", "-qc", "feature/login");
            await writeFile(join(cwd, "login.txt"), "login source\n");
            git(cwd, "add", "login.txt");
            git(cwd, "commit", "-qm", "Start login branch");
            const source = git(cwd, "rev-parse", "HEAD");
            const remote = await mkdtemp(join(tmpdir(), "runwield-refresh-remote-"));
            directories.push(remote);
            git(remote, "init", "--bare", "-q");
            git(cwd, "remote", "add", "origin", remote);
            git(cwd, "push", "-u", "origin", "feature/login");
            const plan = await plans.write({
                name: "login",
                body: "Improve login.",
                settings: { classification: "PLANNED_CHANGE", targetBranch: "feature/login" },
            });
            const tree = await projectGit.createPlanningCheckout(project, {
                sessionId: "planning-session",
                startCommit: source,
                targetBranch: "feature/login",
                planId: plan.id,
            });
            await plans.approve(plan.id, approvalHash(plan.body));
            await workflowExecutionPreferences.update(cwd, "project", {
                key: "autoMergePlansIntoTargetBranch",
                enabled: autoMerge,
            });
            await writeFile(join(tree.path, "login.txt"), "staged login\n");
            git(tree.path, "add", "login.txt");
            await writeFile(join(tree.path, "login.txt"), "unstaged login\n");
            await writeFile(join(tree.path, "pending.txt"), "untracked login\n");
            const publisher = await mkdtemp(join(tmpdir(), "runwield-refresh-publisher-"));
            directories.push(publisher);
            git(publisher, "clone", "-q", "-b", "feature/login", remote, ".");
            git(publisher, "config", "user.name", "Test Publisher");
            git(publisher, "config", "user.email", "publisher@example.com");
            await writeFile(join(publisher, "incoming.txt"), "new remote code\n");
            git(publisher, "add", "incoming.txt");
            git(publisher, "commit", "-qm", "Advance login target");
            git(publisher, "push", "-q");
            const incoming = git(publisher, "rev-parse", "HEAD");
            let expectedHead = incoming;
            if (autoMerge) {
                git(cwd, "pull", "--ff-only", "origin", "feature/login");
                await writeFile(join(cwd, "local-ahead.txt"), "local-only target commit\n");
                git(cwd, "add", "local-ahead.txt");
                git(cwd, "commit", "-qm", "Keep local target work");
                expectedHead = git(cwd, "rev-parse", "HEAD");
            }
            git(cwd, "switch", "-q", "main");
            const main = git(cwd, "rev-parse", "HEAD");
            await writeFile(join(cwd, "source.txt"), "primary edits\n");
            git(cwd, "add", "source.txt");

            const workflow = await openCheckoutWorkflow({ cwd, planName: plan.name, planId: plan.id });
            const attempt = await workflow.startOrResume();
            const { executionCwd, executionId, writer, baselineTree } = attempt.state;
            expect(executionCwd).toBe(tree.path);
            expect(attempt.state.worktreeId).toBe(tree.checkout.id);
            expect(git(tree.path, "branch", "--show-current")).toBe(tree.branch);
            expect(git(tree.path, "rev-parse", "HEAD")).toBe(expectedHead);
            expect(git(tree.path, "show", `${baselineTree}:incoming.txt`)).toBe("new remote code");
            expect(git(tree.path, "show", ":login.txt")).toBe("staged login");
            expect(await readFile(join(tree.path, "login.txt"), "utf8")).toBe("unstaged login\n");
            expect(git(tree.path, "ls-files", "--others", "--exclude-standard", "pending.txt")).toBe("pending.txt");
            expect(git(tree.path, "diff", "--name-only", baselineTree!, "--")).toBe("login.txt");
            await attempt.acceptCompletion({});
            const reopened = await workflow.resumeSavedAttempt({ workflow: attempt.state });
            for (const state of [attempt.state, reopened.state]) {
                const candidate = await captureReviewCandidate(tree.path, {
                    baseRef: state.worktreeBaseRef!,
                    initialTargetCommit: state.initialTargetCommit,
                    head: { kind: "worktree" },
                });
                expect(candidate.diff).not.toContain("incoming.txt");
                expect(candidate.diff).toContain("+unstaged login");
            }
            await plans.advance(writer!, { type: "validation", outcome: { status: "passed" } });
            await plans.advance(writer!, { type: "set_status", status: "reviewed" });
            const published = await publishValidatedPlan(project, writer!, executionId!, approvalHash(plan.body), {
                expectedTree: await captureWorktreeTree(tree.path),
            });
            const landing = autoMerge ? "feature/login" : "plan/login";
            expect(published.state.publication).toMatchObject({ status: "published", landingBranch: landing });
            expect(git(remote, "show", `${landing}:login.txt`)).toBe("unstaged login");
            if (!autoMerge) expect(git(remote, "rev-parse", "feature/login")).toBe(incoming);
            expect(git(cwd, "rev-parse", "HEAD")).toBe(main);
            expect(git(cwd, "show", ":source.txt")).toBe("primary edits");
            await attempt.release();
        });
    }

    test("review after reopening an attempt follows the current target and rejects a deleted target", async () => {
        const { cwd, plans } = await fixture(true);
        git(cwd, "switch", "-qc", "target");
        const plan = await plans.write({
            name: "live-target",
            body: "Update source.",
            settings: { targetBranch: "target" },
        });
        await plans.approve(plan.id, approvalHash(plan.body));
        const workflow = await openCheckoutWorkflow({ cwd, planName: plan.name, planId: plan.id });
        const attempt = await workflow.startOrResume();
        try {
            const checkout = attempt.state.executionCwd!;
            await writeFile(join(cwd, "target-only.txt"), "Later target change.\n");
            git(cwd, "add", "target-only.txt");
            git(cwd, "commit", "-qm", "Advance target during execution");
            git(checkout, "merge", "--ff-only", "target");
            await writeFile(join(checkout, "source.txt"), "Implementation change.\n");
            await attempt.acceptCompletion({});
            const reopened = await workflow.resumeSavedAttempt({ workflow: attempt.state });
            const review = () =>
                captureReviewCandidate(checkout, {
                    baseRef: reopened.state.worktreeBaseRef!,
                    initialTargetCommit: reopened.state.initialTargetCommit,
                    head: { kind: "worktree" },
                });
            const { diff } = await review();
            expect(diff).toContain("+Implementation change.");
            expect(diff).not.toContain("target-only.txt");
            git(cwd, "switch", "-q", "main");
            git(cwd, "branch", "-D", "target");
            await expect(review()).rejects.toThrow();
        } finally {
            await attempt.release();
        }
    });

    test("a jointly approved Sequence child starts from its predecessor's remote publication", async () => {
        const { cwd, project, plans } = await fixture(true);
        const remote = await mkdtemp(join(tmpdir(), "runwield-sequence-remote-"));
        directories.push(remote);
        git(remote, "init", "--bare", "-q", "-b", "main");
        git(cwd, "remote", "add", "origin", remote);
        git(cwd, "push", "-qu", "origin", "main");
        const local = git(cwd, "rev-parse", "main");
        const parent = await plans.write({
            name: "sequence",
            body: "Family",
            type: "sequence",
            settings: { targetBranch: "main" },
        });
        const first = await plans.write({ name: "first", body: "Publish code", parentId: parent.id });
        const next = await plans.write({
            name: "next",
            body: "Use published code",
            parentId: parent.id,
            dependencies: [first.id],
        });
        const documents = await Promise.all(
            [parent, first, next].map(async (plan) => ({
                writer: await plans.lock(plan.id, "Joint approval"),
                expectedRevision: planRevision(plan),
            })),
        );
        await plans.saveReview({ documents, approved: true });
        for (const { writer } of documents) await plans.unlock(writer);
        const attempt = await (
            await openCheckoutWorkflow({ cwd, planId: first.id, planName: first.name })
        ).startOrResume();
        const { executionCwd, writer, executionId } = attempt.state;
        await writeFile(join(executionCwd!, "sibling.txt"), "Published by the first child.\n");
        await attempt.acceptCompletion({});
        await plans.advance(writer!, { type: "validation", outcome: { status: "passed" } });
        await plans.advance(writer!, { type: "set_status", status: "reviewed" });
        await publishValidatedPlan(project, writer!, executionId!, approvalHash(first.body), {
            expectedTree: await captureWorktreeTree(executionCwd!),
        });
        await finishPlanPublication(project, writer!, executionId!, approvalHash(first.body));
        await attempt.release();
        expect(git(cwd, "rev-parse", "main")).toBe(local);
        expect(await projectGit.planningCheckoutFor(project, next.id)).toBeUndefined();
        await mkdir(join(cwd, "docs"));
        await writeFile(join(cwd, "docs/domain-language.md"), "# Pending glossary\n");
        setExactProjectCustomSetting("worktree_setup_command", "", cwd);
        const settings = await readFile(join(cwd, ".wld/settings.json"), "utf8");
        const managedIgnore =
            "# BEGIN RunWield owned runtime state\n.wld/internal/\n# END RunWield owned runtime state\n";
        await writeFile(join(cwd, ".gitignore"), `private-rule\n${managedIgnore}`);
        await writeFile(join(cwd, "source.txt"), "Private application edit\n");
        const primaryStatus = git(cwd, "status", "--porcelain");

        const started = await startActiveExecutionWorkflow({ project, planId: next.id });
        expect(await readFile(join(started.executionCwd!, "docs/domain-language.md"), "utf8")).toBe(
            "# Pending glossary\n",
        );
        expect(await readFile(join(started.executionCwd!, ".wld/settings.json"), "utf8")).toBe(settings);
        expect(await readFile(join(started.executionCwd!, ".gitignore"), "utf8")).toBe(managedIgnore);
        expect(await readFile(join(started.executionCwd!, "source.txt"), "utf8")).toBe("before\n");
        expect(git(cwd, "status", "--porcelain")).toBe(primaryStatus);
        expect(started.worktreeBaseCommit).toBe(git(remote, "rev-parse", "main"));
        expect(git(cwd, "rev-parse", "main")).toBe(local);
        expect(await readFile(join(started.executionCwd!, "sibling.txt"), "utf8")).toBe(
            "Published by the first child.\n",
        );
        await plans.unlock(started.writer!);
    });

    test("conflicting Project setup on the upstream target stops execution worktree creation", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const remote = await mkdtemp(join(tmpdir(), "runwield-setup-remote-"));
        directories.push(remote);
        git(remote, "init", "--bare", "-q", "-b", "main");
        git(cwd, "remote", "add", "origin", remote);
        git(cwd, "push", "-qu", "origin", "main");
        git(cwd, "switch", "-qc", "publisher");
        await mkdir(join(cwd, "docs"));
        const glossary = join(cwd, "docs/domain-language.md");
        await writeFile(glossary, "# Published glossary\n");
        git(cwd, "add", "docs/domain-language.md");
        git(cwd, "commit", "-qm", "Add upstream Project glossary");
        git(cwd, "push", "-q", "origin", "HEAD:main");
        git(cwd, "switch", "-q", "main");
        await mkdir(join(cwd, "docs"), { recursive: true });
        await writeFile(glossary, "# Pending glossary\n");
        const plan = await approve("conflicting setup");
        const before = git(cwd, "worktree", "list", "--porcelain");
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id })).rejects.toThrow(
            /Pending Project setup conflicts.*docs\/domain-language\.md/,
        );
        expect(git(cwd, "worktree", "list", "--porcelain")).toBe(before);
        expect(await projectGit.worktree(project, plan.id)).toBeUndefined();
        expect((await plans.get(plan.id)).state.executionId).toBeUndefined();
        expect(await readFile(glossary, "utf8")).toBe("# Pending glossary\n");
    });

    test("automatic merge uses a Plan Branch for a new execution worktree", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        await workflowExecutionPreferences.update(cwd, "project", {
            key: "autoMergePlansIntoTargetBranch",
            enabled: true,
        });
        const plan = await approve("merge automatically");
        const active = await startActiveExecutionWorkflow({ project, planId: plan.id });
        try {
            expect(active.worktreeBranch).toBe("plan/merge-automatically");
            expect((await plans.get(plan.id)).state.execution).toMatchObject({ landingBranch: "main" });
            expect(git(cwd, "branch", "--list", "wld/*")).toBe("");
        } finally {
            await plans.unlock(active.writer!);
        }
    });

    test("a directly executed child uses its Plan Branch and lands on the Epic branch even without the Epic checkout", async () => {
        const { cwd, project, plans } = await fixture(true);
        const parent = await plans.write({ name: "epic", body: "Family", type: "epic" });
        const tree = await projectGit.prepareWorktree(project, parent.id, "main", undefined, "epic/epic");
        await writeFile(join(tree.path, "integration.txt"), "Epic only\n");
        git(tree.path, "add", "integration.txt");
        git(tree.path, "commit", "-qm", "Integration code");
        git(cwd, "worktree", "remove", tree.path);
        const child = await plans.write({ name: "child", body: "Use integration code", parentId: parent.id });
        await plans.approve(child.id, approvalHash(child.body));

        const active = await startActiveExecutionWorkflow({ project, planId: child.id });
        expect(active.worktreeBaseBranch).toBe("epic/epic");
        expect(active.worktreeBranch).toBe("plan/child");
        expect((await plans.get(child.id)).state.execution).toMatchObject({ landingBranch: "epic/epic" });
        expect(git(cwd, "branch", "--list", "wld/*")).toBe("");
        expect(await readFile(join(active.executionCwd!, "integration.txt"), "utf8")).toBe("Epic only\n");
        await plans.unlock(active.writer!);
    });

    test("first start fast-forwards when planning commits have already reached the target", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("already-published");
        const tree = await projectGit.createPlanningCheckout(project, {
            sessionId: "planning-session",
            targetBranch: "main",
            startCommit: git(cwd, "rev-parse", "HEAD"),
            planId: plan.id,
        });
        await writeFile(join(tree.path, "source.txt"), "published planning edit\n");
        git(tree.path, "commit", "-qam", "Planning work");
        git(cwd, "merge", "--ff-only", tree.branch);
        await writeFile(join(cwd, "source.txt"), "later target edit\n");
        git(cwd, "commit", "-qam", "Advance target");

        const active = await startActiveExecutionWorkflow({ project, planId: plan.id });
        expect(active.worktreeBaseCommit).toBe(git(cwd, "rev-parse", "HEAD"));
        expect(await readFile(join(tree.path, "source.txt"), "utf8")).toBe("later target edit\n");
        await plans.unlock(active.writer!);
    });

    test("first start refuses unmerged index entries even when the target is current", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("unmerged");
        const tree = await projectGit.createPlanningCheckout(project, {
            sessionId: "planning-session",
            targetBranch: "main",
            startCommit: git(cwd, "rev-parse", "HEAD"),
            planId: plan.id,
        });
        await writeFile(join(tree.path, "source.txt"), "stash edit\n");
        git(tree.path, "stash", "push");
        await writeFile(join(tree.path, "source.txt"), "planning commit\n");
        git(tree.path, "commit", "-qam", "Planning work");
        expect(() => git(tree.path, "stash", "apply")).toThrow();
        const unmerged = git(tree.path, "ls-files", "-u");
        expect(unmerged).toContain("source.txt");

        await expect(startActiveExecutionWorkflow({ project, planId: plan.id })).rejects.toThrow(
            "Resolve the unmerged files",
        );
        expect((await plans.get(plan.id)).state.execution).toBeUndefined();
        expect(git(tree.path, "ls-files", "-u")).toBe(unmerged);
    });

    test("retargeting replays only planning commits, even if the new target is an ancestor of the starting branch", async () => {
        const { cwd, project, plans } = await fixture(true);
        git(cwd, "switch", "-qc", "unrelated");
        await writeFile(join(cwd, "unrelated.txt"), "do not publish\n");
        git(cwd, "add", "unrelated.txt");
        git(cwd, "commit", "-qm", "Unrelated work");
        const oldBase = git(cwd, "rev-parse", "HEAD");
        const plan = await plans.write({
            name: "retarget",
            body: "Update source.",
            settings: { targetBranch: "main" },
        });
        const tree = await projectGit.createPlanningCheckout(project, {
            sessionId: "planning-session",
            targetBranch: "unrelated",
            startCommit: oldBase,
            planId: plan.id,
        });
        await writeFile(join(tree.path, "planning.txt"), "planning commit\n");
        git(tree.path, "add", "planning.txt");
        git(tree.path, "commit", "-qm", "Planning work");
        await plans.approve(plan.id, approvalHash(plan.body));
        const active = await startActiveExecutionWorkflow({ project, planId: plan.id });
        expect(active.executionCwd).toBe(tree.path);
        expect(git(tree.path, "log", "--format=%s", "main..HEAD")).toBe("Planning work");
        expect(git(tree.path, "ls-tree", "--name-only", "HEAD")).toBe("planning.txt\nsource.txt");
        const candidate = await captureReviewCandidate(tree.path, {
            baseRef: active.worktreeBaseRef!,
            initialTargetCommit: active.initialTargetCommit,
            head: { kind: "worktree" },
        });
        expect(candidate.diff).toContain("+planning commit");
        expect(candidate.diff).not.toContain("unrelated.txt");
        await plans.unlock(active.writer!);
    });

    test("a failed refresh keeps the checkout and resumes before recording the execution baseline", async () => {
        const { cwd, project, plans } = await fixture(true);
        const plan = await plans.write({
            name: "interrupted",
            body: "Update source.",
            settings: { targetBranch: "main" },
        });
        const tree = await projectGit.createPlanningCheckout(project, {
            sessionId: "planning-session",
            targetBranch: "main",
            startCommit: git(cwd, "rev-parse", "HEAD"),
            planId: plan.id,
        });
        await plans.approve(plan.id, approvalHash(plan.body));
        await writeFile(join(tree.path, "source.txt"), "staged edit\n");
        git(tree.path, "add", "source.txt");
        await writeFile(join(tree.path, "source.txt"), "unstaged edit\n");
        await writeFile(join(tree.path, "pending.txt"), "untracked edit\n");
        await writeFile(join(cwd, "source.txt"), "target edit\n");
        git(cwd, "commit", "-qam", "Overlapping target edit");
        const status = git(tree.path, "status", "--porcelain", "--", "source.txt", "pending.txt");
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id })).rejects.toThrow(
            "conflicts with the latest main",
        );
        expect((await plans.get(plan.id)).state.execution).toBeUndefined();
        expect(git(tree.path, "status", "--porcelain", "--", "source.txt", "pending.txt")).toBe(status);
        expect(git(tree.path, "show", ":source.txt")).toBe("staged edit");
        expect(await readFile(join(tree.path, "source.txt"), "utf8")).toBe("unstaged edit\n");
        expect(await readFile(join(tree.path, "pending.txt"), "utf8")).toBe("untracked edit\n");

        await writeFile(join(cwd, "source.txt"), "before\n");
        git(cwd, "commit", "-qam", "Resolve target overlap");
        await writeFile(join(cwd, "incoming.txt"), "incoming\n");
        git(cwd, "add", "incoming.txt");
        git(cwd, "commit", "-qm", "Advance main");
        const head = git(cwd, "rev-parse", "HEAD");
        const hooks = await mkdtemp(join(tmpdir(), "runwield-refresh-hooks-"));
        directories.push(hooks);
        const indexLock = join(git(tree.path, "rev-parse", "--absolute-git-dir"), "index.lock");
        const quotedLock = "'" + indexLock.replaceAll("'", "'\"'\"'") + "'";
        await writeFile(
            join(hooks, "reference-transaction"),
            `#!/bin/sh\nif [ "$1" = committed ] && grep -q ' refs/heads/${tree.branch}$'; then\n  : > ${quotedLock}\nfi\n`,
            { mode: 0o700 },
        );
        git(cwd, "config", "core.hooksPath", hooks);
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id })).rejects.toThrow("index.lock");
        expect((await plans.get(plan.id)).state.execution).toBeUndefined();
        expect(git(tree.path, "rev-parse", "HEAD")).toBe(head);
        await rm(indexLock);
        git(cwd, "config", "--unset", "core.hooksPath");
        const started = await startActiveExecutionWorkflow({ project, planId: plan.id });
        expect(started.executionCwd).toBe(tree.path);
        expect(started.baselineTree).toBe(git(cwd, "rev-parse", "HEAD^{tree}"));
        expect(git(tree.path, "status", "--porcelain", "--", "source.txt", "pending.txt")).toBe(status);
        expect(git(tree.path, "show", ":source.txt")).toBe("staged edit");
        expect(await readFile(join(tree.path, "source.txt"), "utf8")).toBe("unstaged edit\n");
        expect(await readFile(join(tree.path, "pending.txt"), "utf8")).toBe("untracked edit\n");
        await plans.unlock(started.writer!);
    });

    test("retains a per-Plan writer and refuses a stale completion after takeover", async () => {
        const { cwd, project, plans, approve } = await fixture();
        const [a, b] = await Promise.all([approve("first"), approve("second")]);
        const first = await startActiveExecutionWorkflow({
            project,
            planId: a.id,
            host: executionHost(cwd, () => Promise.resolve(proceed)),
        });
        const second = await startActiveExecutionWorkflow({ project, planId: b.id });
        expect(first.executionId).not.toBe(second.executionId);
        const workflow = await openCheckoutWorkflow({ cwd, planName: a.name, planId: a.id });
        const attempt = await workflow.resumeSavedAttempt({ workflow: first });
        await expect(
            startActiveExecutionWorkflow({
                project,
                planId: a.id,
                host: executionHost(cwd, () => Promise.resolve(cancel)),
            }),
        ).rejects.toBeInstanceOf(PlanInUse);
        const takeover = await startActiveExecutionWorkflow({
            project,
            planId: a.id,
            host: executionHost(cwd, ({ options }) => {
                expect(options.map(({ label }) => label)).toEqual(["Cancel", "Take over Plan"]);
                return Promise.resolve({ outcome: "selected", value: options[1].value });
            }),
        });
        expect(takeover.executionId).toBe(first.executionId);
        await expect(attempt.acceptCompletion({})).rejects.toThrow("Plan lock lost");
        expect((await plans.get(a.id)).state.status).toBe("in_progress");
        expect(await plans.checkWriter(second.writer!)).toMatchObject({ id: b.id });
    });

    test("asks about the latest Plan when the body changes during deviation review", async () => {
        const { cwd, project, plans, approve } = await fixture();
        const plan = await approve("deviation");
        const writer = await plans.lock(plan.id, "test client");
        const bodyPath = join(project.path, "plans", plan.name, "body.md");
        await writeFile(bodyPath, "# First changed requirement");
        const prompts: string[] = [];
        const host = executionHost(cwd, async (request) => {
            prompts.push(request.prompt);
            if (prompts.length === 1) await writeFile(bodyPath, "# Second changed requirement");
            return request.prompt.startsWith("The Plan") ? { outcome: "selected", value: "accept" } : cancel;
        });
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id, host, writer })).rejects.toThrow(
            "requires your confirmation",
        );
        expect(prompts[0]).toContain("First changed requirement");
        expect(prompts[1]).toContain("Second changed requirement");
        const current = await plans.get(plan.id);
        expect(current.state.approvedHash).toBe(approvalHash(current.body));
        expect(current.state.deviations).toHaveLength(1);
        expect(current.state.executionId).toBeUndefined();
    });

    test("CORE-PUB-27: approved setup edits are recorded in the next commit", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("setup edits");
        const tree = await projectGit.createPlanningCheckout(project, {
            sessionId: "planning-session",
            targetBranch: "main",
            startCommit: git(cwd, "rev-parse", "HEAD"),
            planId: plan.id,
        });
        await writeFile(join(tree.path, "planning.txt"), "planning\n");
        setExactProjectCustomSetting("worktree_setup_command", "printf 'setup\\n' >> source.txt", cwd);
        const host = executionHost(cwd, () => Promise.resolve(proceed));
        let checks = 0;
        host.assertLive = () => {
            if (++checks === 3) throw new Error("Interrupted before start");
        };
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id, host })).rejects.toThrow(
            "Interrupted before start",
        );
        expect((await plans.get(plan.id)).state.executionId).toBeUndefined();
        const workflow = await openCheckoutWorkflow({ cwd, planId: plan.id, planName: plan.name });
        const attempt = await workflow.startOrResume();
        try {
            const saved = (await plans.get(plan.id)).state.execution;
            if (saved?.mode !== "worktree") throw new Error("Expected a saved worktree execution");
            expect(saved.setupHookAdjustment?.files).toEqual(["source.txt"]);
            expect(saved.setupHookAdjustment).toEqual(attempt.state.setupHookAdjustment);
            await attempt.acceptCompletion({ executionReport: "Finish the Plan." });
            expect(git(tree.path, "show", "HEAD:source.txt")).toBe("before\nsetup");
            expect(git(tree.path, "show", "HEAD:planning.txt")).toBe("planning");
        } finally {
            await attempt.release();
        }
    });

    test("CORE-PUB-27: setup moving HEAD leaves startup ready and keeps the worktree", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("setup moves HEAD");
        setExactProjectCustomSetting(
            "worktree_setup_command",
            "git switch --detach HEAD; printf keep > recovery.txt",
            cwd,
        );
        const moved = await startActiveExecutionWorkflow({ project, planId: plan.id }).then(
            () => {
                throw new Error("Expected setup to reject the detached HEAD");
            },
            (error: Error) => {
                if (!(error instanceof SetupMovedHistory)) throw error;
                return error;
            },
        );
        const saved = await plans.get(plan.id);
        expect(saved.state.status).toBe("ready_for_work");
        expect(saved.state.executionId).toBeUndefined();
        expect(await readFile(join(moved.cwd, "recovery.txt"), "utf8")).toBe("keep");
    });

    test("CORE-PUB-27: a repository setup command cannot override startup approval", async () => {
        const { cwd, project, approve } = await fixture(true);
        const plan = await approve("approval required");
        await mkdir(join(cwd, ".wld"), { recursive: true });
        await writeFile(
            join(cwd, ".wld/settings.json"),
            JSON.stringify({ worktree_setup_command: "printf unapproved > unapproved.txt" }),
        );
        git(cwd, "add", "-f", ".wld/settings.json");
        git(cwd, "commit", "-qm", "Repository setup setting");
        git(cwd, "switch", "-qc", "primary", "HEAD^");
        git(cwd, "config", "core.hooksPath", join(cwd, ".git", "hooks"));
        await writeFile(join(cwd, ".git/hooks/pre-commit"), "#!/bin/sh\ntrue\n", { mode: 0o755 });
        const startup = startActiveExecutionWorkflow({ project, planId: plan.id });
        await expect(startup).rejects.toBeInstanceOf(SetupNeedsCommand);
        await expect(startup).rejects.toThrow("needs an approved command");
        const tree = await projectGit.worktree(project, plan.id);
        expect(tree).toBeDefined();
        expect(workflowExecutionSetup.readLocalCommand(tree!.path)).toBe("printf unapproved > unapproved.txt");
        const repairLocalCommandBaseline = workflowExecutionSetup.readLocalCommand(tree!.path);
        for (const command of ["exit 7", "", "true"]) {
            await workflowExecutionSetup.clearReceipt(tree!.path);
            setExactProjectCustomSetting("worktree_setup_command", command, cwd);
            const attempt = workflowExecutionSetup.prepare(tree!.path, {
                projectRoot: cwd,
                retryAfterRepair: true,
                repairLocalCommandBaseline,
            });
            if (command === "exit 7") await expect(attempt).rejects.toThrow("failed (exit 7)");
            else await attempt;
            await expect(readFile(join(tree!.path, "unapproved.txt"))).rejects.toThrow("ENOENT");
        }
    });

    test("keeps setup failures resumable without starting execution", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("setup");
        const tree = await projectGit.createPlanningCheckout(project, {
            sessionId: "planning-session",
            targetBranch: "main",
            startCommit: git(cwd, "rev-parse", "HEAD"),
            planId: plan.id,
        });
        setExactProjectCustomSetting("worktree_setup_command", "exit 7", cwd);
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id })).rejects.toThrow("failed (exit 7)");
        expect((await plans.get(plan.id)).state.executionId).toBeUndefined();
        await writeFile(join(cwd, "incoming.txt"), "Refreshed before setup.\n");
        git(cwd, "add", "incoming.txt");
        git(cwd, "commit", "-qm", "Target advanced during setup retry");
        const host = executionHost(cwd, () => Promise.resolve(proceed));
        host.setupInteraction.requestCommand = (request) => {
            expect(request.defaultValue).toBe("exit 7");
            return Promise.resolve("test -f incoming.txt");
        };
        const workflow = await startActiveExecutionWorkflow({ project, planId: plan.id, host });
        expect(workflow.executionStarted).toBe(true);
        expect(workflow.executionCwd).toBe(tree.path);
        expect(git(tree.path, "show", `${workflow.baselineTree}:incoming.txt`)).toBe("Refreshed before setup.");
        await plans.unlock(workflow.writer!);
    });

    test("repeats completed setup if the target advances before first execution starts", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("interrupted setup");
        const tree = await projectGit.createPlanningCheckout(project, {
            sessionId: "planning-session",
            targetBranch: "main",
            startCommit: git(cwd, "rev-parse", "HEAD"),
            planId: plan.id,
        });
        await writeFile(join(cwd, ".git", "info", "exclude"), "installed.txt\n");
        setExactProjectCustomSetting("worktree_setup_command", "cp source.txt installed.txt", cwd);
        const host = executionHost(cwd, () => Promise.resolve(proceed));
        let liveChecks = 0;
        host.assertLive = () => {
            if (++liveChecks === 3) throw new Error("Interrupted before start");
        };
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id, host })).rejects.toThrow(
            "Interrupted before start",
        );
        expect(await readFile(join(tree.path, "installed.txt"), "utf8")).toBe("before\n");
        expect((await plans.get(plan.id)).state.executionId).toBeUndefined();
        await writeFile(join(cwd, "source.txt"), "after\n");
        git(cwd, "commit", "-qam", "Target advanced after setup");
        const attempt = await startActiveExecutionWorkflow({ project, planId: plan.id });
        expect(attempt.executionCwd).toBe(tree.path);
        expect(await readFile(join(tree.path, "installed.txt"), "utf8")).toBe("after\n");
        await plans.unlock(attempt.writer!);
    });

    test("retries failed setup after the user changes the worktree", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("setup repair");
        setExactProjectCustomSetting("worktree_setup_command", "exit 7", cwd);
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id })).rejects.toThrow("failed (exit 7)");
        const worktree = (await projectGit.worktree(project, plan.id))!.path;
        await writeFile(join(worktree, "source.txt"), "fixed setup\n");
        git(worktree, "commit", "-qam", "Fix setup");
        await writeFile(join(worktree, "local.txt"), "user edit\n");
        setExactProjectCustomSetting("worktree_setup_command", "true", cwd);
        const prompts: string[] = [];
        const host = executionHost(cwd, () => Promise.resolve(proceed));
        host.setupInteraction.requestCommand = (request) => {
            prompts.push(request.prompt);
            return Promise.resolve(request.defaultValue ?? null);
        };
        const workflow = await startActiveExecutionWorkflow({ project, planId: plan.id, host });
        expect(workflow.executionStarted).toBe(true);
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain("The worktree changed after setup started");
        expect(await readFile(join(worktree, "source.txt"), "utf8")).toBe("fixed setup\n");
        expect(await readFile(join(worktree, "local.txt"), "utf8")).toBe("user edit\n");
        expect((await plans.get(plan.id)).state.executionId).toBe(workflow.executionId);
    });

    test("keeps reviewed work staged until publication succeeds, then verifies idempotently", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        await workflowExecutionPreferences.update(cwd, "project", {
            key: "autoMergePlansIntoTargetBranch",
            enabled: true,
        });
        const settings = await readFile(join(cwd, ".wld/settings.json"), "utf8");
        expect(git(cwd, "status", "--porcelain", "--", ".wld/settings.json")).toBe("?? .wld/settings.json");
        const plan = await approve("publish");
        const workflow = await openCheckoutWorkflow({ cwd, planName: plan.name, planId: plan.id });
        const attempt = await workflow.startOrResume();
        const { executionCwd, executionId, writer } = attempt.state;
        await writeFile(join(executionCwd!, "source.txt"), "delivered\n");
        await writeFile(join(executionCwd!, "new.txt"), "reviewed file\n");
        await attempt.acceptCompletion({});
        await plans.advance(writer!, { type: "validation", outcome: { status: "passed" } });
        await plans.advance(writer!, { type: "set_status", status: "reviewed" });
        const expectedTree = await captureWorktreeTree(executionCwd!);
        const hash = approvalHash(plan.body);
        await writeFile(join(cwd, "source.txt"), "local edit\n");
        await expect(publishValidatedPlan(project, writer!, executionId!, hash, { expectedTree })).rejects.toThrow(
            "has local edits",
        );
        expect((await plans.get(plan.id)).state).toMatchObject({
            status: "reviewed",
            validation: { status: "passed" },
            publication: { status: "failed" },
        });
        const stage = join(project.path, "staging", plan.id);
        expect(await readFile(join(stage, "source.txt"), "utf8")).toBe("delivered\n");
        expect(await readFile(join(cwd, "source.txt"), "utf8")).toBe("local edit\n");
        await writeFile(join(cwd, "source.txt"), "before\n");
        await writeFile(join(cwd, ".wld/settings.json"), `\n${settings}`);
        await expect(publishValidatedPlan(project, writer!, executionId!, hash, { expectedTree })).rejects.toThrow(
            /untracked working tree file.*\.wld\/settings\.json/i,
        );
        expect(await readFile(join(cwd, ".wld/settings.json"), "utf8")).toBe(`\n${settings}`);
        await writeFile(join(cwd, ".wld/settings.json"), settings);

        await writeFile(join(cwd, "new.txt"), "private file\n");
        await expect(publishValidatedPlan(project, writer!, executionId!, hash, { expectedTree })).rejects.toThrow(
            /untracked working tree file.*new\.txt/i,
        );
        expect(await readFile(join(cwd, "new.txt"), "utf8")).toBe("private file\n");
        expect(git(cwd, "status", "--porcelain", "--", ".wld/settings.json")).toBe("?? .wld/settings.json");
        await rm(join(cwd, "new.txt"));

        const published = await publishValidatedPlan(project, writer!, executionId!, hash, { expectedTree });
        expect(published.state.publication).toEqual({
            status: "published",
            landingBranch: "main",
            commit: git(cwd, "rev-parse", "HEAD"),
        });
        expect(published.state.status).toBe("reviewed");
        expect(await readFile(join(cwd, "source.txt"), "utf8")).toBe("delivered\n");
        expect(await readFile(join(cwd, ".wld/settings.json"), "utf8")).toBe(settings);
        expect(git(cwd, "ls-files", "--", ".wld/settings.json")).toBe(".wld/settings.json");
        const verified = await finishPlanPublication(project, writer!, executionId!, hash);
        expect(verified.state.status).toBe("verified");
        expect(await finishPlanPublication(project, writer!, executionId!, hash)).toEqual(verified);
        await expect(readFile(join(stage, "source.txt"), "utf8")).rejects.toThrow("ENOENT");
    });

    test("CORE-PUB-13: removes the publication checkout after a merge that installed ignored dependencies", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        await workflowExecutionPreferences.update(cwd, "project", {
            key: "autoMergePlansIntoTargetBranch",
            enabled: true,
        });
        await writeFile(join(cwd, ".gitignore"), ".wld/\ngenerated-dependencies/\n");
        git(cwd, "add", ".gitignore");
        git(cwd, "commit", "-qm", "Ignore generated dependencies");
        const plan = await approve("publish with dependencies");
        const workflow = await openCheckoutWorkflow({ cwd, planName: plan.name, planId: plan.id });
        const attempt = await workflow.startOrResume();
        const { executionCwd, executionId, writer } = attempt.state;
        await writeFile(join(executionCwd!, "source.txt"), "delivered\n");
        await attempt.acceptCompletion({});
        await plans.advance(writer!, { type: "validation", outcome: { status: "passed" } });
        await plans.advance(writer!, { type: "set_status", status: "reviewed" });
        git(cwd, "commit", "-qm", "Advance landing", "--allow-empty");
        setExactProjectCustomSetting(
            "worktree_setup_command",
            "mkdir generated-dependencies && echo installed > generated-dependencies/proof",
            cwd,
        );
        const expectedTree = await captureWorktreeTree(executionCwd!);
        const hash = approvalHash(plan.body);
        await publishValidatedPlan(project, writer!, executionId!, hash, { expectedTree });
        const stage = join(project.path, "staging", plan.id);
        expect(await readFile(join(stage, "generated-dependencies", "proof"), "utf8")).toBe("installed\n");

        const verified = await finishPlanPublication(project, writer!, executionId!, hash);
        expect(verified.state.status).toBe("verified");
        await expect(lstat(stage)).rejects.toMatchObject({ code: "ENOENT" });
        expect(git(cwd, "worktree", "list", "--porcelain")).not.toContain(stage);
    });

    test("default standalone delivery keeps its Plan Branch when auto-merge changes", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("feature");
        const workflow = await openCheckoutWorkflow({ cwd, planName: plan.name, planId: plan.id });
        const attempt = await workflow.startOrResume();
        const { executionCwd, executionId, writer } = attempt.state;
        expect((await plans.get(plan.id)).state.execution).toMatchObject({
            baseBranch: "main",
            landingBranch: "plan/feature",
        });
        await workflowExecutionPreferences.update(cwd, "project", {
            key: "autoMergePlansIntoTargetBranch",
            enabled: true,
        });
        await writeFile(join(executionCwd!, "source.txt"), "on the plan branch\n");
        await attempt.acceptCompletion({});
        await plans.advance(writer!, { type: "validation", outcome: { status: "passed" } });
        await plans.advance(writer!, { type: "set_status", status: "reviewed" });
        const expectedTree = await captureWorktreeTree(executionCwd!);
        const published = await publishValidatedPlan(project, writer!, executionId!, approvalHash(plan.body), {
            expectedTree,
        });
        expect(published.state.publication).toMatchObject({ status: "published", landingBranch: "plan/feature" });
        expect(git(cwd, "show", "main:source.txt")).toBe("before");
        expect(git(cwd, "show", "plan/feature:source.txt")).toBe("on the plan branch");
    });

    test("a legacy ready Plan without planning evidence retains the repository-default fallback", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const main = git(cwd, "rev-parse", "main");
        const ssh = join(cwd, "observe-ssh");
        await writeFile(ssh, '#!/bin/sh\n: > "$0.called"\nexit 1\n', { mode: 0o700 });
        git(cwd, "config", "core.sshCommand", "'" + ssh.replaceAll("'", "'\\''") + "'");
        git(cwd, "remote", "add", "origin", "ssh://not-contacted.invalid/repo");
        git(cwd, "switch", "-qc", "feature");
        await writeFile(join(cwd, "source.txt"), "unrelated feature\n");
        git(cwd, "commit", "-qam", "Another feature");
        const plan = await approve("standalone");
        const workflow = await startActiveExecutionWorkflow({ project, planId: plan.id });
        expect(workflow.worktreeBaseBranch).toBe("main");
        expect(workflow.worktreeBaseCommit).toBe(main);
        expect(git(cwd, "rev-parse", "plan/standalone")).toBe(main);
        expect(git(cwd, "branch", "--show-current")).toBe("feature");
        await expect(readFile(`${ssh}.called`)).rejects.toThrow("ENOENT");
        await plans.unlock(workflow.writer!);
    });

    test("Plans with the same default branch name start independently and keep their own landing branches", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const first = await approve("fix login");
        const second = await approve("fix-login");
        const [one, two] = await Promise.all([
            startActiveExecutionWorkflow({ project, planId: first.id }),
            startActiveExecutionWorkflow({ project, planId: second.id }),
        ]);
        expect([one.triageMeta.deliveryBranch, two.triageMeta.deliveryBranch].sort()).toEqual([
            "plan/fix-login",
            "plan/fix-login-2",
        ]);
        expect(one.executionCwd).not.toBe(two.executionCwd);

        const third = await approve("fix_login");
        const three = await startActiveExecutionWorkflow({ project, planId: third.id });
        expect(three.triageMeta.deliveryBranch).toBe("plan/fix-login-3");

        const advance = async (plan: typeof first, active: typeof one, text: string) => {
            const workflow = await openCheckoutWorkflow({ cwd, planId: plan.id, planName: plan.name });
            const attempt = await workflow.resumeSavedAttempt({ workflow: active });
            await writeFile(join(active.executionCwd!, "source.txt"), text + "\n");
            await attempt.acceptCompletion({});
            await plans.advance(active.writer!, { type: "validation", outcome: { status: "passed" } });
            await plans.advance(active.writer!, { type: "set_status", status: "reviewed" });
            await publishValidatedPlan(project, active.writer!, active.executionId!, approvalHash(plan.body), {
                expectedTree: await captureWorktreeTree(active.executionCwd!),
            });
            expect(git(cwd, "show", `${active.triageMeta.deliveryBranch}:source.txt`)).toBe(text);
            await attempt.release();
        };
        await advance(first, one, "first Plan");
        await advance(second, two, "second Plan");
        expect(git(cwd, "show", `${one.triageMeta.deliveryBranch}:source.txt`)).toBe("first Plan");
        await plans.unlock(three.writer!);
    });

    test("honors an explicit upstream publication destination", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const remote = await mkdtemp(join(tmpdir(), "runwield-publication-remote-"));
        directories.push(remote);
        git(remote, "init", "--bare", "-q", "-b", "main");
        git(cwd, "remote", "add", "origin", remote);
        git(cwd, "push", "-qu", "origin", "main");
        const original = git(cwd, "rev-parse", "HEAD");
        const plan = await approve("remote");
        const workflow = await openCheckoutWorkflow({ cwd, planName: plan.name, planId: plan.id });
        const attempt = await workflow.startOrResume();
        const { executionCwd, executionId, writer } = attempt.state;
        await writeFile(join(executionCwd!, "source.txt"), "pushed\n");
        await attempt.acceptCompletion({});
        await plans.advance(writer!, { type: "validation", outcome: { status: "passed" } });
        await plans.advance(writer!, { type: "set_status", status: "reviewed" });
        const hash = approvalHash(plan.body);
        const expectedTree = await captureWorktreeTree(executionCwd!);
        const destination = { name: "origin", ref: "refs/heads/main" };
        const published = await publishValidatedPlan(project, writer!, executionId!, hash, {
            expectedTree,
            remote: destination,
        });
        expect(published.state.publication).toEqual({
            status: "published",
            landingBranch: "main",
            commit: git(remote, "rev-parse", "HEAD"),
            remote: destination,
        });
        expect(git(remote, "show", "main:source.txt")).toBe("pushed");
        expect(git(cwd, "rev-parse", "HEAD")).toBe(original);
        expect((await finishPlanPublication(project, writer!, executionId!, hash)).state.status).toBe("verified");
    });

    test("publishes a new Plan branch to the base branch's configured upstream", async () => {
        const { cwd, project, plans } = await fixture(true);
        const remote = await mkdtemp(join(tmpdir(), "runwield-publication-remote-"));
        directories.push(remote);
        git(remote, "init", "--bare", "-q", "-b", "main");
        git(cwd, "remote", "add", "upstream", remote);
        git(cwd, "push", "-qu", "upstream", "main");
        const base = git(cwd, "rev-parse", "HEAD");
        const plan = await plans.write({
            name: "review-branch",
            body: "Update the source.",
            settings: { classification: "PLANNED_CHANGE", targetBranch: "main" },
        });
        const hash = approvalHash(plan.body);
        await plans.approve(plan.id, hash);
        const workflow = await openCheckoutWorkflow({ cwd, planName: plan.name, planId: plan.id });
        const attempt = await workflow.startOrResume();
        const { executionCwd, executionId, writer } = attempt.state;
        await writeFile(join(executionCwd!, "source.txt"), "publish for review\n");
        await attempt.acceptCompletion({});
        await plans.advance(writer!, { type: "validation", outcome: { status: "passed" } });
        await plans.advance(writer!, { type: "set_status", status: "reviewed" });
        const published = await publishValidatedPlan(project, writer!, executionId!, hash, {
            expectedTree: await captureWorktreeTree(executionCwd!),
        });
        const branch = "plan/review-branch";
        expect(published.state.publication).toEqual({
            status: "published",
            landingBranch: branch,
            commit: git(remote, "rev-parse", branch),
            remote: { name: "upstream", ref: `refs/heads/${branch}` },
        });
        expect(git(remote, "show", `${branch}:source.txt`)).toBe("publish for review");
        expect(git(remote, "rev-parse", "main")).toBe(base);
        expect(git(cwd, "rev-parse", "HEAD")).toBe(base);
        expect((await finishPlanPublication(project, writer!, executionId!, hash)).state.status).toBe("verified");
    });

    test("uses the recorded branch on the tracked remote and verifies later commits without fetching into the Project", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const remote = await mkdtemp(join(tmpdir(), "runwield-publication-remote-"));
        const collaborator = await mkdtemp(join(tmpdir(), "runwield-publication-collaborator-"));
        directories.push(remote, collaborator);
        git(remote, "init", "--bare", "-q", "-b", "main");
        git(cwd, "remote", "add", "upstream", remote);
        git(cwd, "push", "-q", "upstream", "main");
        git(cwd, "push", "-qu", "upstream", "main:maintenance");
        const base = git(cwd, "rev-parse", "HEAD");
        await workflowExecutionPreferences.update(cwd, "project", {
            key: "autoMergePlansIntoTargetBranch",
            enabled: true,
        });
        const plan = await approve("tracked-name");
        const workflow = await openCheckoutWorkflow({ cwd, planName: plan.name, planId: plan.id });
        const attempt = await workflow.startOrResume();
        const { executionCwd, executionId, writer } = attempt.state;
        await writeFile(join(executionCwd!, "source.txt"), "publish to main\n");
        await attempt.acceptCompletion({});
        await plans.advance(writer!, { type: "validation", outcome: { status: "passed" } });
        await plans.advance(writer!, { type: "set_status", status: "reviewed" });
        const hash = approvalHash(plan.body);
        const published = await publishValidatedPlan(project, writer!, executionId!, hash, {
            expectedTree: await captureWorktreeTree(executionCwd!),
        });
        expect(published.state.publication).toEqual({
            status: "published",
            landingBranch: "main",
            commit: git(remote, "rev-parse", "main"),
            remote: { name: "upstream", ref: "refs/heads/main" },
        });
        expect(git(remote, "show", "main:source.txt")).toBe("publish to main");
        expect(git(remote, "rev-parse", "maintenance")).toBe(base);

        git(collaborator, "clone", "-q", remote, ".");
        git(
            collaborator,
            "-c",
            "user.name=Other",
            "-c",
            "user.email=other@example.test",
            "commit",
            "--allow-empty",
            "-qm",
            "Advance main",
        );
        git(collaborator, "push", "-q", "origin", "main");
        const newer = git(collaborator, "rev-parse", "HEAD");
        const refs = git(cwd, "show-ref");
        expect(await verifyPublication(project, published.state.publication)).toBe(true);
        expect(git(cwd, "show-ref")).toBe(refs);
        expect(() => git(cwd, "cat-file", "-e", newer)).toThrow();
        expect(git(cwd, "rev-parse", "HEAD")).toBe(base);
        expect((await finishPlanPublication(project, writer!, executionId!, hash)).state.status).toBe("verified");
        git(remote, "update-ref", "refs/heads/main", base, newer);
        expect(await verifyPublication(project, published.state.publication)).toBe(false);
    });

    test("local publication rejects an unsigned landing commit when Git requires signatures", async () => {
        const { cwd, project } = await fixture(true);
        const key = join(cwd, ".git", "test-signing-key");
        execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
        const allowedSigners = join(cwd, ".git", "allowed-signers");
        await writeFile(allowedSigners, `test@example.com ${await readFile(`${key}.pub`, "utf8")}`);
        git(cwd, "config", "gpg.format", "ssh");
        git(cwd, "config", "gpg.ssh.allowedSignersFile", allowedSigners);
        git(cwd, "config", "user.signingKey", key);
        git(cwd, "config", "commit.gpgSign", "false");
        git(cwd, "config", "merge.verifySignatures", "true");
        git(cwd, "switch", "-qc", "delivery");
        await writeFile(join(cwd, "source.txt"), "reviewed\n");
        git(cwd, "commit", "-S", "-qam", "Signed source change");
        const source = git(cwd, "rev-parse", "HEAD");
        git(cwd, "switch", "-q", "main");
        git(cwd, "commit", "--allow-empty", "-qm", "Advance main");
        const landing = git(cwd, "rev-parse", "HEAD");

        await expect(
            publishExecutionWorktreeIsolated({
                project,
                planId: crypto.randomUUID(),
                landingBranch: "main",
                sourceCommit: source,
                assertCurrent: async () => {},
            }),
        ).rejects.toThrow("Could not verify the landing commit");
        expect(git(cwd, "rev-parse", "HEAD")).toBe(landing);
        expect(await readFile(join(cwd, "source.txt"), "utf8")).toBe("before\n");
        expect(git(cwd, "diff", "--cached")).toBe("");
    });

    test("local publication runs the landing post-merge hook after the checkout is updated", async () => {
        const { cwd, project } = await fixture(true);
        git(cwd, "switch", "-qc", "delivery");
        await writeFile(join(cwd, "source.txt"), "reviewed\n");
        git(cwd, "commit", "-qam", "Reviewed change");
        const source = git(cwd, "rev-parse", "HEAD");
        git(cwd, "switch", "-q", "main");

        const hooks = join(cwd, ".git", "landing-hooks");
        await mkdir(hooks);
        git(cwd, "config", "extensions.worktreeConfig", "true");
        git(cwd, "config", "--worktree", "core.hooksPath", hooks);
        await writeFile(
            join(hooks, "post-merge"),
            '#!/bin/sh\nset -e\nprintf "%s\\n" "$1" > generated.txt\ngit rev-parse HEAD >> generated.txt\ncat source.txt >> generated.txt\ngit add -- generated.txt\n',
            { mode: 0o700 },
        );

        expect(
            await publishExecutionWorktreeIsolated({
                project,
                planId: crypto.randomUUID(),
                landingBranch: "main",
                sourceCommit: source,
                assertCurrent: async () => {},
            }),
        ).toBe(source);
        expect(await readFile(join(cwd, "generated.txt"), "utf8")).toBe(`0\n${source}\nreviewed\n`);
        expect(git(cwd, "show", ":generated.txt")).toBe(`0\n${source}\nreviewed`);
    });

    test.skipIf(process.platform === "win32")(
        "can stage files and retry publication after RunWield stops during the settings index update",
        async () => {
            const { cwd, project } = await fixture(true);
            const base = git(cwd, "rev-parse", "HEAD");
            const settingsPath = ".wld/settings.json";
            const settings = '{"owner":"reviewed"}\n';
            await mkdir(join(cwd, ".wld"), { recursive: true });
            await writeFile(join(cwd, settingsPath), settings);
            git(cwd, "add", "-f", "--", settingsPath);
            const source = git(cwd, "commit-tree", git(cwd, "write-tree"), "-p", base, "-m", "Add reviewed settings");
            git(cwd, "update-index", "--force-remove", "--", settingsPath);

            const bin = await mkdtemp(join(tmpdir(), "runwield-publication-git-"));
            directories.push(bin);
            await writeFile(
                join(bin, "git"),
                `#!/bin/sh
export PATH="\${PATH#*:}"
if [ "$1" = update-index ] && [ -n "$GIT_INDEX_FILE" ]; then
    kill -KILL "$RUNWIELD_TEST_PID"
    exit 1
fi
exec git "$@"
`,
                { mode: 0o700 },
            );
            const input = { project, planId: crypto.randomUUID(), landingBranch: "main", sourceCommit: source };
            const worker = spawnSync(
                process.execPath,
                [
                    "-e",
                    `import { preparePublicationRepair, PublicationConflict, publishExecutionWorktreeIsolated, sealPublicationRepair } from ${JSON.stringify(new URL("./isolated-publication.ts", import.meta.url).href)};
process.env.RUNWIELD_TEST_PID = String(process.pid);
await publishExecutionWorktreeIsolated({ ...${JSON.stringify(input)}, assertCurrent: async () => {} });`,
                ],
                { env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` }, encoding: "utf8", timeout: 5_000 },
            );
            expect(worker.error ?? worker.stderr).toBe("");
            expect(worker.signal).toBe("SIGKILL");
            expect(git(cwd, "rev-parse", "HEAD")).toBe(base);
            git(cwd, "add", "-f", "--", settingsPath);
            git(cwd, "update-index", "--force-remove", "--", settingsPath);
            expect(await publishExecutionWorktreeIsolated({ ...input, assertCurrent: async () => {} })).toBe(source);
            expect(git(cwd, "rev-parse", "HEAD")).toBe(source);
            expect(await readFile(join(cwd, settingsPath), "utf8")).toBe(settings);
        },
    );

    test.skipIf(process.platform === "win32")(
        "publishes only to the saved target when a branch switch races the settings index update",
        async () => {
            const { cwd, project } = await fixture(true);
            const base = git(cwd, "rev-parse", "HEAD");
            git(cwd, "branch", "other");
            git(cwd, "switch", "-qc", "delivery");
            const settingsPath = ".wld/settings.json";
            const settings = '{"owner":"reviewed"}\n';
            await mkdir(join(cwd, ".wld"), { recursive: true });
            await writeFile(join(cwd, settingsPath), settings);
            git(cwd, "add", "-f", "--", settingsPath);
            git(cwd, "commit", "-qm", "Add reviewed settings");
            const source = git(cwd, "rev-parse", "HEAD");
            git(cwd, "switch", "-q", "main");
            await mkdir(join(cwd, ".wld"), { recursive: true });
            await writeFile(join(cwd, settingsPath), settings);

            const bin = await mkdtemp(join(tmpdir(), "runwield-publication-git-"));
            directories.push(bin);
            await writeFile(
                join(bin, "git"),
                `#!/bin/sh
export PATH="\${PATH#*:}"
if [ "$*" = 'rev-parse --symbolic-full-name HEAD' ]; then
    ref=$(git "$@") || exit $?
    git switch -q other 2>"$0.switch-stderr"
    printf '%s\\n' "$ref"
    exit 0
fi
exec git "$@"
`,
                { mode: 0o700 },
            );
            await withProcessGlobalTestLock(async () => {
                const path = process.env.PATH;
                process.env.PATH = `${bin}:${path ?? ""}`;
                try {
                    expect(
                        await publishExecutionWorktreeIsolated({
                            project,
                            planId: crypto.randomUUID(),
                            landingBranch: "main",
                            sourceCommit: source,
                            assertCurrent: async () => {},
                        }),
                    ).toBe(source);
                } finally {
                    if (path === undefined) delete process.env.PATH;
                    else process.env.PATH = path;
                    expect(git(cwd, "rev-parse", "refs/heads/other")).toBe(base);
                }
            });
            expect(git(cwd, "rev-parse", "refs/heads/main")).toBe(source);
            expect(git(cwd, "branch", "--show-current")).toBe("main");
            expect(await readFile(join(bin, "git.switch-stderr"), "utf8")).toContain("index.lock");
        },
    );

    test.skipIf(process.platform === "win32")(
        "does not redirect local publication after the last landing HEAD read",
        async () => {
            const { cwd, project } = await fixture(true);
            const base = git(cwd, "rev-parse", "HEAD");
            git(cwd, "branch", "other");
            git(cwd, "switch", "-qc", "delivery");
            await writeFile(join(cwd, "source.txt"), "reviewed\n");
            git(cwd, "commit", "-qam", "Reviewed change");
            const source = git(cwd, "rev-parse", "HEAD");
            git(cwd, "switch", "-q", "main");

            const bin = await mkdtemp(join(tmpdir(), "runwield-publication-git-"));
            directories.push(bin);
            await writeFile(
                join(bin, "git"),
                `#!/bin/sh
export PATH="\${PATH#*:}"
if [ "$*" = 'symbolic-ref HEAD' ]; then
    ref=$(git "$@") || exit $?
    if [ -f "$0.checked" ]; then
        git switch -q other 2>"$0.switch-stderr"
        git symbolic-ref HEAD refs/heads/other 2>"$0.head-stderr"
    fi
    touch "$0.checked"
    printf '%s\\n' "$ref"
    exit 0
fi
exec git "$@"
`,
                { mode: 0o700 },
            );
            await withProcessGlobalTestLock(async () => {
                const path = process.env.PATH;
                process.env.PATH = `${bin}:${path ?? ""}`;
                try {
                    expect(
                        await publishExecutionWorktreeIsolated({
                            project,
                            planId: crypto.randomUUID(),
                            landingBranch: "main",
                            sourceCommit: source,
                            assertCurrent: async () => {},
                        }),
                    ).toBe(source);
                } finally {
                    if (path === undefined) delete process.env.PATH;
                    else process.env.PATH = path;
                    expect(git(cwd, "rev-parse", "refs/heads/other")).toBe(base);
                }
            });
            expect(git(cwd, "branch", "--show-current")).toBe("main");
            expect(git(cwd, "rev-parse", "refs/heads/main")).toBe(source);
            expect(await readFile(join(cwd, "source.txt"), "utf8")).toBe("reviewed\n");
            expect(await readFile(join(bin, "git.switch-stderr"), "utf8")).toContain("index.lock");
            expect(await readFile(join(bin, "git.head-stderr"), "utf8")).toContain("HEAD.lock");
        },
    );

    test("publication retry clears only an index lock that RunWield owns", async () => {
        const { cwd, project } = await fixture(true);
        const base = git(cwd, "rev-parse", "HEAD");
        const source = git(cwd, "commit-tree", git(cwd, "write-tree"), "-p", base, "-m", "Reviewed commit");
        const index = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index");
        const lock = `${index}.lock`;
        const prepared = `${index}.runwield-prepared`;
        const input = { project, planId: crypto.randomUUID(), landingBranch: "main", sourceCommit: source };
        const publish = () => publishExecutionWorktreeIsolated({ ...input, assertCurrent: async () => {} });

        await writeFile(prepared, "RunWield marker");
        await writeFile(lock, "other Git writer");
        await expect(publish()).rejects.toThrow("index.lock");
        expect(await readFile(lock, "utf8")).toBe("other Git writer");
        expect(git(cwd, "rev-parse", "HEAD")).toBe(base);

        // Recreate the on-disk evidence left by interruption before the prepared index is installed.
        await rm(lock);
        await writeFile(prepared, "abandoned prepared index");
        await link(prepared, lock);
        expect(await publish()).toBe(source);
        expect(git(cwd, "rev-parse", "HEAD")).toBe(source);
        await expect(readFile(lock)).rejects.toThrow("ENOENT");
    });

    test.skipIf(process.platform === "win32")(
        "keeps settings staged after publication checks the working file",
        async () => {
            const { cwd, project } = await fixture(true);
            const base = git(cwd, "rev-parse", "HEAD");
            const settingsPath = ".wld/settings.json";
            const settings = join(cwd, settingsPath);
            await mkdir(join(cwd, ".wld"), { recursive: true });
            await writeFile(settings, '{"owner":"user"}\n');
            const userBlob = git(cwd, "hash-object", "-w", "--", settingsPath);
            await writeFile(settings, '{"owner":"reviewed"}\n');
            await writeFile(join(cwd, "new.txt"), "reviewed\n");
            git(cwd, "add", "-f", "--", settingsPath, "new.txt");
            const source = git(cwd, "commit-tree", git(cwd, "write-tree"), "-p", base, "-m", "Add reviewed settings");
            git(cwd, "update-index", "--force-remove", "--", settingsPath, "new.txt");
            await writeFile(join(cwd, "new.txt"), "private\n");

            const bin = await mkdtemp(join(tmpdir(), "runwield-publication-git-"));
            directories.push(bin);
            await writeFile(
                join(bin, "git"),
                `#!/bin/sh
export PATH="\${PATH#*:}"
if [ "$1" = hash-object ] && [ "$4" = ${settingsPath} ]; then
    result=$(git "$@") || exit $?
    git update-index --add --cacheinfo 100644,${userBlob},${settingsPath} || exit $?
    printf '%s\\n' "$result"
    exit 0
fi
exec git "$@"
`,
                { mode: 0o700 },
            );
            await withProcessGlobalTestLock(async () => {
                const path = process.env.PATH;
                process.env.PATH = `${bin}:${path ?? ""}`;
                try {
                    await expect(
                        publishExecutionWorktreeIsolated({
                            project,
                            planId: crypto.randomUUID(),
                            landingBranch: "main",
                            sourceCommit: source,
                            assertCurrent: () => Promise.resolve(),
                        }),
                    ).rejects.toThrow(/local edits|untracked working tree file/i);
                } finally {
                    if (path === undefined) delete process.env.PATH;
                    else process.env.PATH = path;
                }
            });
            expect(git(cwd, "ls-files", "--stage", "--", settingsPath)).toBe(`100644 ${userBlob} 0\t${settingsPath}`);
            expect(git(cwd, "rev-parse", "HEAD")).toBe(base);
            expect(await readFile(settings, "utf8")).toBe('{"owner":"reviewed"}\n');
        },
    );

    test("keeps an upstream branch that changes after publication reads its tip", async () => {
        const { cwd, project } = await fixture(true);
        const remote = await mkdtemp(join(tmpdir(), "runwield-publication-remote-"));
        directories.push(remote);
        git(remote, "init", "--bare", "-q", "-b", "main");
        git(cwd, "remote", "add", "upstream", remote);
        git(cwd, "push", "-qu", "upstream", "main");
        const base = git(cwd, "rev-parse", "HEAD");
        const external = git(cwd, "commit-tree", "HEAD^{tree}", "-p", base, "-m", "Advance upstream");
        git(cwd, "push", "-q", "upstream", `${external}:refs/heads/external`);
        await writeFile(join(cwd, "source.txt"), "publish my change\n");
        git(cwd, "add", "source.txt");
        const source = git(cwd, "commit-tree", git(cwd, "write-tree"), "-p", base, "-m", "Prepare source");
        let checks = 0;
        await expect(
            publishExecutionWorktreeIsolated({
                project,
                planId: crypto.randomUUID(),
                landingBranch: "main",
                sourceCommit: source,
                remote: { name: "upstream", ref: "refs/heads/main" },
                assertCurrent() {
                    checks++;
                    if (checks === 2) {
                        git(remote, "update-ref", "refs/heads/main", external, base);
                        git(cwd, "fetch", "-q", "upstream");
                    }
                    return Promise.resolve();
                },
            }),
        ).rejects.toThrow("stale info");
        expect(git(remote, "rev-parse", "main")).toBe(external);
        expect(git(cwd, "rev-parse", "refs/remotes/upstream/main")).toBe(external);
    });
});

for (const mode of ["interrupted fold", "staged stray", "untracked stray", "failed delivery"] as const) {
    const interruptFold = mode !== "failed delivery";
    const moved = mode === "staged stray" || mode === "untracked stray";
    const title = moved
        ? `${mode === "untracked stray" ? "R3-10" : "CORE-PUB-29"}: staging preserves the ${mode} after the landing tip moves during a fold`
        : `CORE-PUB-24: staging ${interruptFold ? "resumes an interrupted fold" : "reuses an adjusted merge after failed delivery"}`;
    test(title, async () => {
        const { cwd, project } = await fixture(true);
        const base = git(cwd, "rev-parse", "HEAD");
        git(cwd, "switch", "-qc", "source");
        await writeFile(join(cwd, "source.txt"), "reviewed\n");
        git(cwd, "commit", "-qam", "Source");
        const sourceCommit = git(cwd, "rev-parse", "HEAD");
        git(cwd, "switch", "-q", "main");
        git(cwd, "commit", "--allow-empty", "-qm", "Advance landing");
        let target = git(cwd, "rev-parse", "HEAD");
        const planId = crypto.randomUUID();
        const stage = join(project.path, "staging", planId);
        setExactProjectCustomSetting("worktree_setup_command", "true", cwd);
        const hooks = join(cwd, ".git", "hooks");
        git(cwd, "config", "core.hooksPath", hooks);
        await writeFile(
            join(hooks, "pre-commit"),
            `#!/bin/sh
set -eu
printf '.hook-counter\n' >> "$(git rev-parse --git-common-dir)/info/exclude"
printf '1\n' >> .hook-counter
printf 'formatted\n' > source.txt
`,
            { mode: 0o755 },
        );
        const saved: { merge?: StagingMerge } = {};
        let stop = interruptFold;
        let stopBeforeCheckpoint = false;
        const preserved: string[] = [];
        const publish = () =>
            publishExecutionWorktreeIsolated({
                project,
                planId,
                sourceCommit,
                landingBranch: "main",
                stagingMerge: saved.merge,
                onPreservedFiles(path) {
                    preserved.push(path);
                },
                onStagingMerge(merge) {
                    if (stopBeforeCheckpoint)
                        return Promise.reject(new Error("Interrupted before saving the new merge"));
                    saved.merge = merge;
                    if (merge.fold && stop) return Promise.reject(new Error("Interrupted after saving the fold"));
                    return Promise.resolve();
                },
                async assertCurrent() {},
            });
        if (!interruptFold) await writeFile(join(cwd, "source.txt"), "blocking landing edit\n");
        await expect(publish()).rejects.toThrow(interruptFold ? "Could not integrate" : "has local edits");
        expect(git(cwd, "rev-parse", "main")).toBe(target);
        if (interruptFold) {
            const fold = saved.merge?.fold;
            if (!fold) throw new Error("Expected a saved fold checkpoint");
            expect(fold.site).toBe("staging_merge");
            expect(git(stage, "status", "--porcelain")).toContain("source.txt");
            stop = false;
            if (moved) {
                await writeFile(join(stage, "stray.txt"), "stray after fold checkpoint\n");
                if (mode === "staged stray") {
                    git(stage, "add", "stray.txt");
                    expect(git(stage, "write-tree")).not.toBe(fold.tree);
                } else {
                    expect(git(stage, "write-tree")).toBe(fold.tree);
                    expect(git(stage, "status", "--porcelain", "--", "stray.txt")).toBe("?? stray.txt");
                }
                const next = git(cwd, "commit-tree", "main^{tree}", "-p", target, "-m", "New landing tip");
                git(cwd, "update-ref", "refs/heads/main", next, target);
                target = next;
                const stale = saved.merge;
                stopBeforeCheckpoint = true;
                await expect(publish()).rejects.toThrow("Interrupted before saving the new merge");
                expect(saved.merge).toBe(stale);
                expect(git(stage, "rev-parse", "HEAD")).toBe(target);
                expect(git(stage, "rev-parse", "MERGE_HEAD")).toBe(sourceCommit);
                stopBeforeCheckpoint = false;
            }
        } else {
            const original = saved.merge?.commit;
            expect(saved.merge?.adjustment?.site).toBe("staging_merge");
            await writeFile(join(cwd, "source.txt"), "before\n");
            const impostor = git(
                stage,
                "commit-tree",
                `${base}^{tree}`,
                "-p",
                target,
                "-p",
                sourceCommit,
                "-m",
                "Unexplained rewrite",
            );
            git(stage, "checkout", "--detach", impostor);
            await expect(publish()).rejects.toThrow("reviewed source changed");
            expect(git(cwd, "rev-parse", "main")).toBe(target);
            expect(original).toBeDefined();
            git(stage, "checkout", "--detach", original!);
            await writeFile(join(stage, "stray.txt"), "stray after merge\n");
        }
        const landed = await publish();
        expect(saved.merge?.fold).toBeUndefined();
        if (mode === "interrupted fold") expect(preserved).toEqual([]);
        else {
            expect(preserved).toHaveLength(1);
            expect(await readFile(join(preserved[0]!, "stray.txt"), "utf8")).toBe(
                moved ? "stray after fold checkpoint\n" : "stray after merge\n",
            );
            expect(await readdir(preserved[0]!)).toEqual(["stray.txt"]);
            expect(git(cwd, "ls-tree", "main", "stray.txt")).toBe("");
        }
        expect(saved.merge?.adjustment).toEqual({
            site: "staging_merge",
            files: ["source.txt"],
            expectedTree: git(cwd, "rev-parse", `${sourceCommit}^{tree}`),
            committedTree: git(cwd, "rev-parse", "main^{tree}"),
        });
        expect(landed).toBe(git(cwd, "rev-parse", "main"));
        expect(git(cwd, "show", "-s", "--format=%P", landed)).toBe(`${target} ${sourceCommit}`);
        expect(git(cwd, "show", "main:source.txt")).toBe("formatted");
        expect(await readFile(join(stage, ".hook-counter"), "utf8")).toBe(moved ? "1\n1\n" : "1\n");
    });
}

for (const window of [
    "before checkpoint",
    "before commit",
    "before commit with a moved target",
    "after commit",
] as const) {
    const beforeCheckpoint = window === "before checkpoint";
    const moved = window === "before commit with a moved target";
    const beforeCommit = window !== "after commit";
    const scenario = moved
        ? "CORE-PUB-29: staging resumes the replacement merge before its checkpoint is saved"
        : beforeCheckpoint
          ? "CORE-PUB-27: staging resumes a setup merge without a checkpoint"
          : beforeCommit
            ? "CORE-PUB-27: staging resumes a saved setup merge before commit"
            : "CORE-PUB-27: staging resumes a hook-adjusted setup merge";
    test(scenario, async () => {
        const { cwd, project } = await fixture(true);
        const base = git(cwd, "rev-parse", "HEAD");
        await writeFile(join(cwd, "source.txt"), "reviewed\n");
        git(cwd, "add", "source.txt");
        const sourceCommit = git(cwd, "commit-tree", git(cwd, "write-tree"), "-p", base, "-m", "Reviewed source");
        git(cwd, "reset", "--hard", base);
        git(cwd, "commit", "--allow-empty", "-qm", "Advance landing");
        let target = git(cwd, "rev-parse", "main");
        const planId = crypto.randomUUID();
        const stage = join(project.path, "staging", planId);
        const hooks = join(cwd, ".git", "hooks");
        git(cwd, "config", "core.hooksPath", hooks);
        setExactProjectCustomSetting("worktree_setup_command", "printf 'setup\\n' > setup.txt", cwd);
        await writeFile(
            join(hooks, "pre-commit"),
            "#!/bin/sh\nprintf 'formatted\\n' > source.txt\ngit add source.txt\n",
            { mode: 0o755 },
        );
        if (!beforeCommit) {
            const marker = join(cwd, ".git", "interrupted");
            await writeFile(
                join(hooks, "post-commit"),
                `#!/bin/sh
if test ! -f '${marker}'; then touch '${marker}'; kill -TERM "$PPID"; fi
`,
                { mode: 0o755 },
            );
        }
        let saved: StagingMerge | undefined;
        let stop = beforeCommit;
        let saveCheckpoint = !beforeCheckpoint;
        const publish = () =>
            publishExecutionWorktreeIsolated({
                project,
                planId,
                sourceCommit,
                landingBranch: "main",
                stagingMerge: saved,
                onStagingMerge(merge) {
                    if (!stop || saveCheckpoint) saved = merge;
                    return stop ? Promise.reject(new Error("Interrupted before commit")) : Promise.resolve();
                },
                async assertCurrent() {},
            });
        await expect(publish()).rejects.toThrow(beforeCommit ? "Interrupted before commit" : "Could not integrate");
        expect(saved?.commit).toBeUndefined();
        expect(git(cwd, "rev-parse", "main")).toBe(target);
        if (beforeCommit) expect(git(stage, "rev-parse", "MERGE_HEAD")).toBe(sourceCommit);
        if (moved) {
            const stale = saved;
            const next = git(cwd, "commit-tree", "main^{tree}", "-p", target, "-m", "New landing tip");
            git(cwd, "update-ref", "refs/heads/main", next, target);
            target = next;
            saveCheckpoint = false;
            await expect(publish()).rejects.toThrow("Interrupted before commit");
            expect(saved).toBe(stale);
            expect(git(stage, "rev-parse", "HEAD")).toBe(target);
            expect(git(stage, "rev-parse", "MERGE_HEAD")).toBe(sourceCommit);
        }
        const committed = beforeCommit ? undefined : git(stage, "rev-parse", "HEAD");
        stop = false;
        const landed = await publish();
        if (committed) expect(landed).toBe(committed);
        expect(git(cwd, "show", "-s", "--format=%P", landed)).toBe(`${target} ${sourceCommit}`);
        expect(git(cwd, "show", "main:source.txt")).toBe("formatted");
        expect(git(cwd, "show", "main:setup.txt")).toBe("setup");
        expect(saved?.setupAdjustment?.files).toEqual(["setup.txt"]);
        expect(saved?.adjustment?.files).toEqual(["source.txt"]);
        expect(saved?.setupAdjustment?.committedTree).toBe(saved?.adjustment?.expectedTree);
    });
}

test("CORE-PUB-20: setup keeps a staged resolution beside an open conflict", async () => {
    const { cwd, project } = await fixture(true);
    for (const name of ["first.txt", "second.txt"]) await writeFile(join(cwd, name), "base\n");
    git(cwd, "add", "first.txt", "second.txt");
    git(cwd, "commit", "-qm", "Track both conflict paths");
    const base = git(cwd, "rev-parse", "HEAD");
    for (const name of ["first.txt", "second.txt"]) await writeFile(join(cwd, name), "source\n");
    git(cwd, "add", "first.txt", "second.txt");
    const sourceCommit = git(cwd, "commit-tree", git(cwd, "write-tree"), "-p", base, "-m", "Source edits");
    for (const name of ["first.txt", "second.txt"]) await writeFile(join(cwd, name), "landing\n");
    git(cwd, "commit", "-qam", "Landing edits");
    const planId = crypto.randomUUID();
    const input = { project, planId, sourceCommit, landingBranch: "main", assertCurrent: async () => {} };
    const conflict = await publishExecutionWorktreeIsolated(input).then(
        () => {
            throw new Error("Expected a publication conflict");
        },
        (error: Error) => {
            if (!(error instanceof PublicationConflict)) throw error;
            return error;
        },
    );
    const stage = conflict.cwd;
    await writeFile(join(stage, "first.txt"), "first resolution\n");
    git(stage, "add", "first.txt");
    const first = git(stage, "ls-files", "-s", "first.txt");
    const second = git(stage, "ls-files", "-s", "second.txt");
    expect(first).toMatch(/ 0\tfirst\.txt$/);
    expect(second.split("\n").map((entry) => entry.split(" ")[2])).toEqual([
        "1\tsecond.txt",
        "2\tsecond.txt",
        "3\tsecond.txt",
    ]);
    setExactProjectCustomSetting("worktree_setup_command", "git reset -q HEAD -- first.txt", cwd);
    await preparePublicationRepair(input, conflict.evidence);
    expect(git(stage, "ls-files", "-s", "first.txt")).toBe(first);
    expect(git(stage, "ls-files", "-s", "second.txt")).toBe(second);
    await writeFile(join(stage, "second.txt"), "second resolution\n");
    git(stage, "add", "second.txt");
    const sealed = await sealPublicationRepair(input, conflict.evidence);
    if (!("commit" in sealed) || !sealed.commit) throw new Error("Expected a sealed merge");
    await publishExecutionWorktreeIsolated({
        ...input,
        repair: { evidence: conflict.evidence, commit: sealed.commit },
    });
    expect(git(cwd, "show", "main:first.txt")).toBe("first resolution");
    expect(git(cwd, "show", "main:second.txt")).toBe("second resolution");
});

test("hook-running Git commits use the shared hook module", async () => {
    const directory = new URL("./", import.meta.url);
    for (const file of await readdir(directory, { recursive: true })) {
        if (
            !file.endsWith(".ts") ||
            file.endsWith(".test.ts") ||
            file === "hook-commit.ts" ||
            file.split("/").includes("node_modules")
        )
            continue;
        const source = await Bun.file(new URL(file, directory)).text();
        expect(source).not.toContain("--no-verify");
        expect(source).not.toContain("Worktree setup changed project files");
        expect(source).not.toContain("The staged resolution changed before committing");
        const outsideHookModule = source.replace(/\bcommitThroughHooks\s*\([^;]*?\[\s*["'](?:commit|merge)["']/gs, "");
        // Match command literals even when a local wrapper, rather than executionGit, takes the arguments.
        expect(outsideHookModule, file).not.toMatch(/(?:[(,\[]\s*)["']commit["'](?=\s*[,\])])/);
        expect(outsideHookModule, file).not.toMatch(/["']merge["']\s*,\s*["']--(?!ff-only["'])/);
        expect(outsideHookModule, file).not.toMatch(
            /(?:\bexecutionGit(?:WithSignal)?\s*\([^;]*?|[(\[]\s*)["']merge["'](?!\s*,\s*["']--ff-only["'])/s,
        );
    }
});

test("staging saves checkout hook files and staged-only entries before merging", async () => {
    const { cwd, project } = await fixture(true);
    git(cwd, "switch", "-qc", "source");
    await writeFile(join(cwd, "source.txt"), "reviewed\n");
    git(cwd, "commit", "-qam", "Source");
    const sourceCommit = git(cwd, "rev-parse", "HEAD");
    git(cwd, "switch", "-q", "main");
    const hooks = join(cwd, ".git", "hooks");
    git(cwd, "config", "core.hooksPath", hooks);
    const planId = crypto.randomUUID();
    await writeFile(
        join(hooks, "post-checkout"),
        `#!/bin/sh
set -eu
printf 'stray\n' >> source.txt
printf 'index only\n' > index-only.txt
git add index-only.txt
rm index-only.txt
printf 'staged version\n' > two-versions.txt
git add two-versions.txt
printf 'working version\n' > two-versions.txt
ln -s ../outside stray-link
`,
        { mode: 0o755 },
    );
    const preserved: string[] = [];
    await expect(
        publishExecutionWorktreeIsolated({
            project,
            planId,
            sourceCommit,
            landingBranch: "main",
            async assertCurrent() {},
            onPreservedFiles(path) {
                preserved.push(path);
            },
        }),
    ).resolves.toBe(sourceCommit);
    expect(preserved).toHaveLength(1);
    expect(preserved[0]).toStartWith(join(project.path, "staging-preserved", planId));
    expect(await readFile(join(preserved[0]!, "source.txt"), "utf8")).toBe("before\nstray\n");
    expect(await readFile(join(preserved[0]!, "index-only.txt"), "utf8")).toBe("index only\n");
    expect(await readlink(join(preserved[0]!, "stray-link"))).toBe("../outside");
    expect(await readFile(join(preserved[0]!, "two-versions.txt"), "utf8")).toBe("working version\n");
    const metadata = (await readdir(preserved[0]!)).find((name) => name.startsWith(".index-"));
    expect(await readFile(join(preserved[0]!, metadata!, "staged.patch"), "utf8")).toContain("+staged version\n");
    expect(git(cwd, "show", "main:source.txt")).toBe("reviewed");
    expect(git(join(project.path, "staging", planId), "status", "--porcelain")).toBe("");
});

test("a superseded staging commit does not block publication or lose a tracked edit hidden by Git's cache", async () => {
    const { cwd, project } = await fixture(true);
    git(cwd, "config", "core.trustctime", "false");
    const target = git(cwd, "rev-parse", "HEAD");
    git(cwd, "switch", "-qc", "source");
    await writeFile(join(cwd, "source.txt"), "reviewed\n");
    git(cwd, "commit", "-qam", "Current candidate");
    const sourceCommit = git(cwd, "rev-parse", "HEAD");
    git(cwd, "switch", "-q", "main");
    const planId = crypto.randomUUID();
    const stage = join(project.path, "staging", planId);
    const previous = git(cwd, "commit-tree", `${target}^{tree}`, "-p", target, "-m", "Superseded candidate");
    git(cwd, "worktree", "add", "--detach", stage, previous);
    const file = join(stage, "source.txt");
    const time = new Date("2000-01-01T00:00:00Z");
    await utimes(file, time, time);
    git(stage, "update-index", "--refresh");
    await writeFile(file, "hidden\n");
    await utimes(file, time, time);
    expect(git(stage, "status", "--porcelain")).toBe("");
    const preserved: string[] = [];
    expect(
        await publishExecutionWorktreeIsolated({
            project,
            planId,
            sourceCommit,
            landingBranch: "main",
            async assertCurrent() {},
            onPreservedFiles(path) {
                preserved.push(path);
            },
        }),
    ).toBe(sourceCommit);
    expect(await readFile(join(preserved[0]!, "source.txt"), "utf8")).toBe("hidden\n");
    expect(await readFile(file, "utf8")).toBe("reviewed\n");
    expect(git(stage, "status", "--porcelain")).toBe("");
});

test("repair reintegration saves stray files without replacing the previous repair", async () => {
    const { cwd, project } = await fixture(true);
    const previousTarget = git(cwd, "rev-parse", "HEAD");
    git(cwd, "switch", "-qc", "source");
    await writeFile(join(cwd, "source.txt"), "source\n");
    git(cwd, "commit", "-qam", "Source");
    const sourceCommit = git(cwd, "rev-parse", "HEAD");
    git(cwd, "switch", "-q", "main");
    await writeFile(join(cwd, "new.txt"), "new landing file\n");
    git(cwd, "add", "new.txt");
    git(cwd, "commit", "-qm", "Advance landing");
    const targetHead = git(cwd, "rev-parse", "HEAD");
    const previousRepairCommit = git(
        cwd,
        "commit-tree",
        `${sourceCommit}^{tree}`,
        "-p",
        previousTarget,
        "-p",
        sourceCommit,
        "-m",
        "Accepted repair",
    );
    const planId = crypto.randomUUID();
    const stage = join(project.path, "staging", planId);
    git(cwd, "worktree", "add", "--detach", stage, previousRepairCommit);
    await writeFile(join(stage, "untracked.txt"), "reintegration stray\n");
    const preserved: string[] = [];
    const result = await preparePublicationRepair(
        {
            project,
            planId,
            sourceCommit,
            landingBranch: "main",
            async assertCurrent() {},
            onPreservedFiles(path) {
                preserved.push(path);
            },
        },
        { landingBranch: "main", targetHead, sourceCommit, previousRepairCommit, createRemote: false },
    );
    expect(result.merging).toBe(false);
    expect(git(stage, "show", "-s", "--format=%P", result.head)).toBe(`${previousRepairCommit} ${targetHead}`);
    expect(git(stage, "show", "HEAD:source.txt")).toBe("source");
    expect(await readFile(join(preserved[0]!, "untracked.txt"), "utf8")).toBe("reintegration stray\n");
    expect(git(stage, "status", "--porcelain")).toBe("");
});

test("retired publication errors are absent and the staging-recovery scenario is documented", async () => {
    const directory = new URL("./", import.meta.url);
    for (const file of await readdir(directory, { recursive: true })) {
        if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
        const source = await Bun.file(new URL(file, directory)).text();
        expect(source).not.toMatch(
            /changed while committing|changed while sealing|accepted publication repair changed|publication checkout has unfinished changes/,
        );
    }
    const prd = await Bun.file(new URL("../../docs/prd/runwield-core-prd.md", import.meta.url)).text();
    expect(prd).toContain("#delivery-and-publication");
    for (let id = 10; id <= 16; id++) expect(prd).toContain(`**CORE-PUB-${id}**`);
});

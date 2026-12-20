import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalHash, openPlanStore, PlanInUse, planRevision } from "@runwield/plan-store";
import { captureWorktreeTree, openRegistry, projectGit, projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { startActiveExecutionWorkflow } from "./execution-start.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { openCheckoutWorkflow } from "./checkout.ts";
import { finishPlanPublication, publishValidatedPlan, verifyPublication } from "./publication.ts";
import { publishExecutionWorktreeIsolated } from "./isolated-publication.ts";
import type { ExecutionPreparationHost } from "./host-contract.ts";
import type { ActiveExecutionWorkflow } from "./state.ts";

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

const proceed = { outcome: "selected", value: "proceed" };
const cancel = { outcome: "selected", value: "cancel" };

describe("execution with the Plan Store", () => {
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
        expect(first.executionCwd).not.toBe(cwd);
        expect(await readFile(join(first.executionCwd!, "source.txt"), "utf8")).toBe("before\n");
        await writeFile(join(first.executionCwd!, "source.txt"), "after\n");
        await plans.unlock(first.writer!);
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
            host: executionHost(cwd, () => Promise.resolve(proceed)),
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
            return request.prompt.startsWith("The Plan") ? proceed : cancel;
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

    test("keeps setup failures resumable without starting execution", async () => {
        const { cwd, project, plans, approve } = await fixture(true);
        const plan = await approve("setup");
        setExactProjectCustomSetting("worktree_setup_command", "exit 7", cwd);
        await expect(startActiveExecutionWorkflow({ project, planId: plan.id })).rejects.toThrow("failed (exit 7)");
        expect((await plans.get(plan.id)).state.executionId).toBeUndefined();
        const host = executionHost(cwd, () => Promise.resolve(proceed));
        host.setupInteraction.requestCommand = (request) => {
            expect(request.defaultValue).toBe("exit 7");
            return Promise.resolve("");
        };
        const workflow = await startActiveExecutionWorkflow({ project, planId: plan.id, host });
        expect(workflow.executionStarted).toBe(true);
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
        const plan = await approve("publish");
        const workflow = await openCheckoutWorkflow({ cwd, planName: plan.name, planId: plan.id });
        const attempt = await workflow.startOrResume();
        const { executionCwd, executionId, writer } = attempt.state;
        await writeFile(join(executionCwd!, "source.txt"), "delivered\n");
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
        const published = await publishValidatedPlan(project, writer!, executionId!, hash, { expectedTree });
        expect(published.state.publication).toEqual({
            status: "published",
            landingBranch: "main",
            commit: git(cwd, "rev-parse", "HEAD"),
        });
        expect(published.state.status).toBe("reviewed");
        expect(await readFile(join(cwd, "source.txt"), "utf8")).toBe("delivered\n");
        const verified = await finishPlanPublication(project, writer!, executionId!, hash);
        expect(verified.state.status).toBe("verified");
        expect(await finishPlanPublication(project, writer!, executionId!, hash)).toEqual(verified);
        await expect(readFile(join(stage, "source.txt"), "utf8")).rejects.toThrow("ENOENT");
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

    test("untargeted standalone work starts from the default branch while another branch is checked out", async () => {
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

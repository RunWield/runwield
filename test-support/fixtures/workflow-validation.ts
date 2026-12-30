import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { approvalHash, openPlanStore, planRevision, type PlanSettings } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import type {
    ValidationHostRequest,
    ValidationHostResume,
    WorkflowValidationResult,
} from "@runwield/workflow/host-contract";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";

export function request<K extends ValidationHostRequest["kind"]>(result: WorkflowValidationResult, kind: K) {
    assert.equal(result.kind, "host_request", result.reason ?? "Expected a pending request.");
    assert.equal(result.hostRequest?.kind, kind);
    return result.hostRequest as Extract<ValidationHostRequest, { kind: K }>;
}

export async function gitExecutionFixture(
    t: TestContext,
    body = "# Plan\n\nUpdate source.txt.",
    notes?: string,
    settings?: PlanSettings,
) {
    const root = await mkdtemp(join(tmpdir(), "runwield-validation-worktree-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "test@example.com");
    git(root, "config", "user.name", "Validation test");
    await writeFile(join(root, "source.txt"), "before\n");
    await writeFile(join(root, ".gitignore"), ".ci-cache/\n.wld/\n");
    if (notes) await writeFile(join(root, "notes.txt"), notes);
    git(root, "add", "--all");
    git(root, "commit", "-qm", "Base");
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "changes", body, settings });
    const writer = await plans.lock(plan.id, "test");
    const approved = await plans.approve(plan.id, approvalHash(plan.body), writer);
    const workspace = await projectGit.prepareWorktree(project, plan.id, "main");
    const started = await plans.start(writer, planRevision(approved), {
        mode: "worktree",
        baseBranch: "main",
        baseCommit: git(root, "rev-parse", "HEAD"),
        baselineTree: git(root, "rev-parse", "HEAD^{tree}"),
    });
    setExactProjectCustomSetting("codereview", "none", root);
    const args = {
        projectRoot: root,
        planName: plan.name,
        writer,
        expectedExecutionId: started.state.executionId,
        runtime: { kind: "host" as const },
    };
    return { root, git, project, plans, plan, workspace, args };
}

export async function gitValidationFixture(
    t: TestContext,
    body?: string,
    implementation = "after\n",
    settings?: PlanSettings,
) {
    const fixture = await gitExecutionFixture(t, body, undefined, settings);
    const {
        workspace,
        git,
        plans,
        args: { writer },
    } = fixture;
    await writeFile(join(workspace.path, "source.txt"), implementation);
    git(workspace.path, "commit", "-qam", "Implementation");
    await plans.advance(writer, { type: "implement", commit: git(workspace.path, "rev-parse", "HEAD") });
    return fixture;
}

export function publicationHooks(root: string, git: (cwd: string, ...args: string[]) => string) {
    const hooks = join(root, ".git", "hooks");
    git(root, "config", "core.hooksPath", hooks);
    return (name: string, body: string) =>
        writeFile(join(hooks, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
}

export async function conflictRepairWithHook(t: TestContext, hook: string, sourceHook?: string, bare?: string) {
    const fixture = await gitValidationFixture(t);
    const { root, git, plans, plan, workspace, args } = fixture;
    setExactProjectCustomSetting("codereview", "always", root);
    await workflowExecutionPreferences.update(root, "project", {
        key: "autoMergePlansIntoTargetBranch",
        enabled: true,
    });
    await workflowValidationCommand.save(root, "true");
    await writeFile(join(root, "source.txt"), "landing\n");
    git(root, "commit", "-qam", "Advance landing");
    const target = git(root, "rev-parse", "HEAD");
    if (bare) {
        await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
        git(root, "clone", "--bare", ".", bare);
        git(root, "remote", "add", "origin", bare);
        git(root, "fetch", "origin");
        git(root, "branch", "--set-upstream-to=origin/main", "main");
    }
    const install = publicationHooks(root, git);
    setExactProjectCustomSetting("worktree_setup_command", "true", root);
    if (sourceHook) {
        await writeFile(join(workspace.path, "source.txt"), "pending source seal\n");
        await install("pre-commit", sourceHook);
    }
    const advance = (hostResume?: ValidationHostResume) => runValidationAttempt({ ...args, hostResume });
    const reviewer = request(await advance(), "reviewer");
    const review = request(
        await advance({
            kind: "reviewer",
            identity: reviewer.identity,
            outcome: { approved: true },
            coverage: [{ scope: "full", path: "source.txt", start: 0, end: Buffer.byteLength(reviewer.fullDiff) }],
        }),
        "decision",
    );
    const repair = request(
        await advance({ kind: "decision", identity: review.identity, answer: { outcome: "approved" } }),
        "repair",
    );
    const complete = (task: typeof repair) =>
        advance({ kind: "task_completed", identity: task.identity, report: "Staged the resolution." });
    await writeFile(join(repair.cwd, "source.txt"), "resolved\n");
    git(repair.cwd, "add", "source.txt");
    const expectedTree = git(repair.cwd, "write-tree");
    const source = git(workspace.path, "rev-parse", "HEAD");
    await install("pre-commit", hook);
    const saved = () => plans.get(plan.id);
    return { ...fixture, repair, source, target, expectedTree, advance, complete, saved, install };
}

export async function reviewedPublication(t: TestContext, site: "source_seal" | "staging_merge", notes?: string) {
    const fixture = notes ? await gitExecutionFixture(t, undefined, notes) : await gitValidationFixture(t);
    if (notes) {
        const { git, workspace, plans, args } = fixture;
        await writeFile(join(workspace.path, "notes.txt"), notes.replace("before", "after"));
        git(workspace.path, "commit", "-qam", "Implementation");
        await plans.advance(args.writer, { type: "implement", commit: git(workspace.path, "rev-parse", "HEAD") });
    }
    const { root, git, workspace, plan, plans, args } = fixture;
    await workflowExecutionPreferences.update(root, "project", {
        key: "autoMergePlansIntoTargetBranch",
        enabled: true,
    });
    setExactProjectCustomSetting("codereview", "always", root);
    setExactProjectCustomSetting("worktree_setup_command", "true", root);
    await workflowValidationCommand.save(root, "true");
    const source = git(workspace.path, "rev-parse", "HEAD");
    if (site === "source_seal") await writeFile(join(workspace.path, "source.txt"), "pending seal\n");
    else git(root, "commit", "--allow-empty", "-qm", "Advance landing without a conflict");
    const target = git(root, "rev-parse", "HEAD");
    const advance = (hostResume?: ValidationHostResume) => runValidationAttempt({ ...args, hostResume });
    const approveCode = (decision: Extract<ValidationHostRequest, { kind: "decision" }>) => {
        assert.equal(decision.interaction.type, "code_review");
        return advance({ kind: "decision", identity: decision.identity, answer: { outcome: "approved" } });
    };
    const approve = async (review: Extract<ValidationHostRequest, { kind: "reviewer" }>) =>
        approveCode(
            request(await advance(verdict(review, { approved: true }, notes ? "notes.txt" : "source.txt")), "decision"),
        );
    const review = request(await advance(), "reviewer");
    const saved = () => plans.get(plan.id);
    return {
        ...fixture,
        source,
        target,
        advance,
        approve,
        approveCode,
        review,
        saved,
        install: publicationHooks(root, git),
    };
}

export function finishRepair(repair: Extract<ValidationHostRequest, { kind: "repair" }>): ValidationHostResume {
    return { kind: "task_completed", identity: repair.identity, report: "Updated the implementation." };
}

export function choose(
    decision: Extract<ValidationHostRequest, { kind: "decision" }>,
    value: string,
): ValidationHostResume {
    return { kind: "decision", identity: decision.identity, answer: { outcome: "selected", value } };
}

export function verdict(
    review: Extract<ValidationHostRequest, { kind: "reviewer" }>,
    outcome: NonNullable<Extract<ValidationHostResume, { kind: "reviewer" }>["outcome"]>,
    path = "source.txt",
): ValidationHostResume {
    const diff = review.requiredScope === "full" ? review.fullDiff : review.repairDiff;
    return {
        kind: "reviewer",
        identity: review.identity,
        outcome,
        coverage: diff ? [{ scope: review.requiredScope, path, start: 0, end: Buffer.byteLength(diff) }] : [],
    };
}

export async function directDelivery(root: string) {
    await workflowExecutionPreferences.update(root, "project", {
        key: "autoMergePlansIntoTargetBranch",
        enabled: true,
    });
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
}

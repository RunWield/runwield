import { HostedSession } from "@runwield/session-runtime/host";
import { createValidationSessionPort } from "@runwield/session-runtime/host/validation";
import { readValidationCheckpoint } from "@runwield/workflow/validation-attempt";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { attachRecorder, makeUi } from "../../test-support/integration/workflow/validation-test-helpers.ts";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { openRegistry, projectGit, projects } from "@runwield/projects";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { mkdtemp as fsMkdtemp, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertEquals, assertExists, assertRejects, assertStringIncludes } from "../../test-support/assertions.ts";
import { loadWorkspaceDetail } from "./server/plan-adapter.ts";
import { loadOwnerPlanProgress } from "./server/owner-plan-progress.ts";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { makeManagedSessionFixture } from "../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";

const publicationFixture = defineCommittedGitFixture({ "README.md": "Before publication\n" });

async function loadProgress(projectRoot: string, options: Parameters<typeof loadOwnerPlanProgress>[1]) {
    const directory = await fsMkdtemp(join(tmpdir(), "progress-owner-store-"));
    const store = openOwnerCoordinationStore({ dbPath: join(directory, "owner.sqlite3") });
    try {
        const project = store.projects.register({ root: projectRoot });
        return await loadOwnerPlanProgress(store, { ...options, projectId: project.projectId });
    } finally {
        store.close();
        await fsRm(directory, { recursive: true, force: true });
    }
}

async function withExecution(run: (fixture: Awaited<ReturnType<typeof implementPlan>>) => Promise<void>) {
    const projectRoot = await publicationFixture.checkout();
    try {
        await run(await implementPlan(projectRoot));
    } finally {
        await fsRm(projectRoot, { recursive: true, force: true });
    }
}

async function implementPlan(projectRoot: string) {
    const project = await projects.open(projectRoot);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({
        name: "wording",
        body: "# Word the README more clearly",
        settings: { targetBranch: "main", executionAgent: "frontend-engineer" },
    });
    await plans.approve(plan.id, approvalHash(plan.body));
    const active = await startActiveExecutionWorkflow({ project, planId: plan.id });
    const writer = active.writer;
    assertExists(writer);
    const { executionCwd } = active;
    await fsWriteFile(join(executionCwd, "README.md"), "Implemented wording\n");
    await git(executionCwd, ["add", "README.md"]);
    await git(executionCwd, ["commit", "-m", "Update wording"]);
    const commit = await git(executionCwd, ["rev-parse", "HEAD"]);
    await plans.advance(writer, { type: "implement", commit });
    const progress = () => loadProgress(projectRoot, { projectId: project.id, planId: plan.id });
    const reviewed = async () => {
        await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
        return await plans.advance(writer, { type: "set_status", status: "reviewed" });
    };
    return { project, plans, plan, writer, executionCwd, commit, progress, reviewed };
}

test("Workspace progress does not infer publication from an upstream containing the implementation commit", async () => {
    await withExecution(async ({ project, progress, reviewed, commit }) => {
        const remote = await fsMkdtemp(join(tmpdir(), "workspace-progress-upstream-"));
        try {
            await git(remote, ["init", "--bare"]);
            await git(project.root, ["remote", "add", "origin", remote]);
            await git(project.root, ["push", "-u", "origin", "main"]);
            const original = await git(project.root, ["rev-parse", "HEAD"]);
            await reviewed();
            const before = await progress();
            await git(project.root, ["push", "origin", `${commit}:refs/heads/main`]);
            await git(project.root, ["fetch", "origin"]);
            const after = await progress();
            assertEquals(after.plan.status, "reviewed");
            assertEquals(after.overall.settled, false);
            assertEquals(after.overall, before.overall);
            assertEquals(await git(project.root, ["rev-parse", "HEAD"]), original);
            assertEquals(await fsReadFile(join(project.root, "README.md"), "utf8"), "Before publication\n");
        } finally {
            await fsRm(remote, { recursive: true, force: true });
        }
    });
});

test("Workspace progress accepts a Session whose workflow stores the Plan name", async () => {
    await withRuntimeCommandFixture("workspace-progress-session-", async ({ homeDir, projectRoot }) => {
        const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot });
        try {
            const { plans } = openPlanStore(await projects.open(projectRoot));
            const plan = await plans.write({ name: "readme-wording", body: "# README wording" });
            await plans.approve(plan.id, approvalHash(plan.body));
            await fsWriteFile(
                fixture.transcriptPath,
                JSON.stringify({
                    type: "custom",
                    id: "workflow-context",
                    parentId: "entry-assistant",
                    timestamp: "2026-01-01T00:00:01.000Z",
                    customType: "runwield.workflow_context",
                    data: { planName: "readme-wording", routingIntent: "PLANNED_CHANGE" },
                }) + "\n",
                { flag: "a" },
            );
            const progress = await loadOwnerPlanProgress(fixture.store, {
                projectId: fixture.project.projectId,
                planId: plan.id,
                runwieldSessionId: fixture.session.runwieldSessionId,
            });
            assertEquals(progress.ok, true);
            assertEquals(progress.plan.planId, plan.id);
            assertEquals(progress.session?.projectionState, "ok");
        } finally {
            await fixture.cleanup();
        }
    });
});

test("Workspace progress reads the authoritative Plan once and leaves Git and saved evidence intact", async () => {
    await withExecution(async ({ project, plans, plan, writer, executionCwd, commit, progress }) => {
        const registryPath = join(project.path, "registry.json");
        const before = await plans.advance(writer, { type: "validation", outcome: { status: "passed" } });
        const registry = await fsReadFile(registryPath, "utf8");
        const report = await progress();
        assertEquals(report.plan.status, "implemented");
        assertEquals(report.stages.find(({ id }) => id === "execution")?.state, "passed");
        assertEquals(report.stages.find(({ id }) => id === "mechanical")?.state, "passed");
        assertEquals(
            report.progressFacts.some(({ kind, phase }) => kind === "validation_checkpoint" && phase === "semantic"),
            true,
        );
        assertEquals(report.readOnly, true);
        assertEquals(JSON.stringify(report).includes(project.path), false);
        assertEquals(JSON.stringify(report).includes(executionCwd), false);
        assertEquals(JSON.stringify(report).includes(before.state.executionId!), false);
        assertEquals(await fsReadFile(registryPath, "utf8"), registry);
        assertEquals(await git(executionCwd, ["rev-parse", "HEAD"]), commit);
        assertEquals(planRevision(await plans.get(plan.id)), planRevision(before));
    });
});

test("Workspace shows a publication failure while leaving the Plan reviewed", async () => {
    await withExecution(async ({ plans, writer, progress, reviewed }) => {
        await reviewed();
        await plans.advance(writer, {
            type: "publication",
            outcome: { status: "failed", reason: "Upstream unavailable." },
        });
        const report = await progress();
        assertEquals(report.plan.status, "reviewed");
        assertEquals(report.overall.state, "needs_attention");
        assertEquals(report.stages.find(({ id }) => id === "delivery")?.state, "needs_attention");
        assertEquals(report.stages.find(({ id }) => id === "completion")?.state, "pending");
        assertStringIncludes(JSON.stringify(report.progressFacts), "Upstream unavailable.");
    });
});

test("Workspace retains verified publication proof after execution worktree removal", async () => {
    await withExecution(async ({ project, plans, plan, writer, executionCwd, commit, progress, reviewed }) => {
        await reviewed();
        await git(project.root, ["merge", "--ff-only", commit]);
        await plans.advance(writer, {
            type: "publication",
            outcome: { status: "published", landingBranch: "main", commit },
        });
        const verified = await plans.advance(writer, { type: "verify", at: new Date().toISOString() });
        await git(project.root, ["worktree", "remove", executionCwd]);
        await openRegistry(project).setWorktree(plan.id, undefined);
        for (let repeat = 0; repeat < 2; repeat++) {
            const report = await progress();
            assertEquals(report.overall.state, "completed");
            assertEquals(report.plan.status, "verified");
        }
        await assertRejects(() => plans.start(writer), Error);
        assertEquals(planRevision(await plans.get(plan.id)), planRevision(verified));
    });
});

test("Workspace leaves reviewed work unsettled until the Store records publication proof", async () => {
    await withExecution(async ({ plans, writer, progress, reviewed }) => {
        await reviewed();
        await assertRejects(
            () => plans.advance(writer, { type: "verify", at: new Date().toISOString() }),
            Error,
            "complete publication",
        );
        const report = await progress();
        assertEquals(report.plan.status, "reviewed");
        assertEquals(report.overall.settled, false);
        assertEquals(report.stages.find(({ id }) => id === "completion")?.state, "pending");
    });
});

test("Workspace progress reads skipped checks from the saved attempt and Delivery Report", async () => {
    await withExecution(async ({ project, plans, plan, writer, progress }) => {
        setExactProjectCustomSetting("mechanicalValidation", "off", project.root);
        setExactProjectCustomSetting("codereview", "none", project.root);
        await workflowExecutionPreferences.update(project.root, "project", {
            key: "autoGenerateWorkRecords",
            enabled: false,
        });
        const args = { planName: plan.name, projectRoot: project.root, writer, runtime: { kind: "host" as const } };
        const initial = await runValidationAttempt(args);
        const reviewer = initial.hostRequest;
        if (reviewer?.kind !== "reviewer") throw new Error(initial.reason ?? "Expected AI review with checks off.");
        const paused = await progress();
        assertEquals(paused.plan.validationPhase, "semantic");
        const check = paused.stages.find(({ id }) => id === "mechanical");
        assertEquals(check?.state, "not_required");
        assertEquals(check?.detail, "Project checks did not run.");
        const delivered = await runValidationAttempt({
            ...args,
            hostResume: {
                kind: "reviewer",
                identity: reviewer.identity,
                outcome: { approved: true },
                coverage: [{ scope: "full", path: "README.md", start: 0, end: Buffer.byteLength(reviewer.fullDiff) }],
            },
        });
        assertEquals(delivered.kind, "verified");
        assertEquals((await plans.get(plan.id)).validationCheckpoint, undefined);
        const reopened = await progress();
        assertEquals(reopened.stages.find(({ id }) => id === "mechanical")?.state, "not_required");
    });
});

test("Workspace progress shows the saved CI failure and log at the repair limit", async () => {
    await withExecution(async ({ project, plans, plan, writer, progress }) => {
        await workflowValidationCommand.save(project.root, "echo 'README check failed'; exit 1");
        const args = { planName: plan.name, projectRoot: project.root, writer, runtime: { kind: "host" as const } };
        let result = await runValidationAttempt(args);
        for (let round = 0; round < 3; round++) {
            const repair = result.hostRequest;
            if (repair?.kind !== "repair") throw new Error(result.reason ?? "Expected a CI repair.");
            result = await runValidationAttempt({
                ...args,
                hostResume: {
                    kind: "task_completed",
                    identity: repair.identity,
                    report: "Tried to fix the check.",
                },
            });
        }
        assertEquals(result.hostRequest?.kind === "decision" && result.hostRequest.identity.key, "ci_limit");
        await plans.unlock(writer);
        const saved = readValidationCheckpoint(await openPlanStore(project).plans.get(plan.id));
        const logPath = saved?.ciFailure?.logPath;
        assertExists(logPath);
        const report = await progress();
        assertEquals(report.overall.state, "paused");
        const detail = report.stages.find(({ id }) => id === "mechanical")?.detail;
        assertStringIncludes(detail, "README check failed");
        assertStringIncludes(detail, logPath);
        assertEquals(report.overall.detail, detail);
    });
});

test("Workspace Plan detail keeps an AI review failure visible when Project checks are off", async () => {
    await withExecution(async ({ project, plan, writer, progress }) => {
        setExactProjectCustomSetting("mechanicalValidation", "off", project.root);
        const args = { planName: plan.name, projectRoot: project.root, writer, runtime: { kind: "host" as const } };
        const initial = await runValidationAttempt(args);
        const reviewer = initial.hostRequest;
        if (reviewer?.kind !== "reviewer") throw new Error(initial.reason ?? "Expected AI review with checks off.");
        const repaired = await runValidationAttempt({
            ...args,
            hostResume: {
                kind: "reviewer",
                identity: reviewer.identity,
                outcome: { approved: false, findings: [{ title: "Missing README instructions" }] },
                coverage: [{ scope: "full", path: "README.md", start: 0, end: Buffer.byteLength(reviewer.fullDiff) }],
            },
        });
        assertEquals(repaired.hostRequest?.kind, "repair");
        const detail = await loadWorkspaceDetail(project.root, plan.id);
        assertStringIncludes(detail.failureReason, "Missing README instructions");
        assertEquals((await progress()).stages.find(({ id }) => id === "mechanical")?.state, "not_required");
    });
});

test("a fresh Session recording delivery shows the saved passing check", async () => {
    await withExecution(async ({ project, plans, plan, writer }) => {
        setExactProjectCustomSetting("codereview", "none", project.root);
        await workflowExecutionPreferences.update(project.root, "project", {
            key: "autoGenerateWorkRecords",
            enabled: false,
        });
        await workflowValidationCommand.save(project.root, "true");
        const args = { planName: plan.name, projectRoot: project.root, writer, runtime: { kind: "host" as const } };
        const initial = await runValidationAttempt(args);
        const reviewer = initial.hostRequest;
        if (reviewer?.kind !== "reviewer")
            throw new Error(initial.reason ?? "Expected AI review after the full check.");
        const approved = await runValidationAttempt({
            ...args,
            singleStep: true,
            hostResume: {
                kind: "reviewer",
                identity: reviewer.identity,
                outcome: { approved: true },
                coverage: [{ scope: "full", path: "README.md", start: 0, end: Buffer.byteLength(reviewer.fullDiff) }],
            },
        });
        assertEquals(approved.continueValidation, true);
        const published = await runValidationAttempt({ ...args, singleStep: true });
        assertEquals(published.continueValidation, true);
        assertEquals(readValidationCheckpoint(await plans.get(plan.id))?.step, "record");

        const ui = makeUi();
        const hosted = attachRecorder(new HostedSession({ id: crypto.randomUUID(), cwd: project.root }), ui);
        const session = createValidationSessionPort(hosted);
        try {
            assertEquals(session.getCurrentProgress(), undefined);
            const delivered = await runValidationAttempt({
                ...args,
                runtime: {
                    kind: "core",
                    session,
                    bindPorts: () => ({
                        session,
                        git: projectGit,
                        localCI: { run: () => Promise.reject(new Error("Recording must not rerun checks.")) },
                    }),
                },
            });
            assertEquals(delivered.kind, "verified");
            const terminal = ui.systemCalls.find(
                ({ validationProgress }) => validationProgress?.deliveryReport,
            )?.validationProgress;
            assertEquals(
                terminal?.deliveryReport?.rows.find(({ label }) => label === "Mechanical tests / CI")?.outcome,
                "Passed",
            );
            assertEquals(terminal?.checks.ci, "passed");
        } finally {
            await hosted.dispose();
        }
    });
});

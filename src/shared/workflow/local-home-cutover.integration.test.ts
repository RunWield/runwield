import { test } from "node:test";
import { deepEqual, equal, notEqual, ok, rejects } from "node:assert/strict";
import { plans } from "@runwield/plans";
import { projects } from "@runwield/projects";
import { LaptopProjectStoreService } from "../remote/project-store-service.ts";
import { ProjectStoreClient } from "../remote/project-store-client.ts";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { join } from "node:path";
import { packageFixture, read, tree } from "../testing/plan-package-fixture.ts";
import { git } from "../git-test-fixture.ts";
import {
    capturePlanAccess,
    editCheckoutPlanBody,
    importPlans,
    loadPlanDetail,
    openProjectPlanLifecycle,
    openProjectPlanStore,
    savePlanBodyById,
    withLocalPlanWorkflow,
} from "../../plan-store/index.ts";
import { PlanNotFoundError, StalePlanBodyError, StalePlanWriteError } from "@runwield/plans/store";
import { hashPlanBody } from "@runwield/plans/format";
import { addEntry, findById, updateEntry, getWorktreeRegistryPath } from "@runwield/project-runtime/test-fixtures";
import { loadPlan } from "../testing/plan-query-fixture.ts";
import { seedPlanController } from "../testing/plan-state-fixture.ts";

async function retainedFixture() {
    const fixture = await packageFixture();
    const planId = "retained-plan";
    ok(plans.identity.isValid(planId));
    const directory = join(fixture.root, "docs/plans");
    await fs.mkdir(directory, { recursive: true });
    const source = join(directory, "active.md");
    await fs.writeFile(
        source,
        `---\nplanId: ${planId}\nclassification: PLANNED_CHANGE\nstatus: implemented\n---\n# Original attempt\n`,
    );
    await git(fixture.root, ["add", "docs"]);
    await git(fixture.root, ["commit", "-m", "legacy fixture"]);
    const commit = await git(fixture.root, ["rev-parse", "HEAD"]);
    const execution = join(fixture.root, "execution");
    await git(fixture.root, ["worktree", "add", "-b", "execution", execution]);
    await addEntry(fixture.root, {
        id: "original-attempt",
        planName: "active",
        planId,
        path: execution,
        branch: "execution",
        baseBranch: "main",
        baseRef: "main",
        baseCommit: commit,
        status: "active",
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
    });
    equal((await importPlans(fixture.root, source)).kind, "committed");
    const checkoutPath = join(execution, "docs/plans/active.md");
    const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
    return { ...fixture, planId, source, execution, checkoutPath, store };
}

async function passiveReadState(fixture: Awaited<ReturnType<typeof retainedFixture>>) {
    const { projectId, executionAccountHome } = fixture.identity;
    return {
        home: await tree(join(executionAccountHome, ".wld", "projects", projectId)),
        runtime: await tree(resolveProjectRuntimeLayout(fixture.root).primary.internalRoot),
        primary: await fs.readFile(fixture.source, "utf8"),
        worktrees: await git(fixture.root, ["worktree", "list", "--porcelain"]),
        refs: await git(fixture.root, ["show-ref"]),
    };
}

test("Project Plan reads see current retained execution bytes without updating the imported package", async () => {
    const fixture = await retainedFixture();
    try {
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        const first = original.replace("# Original attempt", "# Live execution");
        const second = first.replace("status: implemented", "status: validated_ci") + "\nLatest checkout edit.\n";
        await seedPlanController(
            fixture.root,
            { planId: fixture.planId, planName: "active" },
            { executionReport: "Report from the original execution" },
        );
        const before = await passiveReadState(fixture);
        await fs.writeFile(fixture.checkoutPath, first);
        const live = await fixture.store.read(fixture.planId);
        equal(live.planId, fixture.planId);
        equal(live.attrs.worktreeId, "original-attempt");
        equal(live.attrs.executionReport, "Report from the original execution");
        equal(live.body, "# Live execution\n");

        await fs.writeFile(fixture.checkoutPath, second);
        const updated = await fixture.store.read(fixture.planId);
        equal(updated.body, "# Live execution\n\nLatest checkout edit.\n");
        equal(updated.attrs.status, "implemented");
        equal(updated.attrs.validationPhase, "semantic");
        notEqual(updated.revision, live.revision);
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), second);
        deepEqual(await passiveReadState(fixture), before);
    } finally {
        await fixture.cleanup();
    }
});

test("checkout-bound body edits keep an active imported Plan with its original attempt", async () => {
    const fixture = await retainedFixture();
    try {
        const { root, planId, identity, store } = fixture;
        const owner = projects.home.inspect(identity.projectId, identity.repositoryId);
        const canonical = await openProjectPlanStore(identity.projectId, { admitted: owner }).read(planId);
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        const liveText = original.replace("# Original attempt", "# Live execution");
        await fs.writeFile(fixture.checkoutPath, liveText);
        const live = await store.read(planId);
        notEqual(live.revision, canonical.revision);
        equal(live.body, "# Live execution\n");
        const liveHash = await hashPlanBody(live.body);
        const before = await passiveReadState(fixture);
        const body = "# Browser replacement\n";

        await rejects(store.editBody(planId, { body, expectedRevision: canonical.revision }), StalePlanWriteError);
        await rejects(store.editBody(planId, { body, expectedRevision: live.revision }), StalePlanBodyError);
        await rejects(
            editCheckoutPlanBody(root, planId, {
                body,
                expectedBodyHash: liveHash,
                expectedRevision: live.revision,
            }),
            StalePlanBodyError,
        );
        await rejects(savePlanBodyById(root, planId, body, liveHash, { expectedRevision: live.revision }), {
            name: "StalePlanWriteError",
            expectedRevision: live.revision,
            currentRevision: canonical.revision,
        });
        deepEqual(await passiveReadState(fixture), before);
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), liveText);
        const after = await store.read(planId);
        equal(after.body, live.body);
        equal(after.revision, live.revision);

        const retained = await withLocalPlanWorkflow(root, live.name, async () => {
            const current = (await loadPlanDetail(root, planId)).resource;
            return await editCheckoutPlanBody(root, planId, {
                body,
                expectedBodyHash: await hashPlanBody(current.body),
                expectedRevision: current.revision,
            });
        });
        equal(retained.resource.body, body);
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), liveText.replace(live.body, body));
        deepEqual(await openProjectPlanStore(identity.projectId, { admitted: owner }).read(planId), canonical);
    } finally {
        await fixture.cleanup();
    }
});

test("Project lifecycle uses the original live Plan revision and refuses to archive active work", async () => {
    const fixture = await retainedFixture();
    try {
        const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
        const initial = await fixture.store.read(fixture.planId);
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        await fs.writeFile(fixture.checkoutPath, original.replace("# Original attempt", "# Live execution"));
        const observed = await fixture.store.read(fixture.planId);
        const canonical = await read(fixture.identity, fixture.planId);
        const primary = await fs.readFile(fixture.source, "utf8");
        await rejects(
            lifecycle.applyEvent(fixture.planId, { event: "plan_held", expectedRevision: initial.revision }),
            StalePlanWriteError,
        );
        const held = await lifecycle.applyEvent(fixture.planId, {
            event: "plan_held",
            expectedRevision: observed.revision,
            details: { holdReason: "Wait for the dependency." },
        });
        const live = await fixture.store.read(fixture.planId);
        equal(live.attrs.status, "on_hold");
        equal(live.attrs.worktreeId, "original-attempt");
        equal(live.body, "# Live execution\n");
        deepEqual(held, { planId: fixture.planId, revision: live.revision });
        await rejects(
            lifecycle.archive(fixture.planId, { expectedRevision: held.revision, force: true }),
            /recoverable/,
        );
        await rejects(fixture.store.readArchived(fixture.planId));
        deepEqual((await read(fixture.identity, fixture.planId)).metadata, canonical.metadata);
        equal(await fs.readFile(fixture.source, "utf8"), primary);
        equal((await fixture.store.read(fixture.planId)).revision, held.revision);
    } finally {
        await fixture.cleanup();
    }
});

test("the local laptop owner and its managed endpoint enforce the original execution archive guard", async () => {
    const fixture = await retainedFixture();
    try {
        const { projectId, repositoryId } = fixture.identity;
        const owner = projects.home.inspect(projectId, repositoryId);
        const store = openProjectPlanStore(projectId, { admitted: owner });
        const lifecycle = openProjectPlanLifecycle(projectId, { admitted: owner });
        const current = await store.read(fixture.planId);
        await rejects(
            lifecycle.archive(fixture.planId, { expectedRevision: current.revision, force: true }),
            /original execution is settled/,
        );
        const service = new LaptopProjectStoreService(owner);
        const client = new ProjectStoreClient(
            ({ body }) =>
                service.handle(new Request("http://localhost/project-store", { method: "POST", body }), () => true),
            service.binding,
        );
        const command = {
            kind: "archive-plan" as const,
            operationId: crypto.randomUUID(),
            planId: fixture.planId,
            expectedRevision: current.revision,
            reason: "",
            force: true,
            now: "",
        };
        await rejects(client.execute(command), /refused \(409\)/);
        await rejects(
            client.execute({ ...command, planId: "missing-plan", operationId: crypto.randomUUID() }),
            PlanNotFoundError,
        );
        deepEqual(await store.read(fixture.planId), current);

        // Retain the managed owner's abandonment proof independently of the canonical package.
        await updateEntry(fixture.root, "original-attempt", { status: "abandoned" });
        const attempt = await findById(fixture.root, "original-attempt");
        ok(attempt);
        const key = createHash("sha256").update(`${fixture.identity.checkoutId}/${attempt.id}`).digest("hex");
        const directory = join(
            owner.executionAccountHome,
            ".wld",
            "projects",
            projectId,
            "internal",
            "retained-executions",
            repositoryId,
            key,
        );
        await fs.mkdir(directory, { recursive: true });
        const binding = {
            projectId,
            repositoryId,
            planId: fixture.planId,
            planName: attempt.planName,
            personalOwner: owner.personalOwner.identity,
        };
        await fs.writeFile(
            join(directory, "binding.json"),
            JSON.stringify({
                ...binding,
                version: 1,
                transferId: crypto.randomUUID(),
                checkoutId: fixture.identity.checkoutId,
                attempt,
            }),
        );
        await fs.writeFile(
            join(directory, "controller.json"),
            JSON.stringify({
                version: 1,
                revision: 1,
                planId: fixture.planId,
                planName: attempt.planName,
                state: {},
            }),
        );
        await fs.writeFile(
            join(directory, "abandonment.json"),
            JSON.stringify({
                planId: fixture.planId,
                proof: { request: { ...binding, attemptId: attempt.id, purpose: "abandoned" }, entry: attempt },
            }),
        );
        const archived = await client.execute(command);
        ok("revision" in archived.result && archived.result.revision);
        equal((await store.readArchived(fixture.planId)).revision, archived.result.revision);
        const restored = await lifecycle.restore(fixture.planId, archived.result.revision);
        const directArchive = await lifecycle.archive(fixture.planId, {
            expectedRevision: restored.revision,
            force: true,
        });
        equal((await store.readArchived(fixture.planId)).revision, directArchive.revision);
    } finally {
        await fixture.cleanup();
    }
});

test("Project Plan reads can use the verified original branch without recreating a missing checkout", async () => {
    const fixture = await retainedFixture();
    try {
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        await fs.writeFile(fixture.checkoutPath, original.replace("# Original attempt", "# Committed execution"));
        await git(fixture.execution, ["add", "docs/plans/active.md"]);
        await git(fixture.execution, ["commit", "-m", "Advance retained execution"]);
        await git(fixture.root, ["worktree", "remove", fixture.execution]);
        const before = await passiveReadState(fixture);

        equal((await fixture.store.read(fixture.planId)).body, "# Committed execution\n");
        await rejects(fs.lstat(fixture.execution), { code: "ENOENT" });
        deepEqual(await passiveReadState(fixture), before);

        const tree = await git(fixture.root, ["rev-parse", "refs/heads/execution^{tree}"]);
        const unrelated = await git(fixture.root, ["commit-tree", tree, "-m", "Same Plan outside recorded history"]);
        await git(fixture.root, ["update-ref", "refs/heads/execution", unrelated]);
        const unverified = await passiveReadState(fixture);
        await rejects(fixture.store.read(fixture.planId), /Original execution Plan evidence is unavailable/);
        deepEqual(await passiveReadState(fixture), unverified);
    } finally {
        await fixture.cleanup();
    }
});

test("imported active attempt continues its recorded owner and abandoned settlement survives checkout removal", async () => {
    const fixture = await retainedFixture();
    try {
        await withLocalPlanWorkflow(fixture.root, "active", async () => {
            equal(capturePlanAccess(), undefined);
            const plan = await loadPlan(fixture.root, "active");
            equal(plan?.attrs.worktreeId, "original-attempt");
            await updateEntry(fixture.root, "original-attempt", { status: "abandoned" });
        });
        const settled = await read(fixture.identity, "retained-plan");
        equal(settled.metadata.workflow?.legacySettlement?.outcome, "abandoned");
        equal(settled.metadata.workflow?.legacySettlement?.attemptId, "original-attempt");
        await fs.rm(join(fixture.root, "docs"), { recursive: true });
        await fs.rm(fixture.execution, { recursive: true });
        equal((await fixture.store.read(fixture.planId)).body, "# Original attempt\n");
        await withLocalPlanWorkflow(fixture.root, "active", async () => {
            ok(capturePlanAccess());
            equal((await loadPlan(fixture.root, "active"))?.body, "# Original attempt\n");
        });
        const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
        const current = await fixture.store.read(fixture.planId);
        const archived = await lifecycle.archive(fixture.planId, { expectedRevision: current.revision, force: true });
        const archivedPlan = await fixture.store.readArchived(fixture.planId);
        deepEqual(archived, { planId: fixture.planId, revision: archivedPlan.revision });
        equal(archivedPlan.body, current.body);
    } finally {
        await fixture.cleanup();
    }
});

test("changed retained execution identity cannot silently start canonical work", async () => {
    const fixture = await retainedFixture();
    try {
        const registryPath = getWorktreeRegistryPath(fixture.root);
        const original = await fs.readFile(registryPath, "utf8");
        await fs.writeFile(registryPath, original.replace('"branch": "execution"', '"branch": "changed"'));
        await rejects(fixture.store.read(fixture.planId), /Imported execution owner changed/);
        let entered = false;
        await rejects(
            withLocalPlanWorkflow(fixture.root, "active", () => {
                entered = true;
                return Promise.resolve();
            }),
            /owner changed/,
        );
        equal(entered, false);
        equal((await read(fixture.identity, "retained-plan")).metadata.workflow?.legacySettlement, undefined);
    } finally {
        await fixture.cleanup();
    }
});

test("Project Plan reads reject replacements for an imported attempt or its Plan document", async () => {
    const fixture = await retainedFixture();
    try {
        const unrelated = await fixture.store.create({ planName: "unrelated", contextMarkdown: "# Canonical\n" });
        const registryPath = getWorktreeRegistryPath(fixture.root);
        const registry = await fs.readFile(registryPath, "utf8");
        await fs.writeFile(registryPath, registry.replace('"id": "original-attempt"', '"id": "replacement-attempt"'));
        const replacedAttempt = await passiveReadState(fixture);

        await rejects(fixture.store.read(fixture.planId), /Original execution attempt is unavailable/);
        equal((await fixture.store.read(unrelated.planId)).body, "# Canonical\n");
        deepEqual(await passiveReadState(fixture), replacedAttempt);

        await fs.writeFile(registryPath, registry);
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        const replacedPlan = original.replace(fixture.planId, unrelated.planId);
        await fs.writeFile(fixture.checkoutPath, replacedPlan);
        const before = await passiveReadState(fixture);

        await rejects(fixture.store.read(fixture.planId), /different Plan/);
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), replacedPlan);
        deepEqual(await passiveReadState(fixture), before);
    } finally {
        await fixture.cleanup();
    }
});

test("Project Plan reads reject a different repository at the recorded execution path", async () => {
    const fixture = await retainedFixture();
    try {
        await fs.rename(fixture.execution, `${fixture.execution}-original`);
        await git(fixture.root, ["clone", "--no-local", "--branch", "execution", fixture.root, fixture.execution]);
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        const foreignMarkdown = original.replace("# Original attempt", "# Foreign repository bytes");
        await fs.writeFile(fixture.checkoutPath, foreignMarkdown);
        const before = await passiveReadState(fixture);
        ok(before.worktrees.includes(`worktree ${fixture.execution.replaceAll("\\", "/")}`));

        await rejects(fixture.store.read(fixture.planId), /different repository/);
        await rejects(
            fixture.store.editBody(fixture.planId, { body: "# Replacement\n", expectedRevision: "stale" }),
            /different repository/,
        );
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), foreignMarkdown);
        deepEqual(await passiveReadState(fixture), before);
    } finally {
        await fixture.cleanup();
    }
});

test("publication settlement requires target evidence and remains canonical after legacy documents disappear", async () => {
    const fixture = await retainedFixture();
    try {
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        const delivered = original
            .replace("status: implemented", "status: validated\ntargetBranch: main")
            .replace("# Original attempt", "# Delivered requirements");
        await fs.writeFile(fixture.checkoutPath, delivered);
        await git(fixture.execution, ["add", "docs/plans/active.md"]);
        await git(fixture.execution, ["commit", "-m", "validated legacy delivery"]);
        await updateEntry(fixture.root, "original-attempt", { status: "validated" });
        // A terminal registry label alone cannot prove that the target received this work.
        equal((await fixture.store.read(fixture.planId)).body, "# Delivered requirements\n");
        await withLocalPlanWorkflow(fixture.root, "active", () => {
            equal(capturePlanAccess(), undefined);
            return Promise.resolve();
        });
        equal((await read(fixture.identity, "retained-plan")).metadata.workflow?.legacySettlement, undefined);
        await git(fixture.root, ["merge", "--ff-only", "execution"]);
        await withLocalPlanWorkflow(fixture.root, "active", () => {
            ok(capturePlanAccess());
            return Promise.resolve();
        });
        const settled = await read(fixture.identity, "retained-plan");
        equal(settled.metadata.workflow?.legacySettlement?.outcome, "published");
        equal(settled.metadata.workflow?.legacySettlement?.targetBranch, "main");
        await fs.rm(join(fixture.root, "docs"), { recursive: true });
        await fs.rm(fixture.execution, { recursive: true });
        const canonical = await fixture.store.read(fixture.planId);
        equal(canonical.body, "# Delivered requirements\n");
        equal(canonical.attrs.status, "verified");
        await withLocalPlanWorkflow(fixture.root, "active", async () => {
            ok(capturePlanAccess());
            equal((await loadPlan(fixture.root, "active"))?.attrs.status, "verified");
        });
    } finally {
        await fixture.cleanup();
    }
});

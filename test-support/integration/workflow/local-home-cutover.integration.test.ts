import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { test } from "node:test";
import { deepEqual, equal, notEqual, ok, rejects } from "node:assert/strict";
import { plans } from "@runwield/plans";
import { projects, type HomeProjectOwner } from "@runwield/projects";
import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWriteTextFile } from "@runwield/resources/fs";
import { getWorkspaceSearchRefreshMarker } from "@runwield/resources/workspace-search-refresh";
import { packageFixture, read, tree } from "../plans/testing/plan-package-fixture.ts";
import { git } from "../../git-test-fixture.ts";
import { openProjectPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { editCheckoutPlanBody } from "@runwield/plans/checkout-plan-presentation";
import { importPlans } from "@runwield/plans/plan-import";
import { savePlanBodyById } from "@runwield/plans/checkout-plan-editing";
import { checkoutPlanAccess, PlanAccessMismatchError } from "@runwield/plans/checkout-access";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { openProjectPlanStore } from "@runwield/plans/store";
import { PlanNotFoundError, StalePlanBodyError, StalePlanWriteError } from "@runwield/plans/store";
import { hashPlanBody } from "@runwield/plans/format";
import { addEntry, findById, updateEntry, getWorktreeRegistryPath } from "@runwield/project-runtime/test-fixtures";

import { seedPlanController } from "../plans/testing/plan-state-fixture.ts";
import { planDoctor } from "@runwield/plans/maintenance";
import { checkoutPlanArchive } from "@runwield/plans/checkout-archive";

async function retainedFixture(epicId?: string) {
    const fixture = await packageFixture();
    const planId = "retained-plan";
    ok(plans.identity.isValid(planId));
    const directory = join(fixture.root, "docs/plans");
    const planName = epicId ? "epic/active" : "active";
    const source = join(directory, `${planName}.md`);
    await fs.mkdir(dirname(source), { recursive: true });
    if (epicId)
        await fs.writeFile(
            join(directory, "epic.md"),
            `---\nplanId: ${epicId}\nclassification: PROJECT\nstatus: ready_for_work\n---\n# Epic\n`,
        );
    await fs.writeFile(
        source,
        `---\nplanId: ${planId}\nclassification: PLANNED_CHANGE\nstatus: implemented\n${epicId ? "parentPlan: epic\n" : ""}---\n# Original attempt\n`,
    );
    await git(fixture.root, ["add", "docs"]);
    await git(fixture.root, ["commit", "-m", "legacy fixture"]);
    const commit = await git(fixture.root, ["rev-parse", "HEAD"]);
    const execution = join(fixture.root, "execution");
    await git(fixture.root, ["worktree", "add", "-b", "execution", execution]);
    await addEntry(fixture.root, {
        id: "original-attempt",
        planName,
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
    equal((await importPlans(fixture.root, epicId ? directory : source)).kind, "committed");
    const checkoutPath = join(execution, "docs/plans", `${planName}.md`);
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

test("bound Manual QA lookup follows the original imported checklist until settlement without changing evidence", async () => {
    const epicId = plans.identity.parse("retained-epic")!;
    const fixture = await retainedFixture(epicId);
    try {
        const { root, planId, store } = fixture;
        const relativePath = `plans/${epicId}/manual-qa.md`;
        const artifacts = store.artifacts;
        const checklist = join(root, "docs/plans/epic/manual-qa.md");
        const section = {
            childHeading: "Active child",
            checklistMarkdown: "Manual verification steps for epic/active\n\n- [ ] Verify the original attempt",
        };
        await seedPlanController(
            root,
            { planId, planName: "epic/active" },
            { executionReport: "Report from the original child execution" },
        );
        const journalDir = resolveProjectRuntimeLayout(root).selected.transitionJournalsDir;
        await fs.mkdir(journalDir, { recursive: true });
        const childJournal = join(journalDir, "settled-child.json");
        const otherJournal = join(journalDir, "unrelated.json");
        for (const [transitionId, planName, path] of [
            ["settled-child", "epic/active", childJournal],
            ["unrelated", "another-plan", otherJournal],
        ]) {
            await fs.writeFile(path, JSON.stringify({ transitionId, planName, state: "committed" }));
        }
        const absent = await passiveReadState(fixture);
        equal((await store.read(planId)).attrs.worktreeId, "original-attempt");
        equal(await artifacts.read(epicId, "manual-qa.md"), null);
        deepEqual(await artifacts.findManualQaSection(epicId, planId), { exists: false, relativePath });
        await rejects(fs.readFile(checklist), { code: "ENOENT" });
        deepEqual(await passiveReadState(fixture), absent);

        deepEqual(await artifacts.appendManualQaSection(epicId, planId, section), { status: "recorded", relativePath });
        await rejects(fs.readFile(childJournal), { code: "ENOENT" });
        ok(await fs.readFile(otherJournal, "utf8"));
        const generated = await fs.readFile(checklist, "utf8");
        ok(generated.includes('child="epic/active"'));
        await fs.writeFile(
            checklist,
            generated.replace("- [ ] Verify the original attempt", "- [x] Checked by the user"),
        );
        const retained = await fs.readFile(checklist);
        deepEqual(await artifacts.appendManualQaSection(epicId, planId, section), {
            status: "already_present",
            relativePath,
        });
        deepEqual(await fs.readFile(checklist), retained);
        const before = await passiveReadState(fixture);
        deepEqual(await artifacts.findManualQaSection(epicId, planId), { exists: true, relativePath });
        deepEqual(await passiveReadState(fixture), before);
        deepEqual(await fs.readFile(checklist), retained);

        await checkoutPlanAccess.withWorkflow(root, "epic/active", async () => {
            await updateEntry(root, "original-attempt", { status: "abandoned" });
        });
        equal((await read(fixture.identity, planId)).metadata.workflow?.legacySettlement?.outcome, "abandoned");
        const settled = await passiveReadState(fixture);
        deepEqual(await artifacts.findManualQaSection(epicId, planId), { exists: false, relativePath });
        deepEqual(await passiveReadState(fixture), settled);
        deepEqual(await fs.readFile(checklist), retained);
    } finally {
        await fixture.cleanup();
    }
});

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

test("project body edits and resumed workflow share the original imported Plan", async () => {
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
        const { path: packagePath, documents } = await read(identity, planId);
        const validation = documents.find((document) => document.name === "validation.md");
        ok(validation);
        const preview = await checkoutPlanAccess.captureReadContext({ preserveSelection: false })(root, () =>
            checkoutPlanDocuments.readReviewPresentation(planId),
        );
        ok(preview);
        equal(preview.plan, live.body);
        equal(preview.linkedFiles["context.md"], live.body);
        equal(preview.linkedFiles["validation.md"], new TextDecoder().decode(validation.bytes));

        const packageBytes = await tree(packagePath);
        const refs = await git(root, ["show-ref"]);
        const body = "# Browser replacement\n";

        await rejects(store.editBody(planId, { body, expectedRevision: canonical.revision }), StalePlanWriteError);
        await rejects(
            editCheckoutPlanBody(root, planId, {
                body,
                expectedBodyHash: await hashPlanBody(canonical.body),
                expectedRevision: live.revision,
            }),
            StalePlanBodyError,
        );
        const raw = await checkoutPlanDocuments.open(root).bodyById(planId);
        await rejects(savePlanBodyById(root, planId, body, liveHash, { expectedRevision: raw.revision }), {
            name: "StalePlanWriteError",
            expectedRevision: raw.revision,
            currentRevision: canonical.revision,
        });
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), liveText);

        const edited = await editCheckoutPlanBody(root, planId, {
            body,
            expectedBodyHash: liveHash,
            expectedRevision: live.revision,
        });
        equal(edited.resource.body, body);
        notEqual(edited.resource.revision, live.revision);
        equal(edited.resource.attrs.worktreeId, live.attrs.worktreeId);
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), liveText.replace(live.body, body));
        const current = await store.read(planId);
        equal(current.body, body);
        equal(current.revision, edited.resource.revision);
        await rejects(
            store.editBody(planId, { body: "# Stale\n", expectedRevision: live.revision }),
            StalePlanWriteError,
        );

        const storeBody = "# Project store edit\n";
        const saved = await store.editBody(planId, { body: storeBody, expectedRevision: current.revision });
        equal(saved.body, storeBody);
        notEqual(saved.revision, current.revision);
        equal((await store.read(planId)).revision, saved.revision);
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), liveText.replace(live.body, storeBody));

        const firstBody = "# First writer\n";
        const secondBody = "# Second writer\n";
        const expectedBodyHash = await hashPlanBody(storeBody);
        const [first, second] = await Promise.allSettled([
            store.editBody(planId, { body: firstBody, expectedRevision: saved.revision }),
            editCheckoutPlanBody(root, planId, {
                body: secondBody,
                expectedBodyHash,
                expectedRevision: saved.revision,
            }),
        ]);
        let winningBody: string;
        if (first.status === "fulfilled") {
            winningBody = firstBody;
            equal(first.value.body, winningBody);
            ok(second.status === "rejected" && second.reason instanceof StalePlanWriteError);
        } else {
            ok(first.reason instanceof StalePlanWriteError);
            ok(second.status === "fulfilled");
            winningBody = secondBody;
            equal(second.value.resource.body, winningBody);
        }
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), liveText.replace(live.body, winningBody));

        const workflowBody = "# Resumed workflow replacement\n";
        const retained = await checkoutPlanAccess.withWorkflow(root, live.name, async () => {
            const current = (await checkoutPlanDocuments.readDetail(root, planId)).resource;
            equal(current.body, winningBody);
            return await editCheckoutPlanBody(root, planId, {
                body: workflowBody,
                expectedBodyHash: await hashPlanBody(current.body),
                expectedRevision: current.revision,
            });
        });
        equal(retained.resource.body, workflowBody);
        equal((await store.read(planId)).body, workflowBody);
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), liveText.replace(live.body, workflowBody));
        equal(await fs.readFile(fixture.source, "utf8"), original);
        equal(await git(root, ["show-ref"]), refs);
        deepEqual(await tree(packagePath), packageBytes);
    } finally {
        await fixture.cleanup();
    }
});

test("the Project editor preserves original delimiters and exact body whitespace across saves", async () => {
    const fixture = await retainedFixture();
    try {
        const { checkoutPath, planId, root, store } = fixture;
        const header = `\ufeff---yaml\r\n# Keep this comment\r\nplanId: ${planId}\r\nclassification: PLANNED_CHANGE\r\nstatus: implemented\r\n= yaml =  \r\n`;
        const initialBody = "\r\n\r\n# Original attempt\r\n\r\n ";
        await fs.writeFile(checkoutPath, header + initialBody);
        const observed = await store.read(planId);
        equal(observed.body, initialBody);

        const firstBody = "\r\n# First edit\r\n\r\n";
        const first = await store.editBody(planId, { expectedRevision: observed.revision, body: firstBody });
        equal(first.body, firstBody);
        equal(await fs.readFile(checkoutPath, "utf8"), header + firstBody);

        const secondBody = "\r\n\r\n  # Second edit\r\n\r\n  ";
        const second = await editCheckoutPlanBody(root, planId, {
            expectedRevision: first.revision,
            expectedBodyHash: await hashPlanBody(firstBody),
            body: secondBody,
        });
        equal(second.resource.body, secondBody);
        equal(await fs.readFile(checkoutPath, "utf8"), header + secondBody);
        equal((await store.read(planId)).body, secondBody);
        await checkoutPlanAccess.withWorkflow(root, observed.name, async () => {
            equal((await checkoutPlanDocuments.readDetail(root, planId)).resource.body, secondBody);
            equal((await checkoutPlanDocuments.open(fixture.execution).load(observed.name))?.body, secondBody);
        });
    } finally {
        await fixture.cleanup();
    }
});

test("replacing an observed Plan file cannot recreate or write through a replacement directory", async () => {
    const fixture = await retainedFixture();
    try {
        const { checkoutPath } = fixture;
        const directory = dirname(checkoutPath);
        const expected = {
            parent: await fs.lstat(directory, { bigint: true }),
            file: await fs.lstat(checkoutPath, { bigint: true }),
        };
        const before = await fs.readFile(checkoutPath, "utf8");
        const moved = join(fixture.execution, "moved-plans");
        await fs.rename(directory, moved);
        await rejects(atomicWriteTextFile(checkoutPath, "# Changed\n", expected), /directory changed/);
        await rejects(fs.stat(directory), { code: "ENOENT" });

        await fs.mkdir(directory);
        await fs.writeFile(checkoutPath, before);
        await rejects(atomicWriteTextFile(checkoutPath, "# Changed\n", expected), /directory changed/);
        equal(await fs.readFile(checkoutPath, "utf8"), before);
        equal(await fs.readFile(join(moved, "active.md"), "utf8"), before);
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

test("Project lifecycle keeps its first write on a Plan with historical controller metadata", async () => {
    const fixture = await retainedFixture();
    try {
        const markdown = await fs.readFile(fixture.checkoutPath, "utf8");
        await fs.writeFile(
            fixture.checkoutPath,
            markdown.replace("status: implemented", "status: implemented\nexecutionReport: Historical report"),
        );
        const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
        const observed = await fixture.store.read(fixture.planId);
        equal(observed.readAvailability?.kind, "pending");

        const receipt = await lifecycle.applyEvent(fixture.planId, {
            event: "plan_held",
            expectedRevision: observed.revision,
        });
        const current = await fixture.store.read(fixture.planId);
        equal(current.attrs.status, "on_hold");
        equal(current.attrs.executionReport, "Historical report");
        equal(current.readAvailability?.kind, "ready");
        deepEqual(receipt, { planId: fixture.planId, revision: current.revision });
    } finally {
        await fixture.cleanup();
    }
});

test("Project lifecycle verifies a retained child with historical controller metadata", async () => {
    const epicId = plans.identity.parse("retained-epic")!;
    const fixture = await retainedFixture(epicId);
    try {
        const markdown = await fs.readFile(fixture.checkoutPath, "utf8");
        await fs.writeFile(
            fixture.checkoutPath,
            markdown.replace("status: implemented", "status: implemented\nexecutionReport: Historical child report"),
        );
        const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
        const observed = await fixture.store.read(fixture.planId);
        equal(observed.readAvailability?.kind, "pending");

        const receipt = await lifecycle.applyEvent(fixture.planId, {
            event: "manual_user_verified",
            expectedRevision: observed.revision,
            details: { userVerificationNote: "Checked the original attempt." },
        });
        const child = await fixture.store.read(fixture.planId);
        equal(child.attrs.status, "user_verified");
        equal(child.attrs.executionReport, "Historical child report");
        equal(child.readAvailability?.kind, "ready");
        deepEqual(receipt, { planId: fixture.planId, revision: child.revision });
    } finally {
        await fixture.cleanup();
    }
});

test(
    "Project lifecycle returns the committed retained revision after an outside edit",
    { skip: process.platform === "win32" },
    async () => {
        const fixture = await retainedFixture();
        const marker = await getWorkspaceSearchRefreshMarker(fixture.root);
        try {
            const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
            const observed = await fixture.store.read(fixture.planId);
            await fs.mkdir(dirname(marker), { recursive: true });
            await fs.rm(marker, { force: true });
            execFileSync("mkfifo", [marker]);

            let settled = false;
            const pending = lifecycle.applyEvent(fixture.planId, {
                event: "plan_held",
                expectedRevision: observed.revision,
                details: { holdReason: "Wait for the dependency." },
            });
            const markSettled = () => {
                settled = true;
            };
            void pending.then(markSettled, markSettled);
            let committed: Awaited<ReturnType<typeof fixture.store.read>> | undefined;
            let receipt: Awaited<typeof pending>;
            try {
                const deadline = Date.now() + 10_000;
                while (!settled && Date.now() < deadline) {
                    const current = await fixture.store.read(fixture.planId);
                    if (current.attrs.status === "on_hold") {
                        committed = current;
                        break;
                    }
                    await delay(10);
                }
                ok(committed, "The retained transition must be visible before its response.");
                ok(!settled, "Search invalidation must still be waiting on the FIFO.");
                const markdown = await fs.readFile(fixture.checkoutPath, "utf8");
                await fs.writeFile(fixture.checkoutPath, markdown.replace("# Original attempt", "# Outside edit"));
            } finally {
                const reader = await fs.open(marker, fsConstants.O_RDWR | fsConstants.O_NONBLOCK);
                try {
                    receipt = await pending;
                } finally {
                    await reader.close();
                }
            }
            deepEqual(receipt, { planId: fixture.planId, revision: committed.revision });
            const latest = await fixture.store.read(fixture.planId);
            equal(latest.body, "# Outside edit\n");
            notEqual(latest.revision, committed.revision);
        } finally {
            await fs.rm(marker, { force: true });
            await fixture.cleanup();
        }
    },
);

async function writeManagedAbandonment(owner: HomeProjectOwner, checkoutId: string, attempt: WorktreeRegistryEntry) {
    const { projectId, repositoryId } = owner;
    const key = createHash("sha256").update(`${checkoutId}/${attempt.id}`).digest("hex");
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
        planId: attempt.planId,
        planName: attempt.planName,
        personalOwner: owner.personalOwner.identity,
    };
    await fs.writeFile(
        join(directory, "binding.json"),
        JSON.stringify({
            ...binding,
            version: 1,
            transferId: crypto.randomUUID(),
            checkoutId: checkoutId,
            attempt,
        }),
    );
    await fs.writeFile(
        join(directory, "controller.json"),
        JSON.stringify({
            version: 1,
            revision: 1,
            planId: attempt.planId,
            planName: attempt.planName,
            state: {},
        }),
    );
    await fs.writeFile(
        join(directory, "abandonment.json"),
        JSON.stringify({
            planId: attempt.planId,
            proof: { request: { ...binding, attemptId: attempt.id, purpose: "abandoned" }, entry: attempt },
        }),
    );
    return directory;
}

test("home Plan workflow requires settlement of the exact imported Plan and attempt", async () => {
    const fixture = await retainedFixture();
    try {
        const { root, identity, planId } = fixture;
        const owner = projects.home.inspect(identity.projectId, identity.repositoryId);
        await updateEntry(root, "original-attempt", { status: "abandoned" });
        const attempt = await findById(root, "original-attempt");
        ok(attempt);
        const resume = () =>
            projects.home.withOwner(owner, () =>
                checkoutPlanAccess.withWorkflow(root, attempt.planName, () => Promise.resolve("resumed"), planId),
            );

        const alias = await writeManagedAbandonment(owner, identity.checkoutId, {
            ...attempt,
            planId: "different-plan",
            planName: planId,
        });
        await rejects(resume, /requires its original execution owner/);
        await fs.rm(alias, { recursive: true });

        await writeManagedAbandonment(owner, identity.checkoutId, { ...attempt, id: "obsolete-attempt" });
        await rejects(resume, /requires its original execution owner/);
        const changed = await writeManagedAbandonment(owner, identity.checkoutId, {
            ...attempt,
            branch: "replacement",
        });
        await rejects(resume, /Imported execution owner changed/);
        await fs.rm(changed, { recursive: true });

        const original = await writeManagedAbandonment(owner, identity.checkoutId, attempt);
        const bindingPath = join(original, "binding.json");
        const originalBinding = await fs.readFile(bindingPath, "utf8");
        const binding: { attempt: WorktreeRegistryEntry } = JSON.parse(originalBinding);
        await fs.writeFile(
            bindingPath,
            JSON.stringify({ ...binding, attempt: { ...binding.attempt, planId: "unrelated-plan" } }),
        );
        await rejects(resume, /Retained execution binding names another Plan/);
        await fs.writeFile(bindingPath, originalBinding);

        const ambiguous = await writeManagedAbandonment(owner, crypto.randomUUID(), attempt);
        await rejects(resume, /Retained execution ownership is ambiguous/);
        await fs.rm(ambiguous, { recursive: true });
        equal(await resume(), "resumed");
    } finally {
        await fixture.cleanup();
    }
});

test("the laptop Plan Store enforces the original execution archive guard", async () => {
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
        await rejects(
            lifecycle.archive(plans.identity.parse("missing-plan")!, {
                expectedRevision: current.revision,
                force: true,
            }),
            PlanNotFoundError,
        );
        deepEqual(await store.read(fixture.planId), current);

        // Retain the managed owner's abandonment proof independently of the canonical package.
        await updateEntry(fixture.root, "original-attempt", { status: "abandoned" });
        const attempt = await findById(fixture.root, "original-attempt");
        ok(attempt);
        await writeManagedAbandonment(owner, fixture.identity.checkoutId, attempt);
        const archived = await lifecycle.archive(fixture.planId, {
            expectedRevision: current.revision,
            force: true,
        });
        equal((await store.readArchived(fixture.planId)).revision, archived.revision);
        const restored = await lifecycle.restore(fixture.planId, archived.revision);
        const directArchive = await lifecycle.archive(fixture.planId, {
            expectedRevision: restored.revision,
            force: true,
        });
        equal((await store.readArchived(fixture.planId)).revision, directArchive.revision);
    } finally {
        await fixture.cleanup();
    }
});

test("a Plan whose original execution is gone stays listed and does not stop Plan doctor", async () => {
    const fixture = await retainedFixture();
    try {
        await git(fixture.root, ["worktree", "remove", "--force", fixture.execution]);
        await git(fixture.root, ["branch", "-D", "execution"]);
        await git(fixture.root, ["rm", "-q", "docs/plans/active.md"]);
        await git(fixture.root, ["commit", "-m", "Plans moved to the Project store"]);

        await rejects(fixture.store.read(fixture.planId), /Original execution Plan evidence is unavailable/);
        const listed = (await fixture.store.list()).resources.find(({ planId }) => planId === fixture.planId);
        equal(listed?.attrs.status, "implemented");
        const documents = await checkoutPlanDocuments.open(fixture.root).list();
        ok(documents.some(({ attrs }) => attrs.planId === fixture.planId));
        // Validation of any Plan runs doctor repair over the whole Project first.
        await planDoctor.repair(fixture.root);
    } finally {
        await fixture.cleanup();
    }
});

test("forced archive settles a Plan whose original execution is gone, and keeps one that still exists", async () => {
    const fixture = await retainedFixture();
    try {
        const { root, planId, store } = fixture;
        const archive = async () => {
            const observed = await checkoutPlanArchive.observeActive(root, "active");
            return await checkoutPlanArchive.archiveObserved(root, observed, { force: true });
        };
        // The execution directory still exists, so its work is not lost.
        await fs.rm(fixture.checkoutPath);
        equal(await checkoutPlanArchive.abandonLostExecution(root, "active"), false);
        await rejects(store.read(planId), /Original execution Plan evidence is unavailable/);

        await git(root, ["worktree", "remove", "--force", fixture.execution]);
        await git(root, ["branch", "-D", "execution"]);
        await git(root, ["rm", "-q", "docs/plans/active.md"]);
        await git(root, ["commit", "-m", "Plans moved to the Project store"]);
        await rejects(archive(), /Original execution Plan evidence is unavailable/);

        equal(await checkoutPlanArchive.abandonLostExecution(root, "active"), true);
        equal(await checkoutPlanArchive.abandonLostExecution(root, "active"), false);
        await archive();
        equal((await store.readArchived(planId)).planId, planId);
    } finally {
        await fixture.cleanup();
    }
});

test("Project Plan reads can use the verified original branch without editing its snapshot", async () => {
    const fixture = await retainedFixture();
    try {
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        await fs.writeFile(fixture.checkoutPath, original.replace("# Original attempt", "# Committed execution"));
        await git(fixture.execution, ["add", "docs/plans/active.md"]);
        await git(fixture.execution, ["commit", "-m", "Advance retained execution"]);
        const live = await fixture.store.read(fixture.planId);
        await git(fixture.root, ["worktree", "remove", fixture.execution]);
        const before = await passiveReadState(fixture);

        const snapshot = await fixture.store.read(fixture.planId);
        equal(snapshot.body, live.body);
        notEqual(snapshot.revision, live.revision);
        const body = "# Replacement\n";
        await rejects(
            fixture.store.editBody(fixture.planId, { body, expectedRevision: live.revision }),
            StalePlanWriteError,
        );
        await rejects(
            fixture.store.editBody(fixture.planId, { body, expectedRevision: snapshot.revision }),
            /original Plan checkout is unavailable for editing/,
        );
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
        await checkoutPlanAccess.withWorkflow(fixture.root, "active", async () => {
            equal(checkoutPlanAccess.capture(), undefined);
            const plan = await checkoutPlanDocuments.open(fixture.root).load("active");
            equal(plan?.attrs.worktreeId, "original-attempt");
            await updateEntry(fixture.root, "original-attempt", { status: "abandoned" });
        });
        const settled = await read(fixture.identity, "retained-plan");
        equal(settled.metadata.workflow?.legacySettlement?.outcome, "abandoned");
        equal(settled.metadata.workflow?.legacySettlement?.attemptId, "original-attempt");
        await fs.rm(join(fixture.root, "docs"), { recursive: true });
        await fs.rm(fixture.execution, { recursive: true });
        equal((await fixture.store.read(fixture.planId)).body, "# Original attempt\n");
        await checkoutPlanAccess.withWorkflow(fixture.root, "active", async () => {
            ok(checkoutPlanAccess.capture());
            equal((await checkoutPlanDocuments.open(fixture.root).load("active"))?.body, "# Original attempt\n");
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
        const live = await fixture.store.read(fixture.planId);
        const bytes = await fs.readFile(fixture.checkoutPath, "utf8");
        const edit = { body: "# Replacement\n", expectedRevision: live.revision };
        await git(fixture.execution, ["switch", "--detach"]);
        await rejects(fixture.store.editBody(fixture.planId, edit), /checkout path or branch changed/);
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), bytes);
        await git(fixture.execution, ["switch", "execution"]);

        const registryPath = getWorktreeRegistryPath(fixture.root);
        const original = await fs.readFile(registryPath, "utf8");
        await fs.writeFile(registryPath, original.replace('"branch": "execution"', '"branch": "changed"'));
        await rejects(fixture.store.read(fixture.planId), /Imported execution owner changed/);
        await rejects(fixture.store.editBody(fixture.planId, edit), /Imported execution owner changed/);
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), bytes);
        let entered = false;
        await rejects(
            checkoutPlanAccess.withWorkflow(fixture.root, "active", () => {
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

test("an imported continuation cannot settle an abandoned attempt that changed its base", async () => {
    const fixture = await retainedFixture();
    try {
        const before = await read(fixture.identity, fixture.planId);
        await rejects(
            checkoutPlanAccess.withWorkflow(fixture.root, "active", async () => {
                await fs.appendFile(fixture.checkoutPath, "\nUnsettled execution edit.\n");
                const head = await git(fixture.execution, ["rev-parse", "HEAD^{tree}"]);
                const baseCommit = await git(fixture.execution, ["commit-tree", head, "-m", "Different recorded base"]);
                // Normal registry updates protect the base; model a replacement of the persisted registry.
                await updateEntry(fixture.root, "original-attempt", { status: "abandoned" });
                const previous = await findById(fixture.root, "original-attempt");
                ok(previous);
                const path = getWorktreeRegistryPath(fixture.root);
                const registry = await fs.readFile(path, "utf8");
                const changed = registry.replace(
                    `"baseCommit": "${previous.baseCommit}"`,
                    `"baseCommit": "${baseCommit}"`,
                );
                notEqual(changed, registry);
                await atomicWriteTextFile(path, changed);
            }),
            /Imported execution owner changed/,
        );
        const after = await read(fixture.identity, fixture.planId);
        deepEqual(after.metadata, before.metadata);
        deepEqual(after.documents, before.documents);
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

test("imported execution admission rejects a rebound Plan in the original worktree", async () => {
    const fixture = await retainedFixture();
    try {
        const { root, planId, checkoutPath, execution } = fixture;
        const planName = "active";
        const attemptId = "original-attempt";
        const access = await checkoutPlanAccess.select(root, planName, planId);
        ok(access);
        const attemptBefore = await findById(root, attemptId);
        ok(attemptBefore);
        const original = await fs.readFile(checkoutPath, "utf8");
        let entered = 0;
        const resume = () =>
            checkoutPlanAccess.withAccess(
                root,
                access,
                async () => {
                    entered++;
                    const workflow = await openCheckoutWorkflow({ cwd: root, planName, planId });
                    return (await workflow.resumeAttempt({ attemptId })).state;
                },
                planName,
            );
        const admitted = await resume();
        equal(admitted.worktreeId, attemptId);
        equal(admitted.executionCwd, execution);

        const replacementId = crypto.randomUUID();
        ok(plans.identity.isValid(replacementId));
        const rebound = original.replace(`planId: ${planId}`, `planId: ${replacementId}`);
        notEqual(rebound, original);
        await fs.writeFile(checkoutPath, rebound);
        try {
            await rejects(
                resume,
                (error) =>
                    error instanceof PlanAccessMismatchError &&
                    error.message ===
                        "The execution directory contains a different Plan. Your files have not been changed.",
            );
            equal(await fs.readFile(checkoutPath, "utf8"), rebound);
        } finally {
            await fs.writeFile(checkoutPath, original);
        }
        equal(entered, 1);
        deepEqual(await findById(root, attemptId), attemptBefore);
        const resumed = await resume();
        equal(resumed.worktreeId, attemptId);
        equal(resumed.executionCwd, execution);
    } finally {
        await fixture.cleanup();
    }
});

test("Project Plan reads reject a different repository at the recorded execution path", async () => {
    const fixture = await retainedFixture();
    try {
        const live = await fixture.store.read(fixture.planId);
        await fs.rename(fixture.execution, `${fixture.execution}-original`);
        await git(fixture.root, ["clone", "--no-local", "--branch", "execution", fixture.root, fixture.execution]);
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        const foreignMarkdown = original.replace("# Original attempt", "# Foreign repository bytes");
        await fs.writeFile(fixture.checkoutPath, foreignMarkdown);
        const before = await passiveReadState(fixture);
        ok(before.worktrees.includes(`worktree ${fixture.execution.replaceAll("\\", "/")}`));

        await rejects(fixture.store.read(fixture.planId), /different repository/);
        await rejects(
            fixture.store.editBody(fixture.planId, { body: "# Replacement\n", expectedRevision: live.revision }),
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
        await checkoutPlanAccess.withWorkflow(fixture.root, "active", () => {
            equal(checkoutPlanAccess.capture(), undefined);
            return Promise.resolve();
        });
        equal((await read(fixture.identity, "retained-plan")).metadata.workflow?.legacySettlement, undefined);
        await git(fixture.root, ["merge", "--ff-only", "execution"]);
        await checkoutPlanAccess.withWorkflow(fixture.root, "active", () => {
            ok(checkoutPlanAccess.capture());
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
        await checkoutPlanAccess.withWorkflow(fixture.root, "active", async () => {
            ok(checkoutPlanAccess.capture());
            equal((await checkoutPlanDocuments.open(fixture.root).load("active"))?.attrs.status, "verified");
        });
    } finally {
        await fixture.cleanup();
    }
});

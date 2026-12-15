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
import { driver, packageFixture, read, readReservedContext, tree } from "../plans/testing/plan-package-fixture.ts";
import { git } from "../../git-test-fixture.ts";
import { openProjectPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { editCheckoutPlanBody } from "@runwield/plans/checkout-plan-presentation";
import { importPlans } from "@runwield/plans/plan-import";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { openProjectPlanStore } from "@runwield/plans/store";
import { PlanNotFoundError, StalePlanBodyError, StalePlanWriteError } from "@runwield/plans/store";
import { hashPlanBody } from "@runwield/plans/format";
import {
    addEntry,
    findById,
    updateEntry,
    getWorktreeRegistryPath,
    pruneEntry,
    removeEntry,
} from "@runwield/project-runtime/test-fixtures";
import { resumePlanPublicationCleanup } from "@runwield/workflow/checkout-publication-cleanup";
import { openPublication } from "@runwield/workflow/publication-runtime";

import { seedPlanController } from "../plans/testing/plan-state-fixture.ts";
import { planDoctor } from "@runwield/plans/maintenance";
import { checkoutPlanArchive } from "@runwield/plans/checkout-archive";
import { resolveSavedPlan } from "@runwield/plans/checkout-plan-resolution";
import { updatePlanPackageMetadata } from "@runwield/plans/package-storage";
import { publicationFixture } from "./testing/package-publication-fixture.ts";
import { makeValidationCheckpoint } from "@runwield/workflow/state";
import { captureWorktreeTree } from "@runwield/project-runtime/git-snapshot";
import { coverage } from "./testing/validation-host-fixture.ts";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { installProcessWorkRecordMnemotecaFixture } from "../work-records/test-fixtures/mnemoteca-cli-fixture.ts";

async function retainedFixture(epicId?: string, paused = false, terminal = false, freezeInput = false) {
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
    const relativePath = `docs/plans/${planName}.md`;
    const checkoutPath = join(execution, relativePath);
    let executionBaselineTree: string | undefined;
    if (freezeInput) {
        const markdown = await fs.readFile(checkoutPath, "utf8");
        await fs.writeFile(
            checkoutPath,
            markdown
                .replace("status: implemented", "status: ready_for_work")
                .replace("# Original attempt", "# Frozen input"),
        );
        executionBaselineTree = await captureWorktreeTree(execution, [relativePath]);
        await fs.writeFile(checkoutPath, markdown);
    }
    await addEntry(fixture.root, {
        id: "original-attempt",
        planName,
        planId,
        path: execution,
        branch: "execution",
        baseBranch: "main",
        baseRef: "main",
        baseCommit: commit,
        executionBaselineTree,
        status: terminal ? "validated" : "active",
        createdAt: "2026-01-01",
        updatedAt: "2026-01-01",
    });
    if (paused) {
        await seedPlanController(
            fixture.root,
            { planId, planName },
            {
                validationPhase: "semantic",
                validationCheckpoint: makeValidationCheckpoint({
                    attemptId: "original-attempt",
                    generation: "paused-semantic",
                    status: "implemented",
                    phase: "semantic",
                    state: "paused",
                }),
            },
        );
    }
    equal((await importPlans(fixture.root, epicId ? directory : source)).kind, "committed");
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

test("loads and edits an implemented Plan after its original execution Plan and checkout disappear", async () => {
    const fixture = await retainedFixture(undefined, true);
    try {
        const { root, source, checkoutPath, execution, planId, store } = fixture;
        await fs.unlink(source);
        await fs.unlink(checkoutPath);
        const loaded = await resolveSavedPlan(root, "active");
        equal(loaded.plan.attrs.planId, planId);
        equal(loaded.plan.body, "# Original attempt\n");

        const history = await store.history.list(planId);
        await git(root, ["worktree", "remove", "--force", execution]);
        const current = await store.read(planId);
        equal(current.body, loaded.plan.body);
        const saved = await store.editBody(planId, {
            body: "# Saved after checkout removal\n",
            expectedRevision: current.revision,
        });
        const reopened = await resolveSavedPlan(root, planId);
        equal(reopened.plan.attrs.planId, planId);
        equal(reopened.plan.body, saved.body);
        equal((await store.read(planId)).revision, saved.revision);
        deepEqual(await store.history.list(planId), { ...history, revision: saved.revision });
        await rejects(fs.lstat(execution), { code: "ENOENT" });
    } finally {
        await fixture.cleanup();
    }
});

for (const { boundary, empty } of [
    { boundary: "before-controller-transfer", empty: false },
    { boundary: "after-controller-transfer", empty: true },
]) {
    test(`controller conversion interrupted ${boundary} retains a single ${empty ? "empty" : "current"} generation`, async () => {
        const fixture = await retainedFixture(undefined, !empty);
        try {
            const { identity, planId, root, store } = fixture;
            const { metadata } = await read(identity, planId);
            const legacyRevision = await updatePlanPackageMetadata(identity, planId, metadata.revision, {
                workflow: { ...metadata.workflow, legacyContinuation: undefined },
                controller: { executionReport: "Stale scalar", validationCiAttempts: 1 },
            });
            if (!empty) {
                await seedPlanController(
                    root,
                    { planId, planName: "active" },
                    {
                        executionReport: null,
                        validationCiAttempts: 4,
                        validationCheckpoint: makeValidationCheckpoint({
                            attemptId: "original-attempt",
                            generation: "current-semantic",
                            status: "implemented",
                            phase: "semantic",
                            state: "paused",
                        }),
                    },
                );
            }
            const before = await passiveReadState(fixture);
            equal((await store.read(planId)).attrs.executionReport, "Stale scalar");
            deepEqual(await passiveReadState(fixture), before);
            const result = await driver({
                identity,
                planId,
                name: "active",
                command: "saved-workflow-admission",
                expectedRevision: legacyRevision.revision,
                boundary,
            });
            equal(result.code, 86, JSON.stringify(result));
            const interrupted = await read(identity, planId);
            equal(interrupted.metadata.workflow?.legacyContinuation?.controllerTransferred, empty ? true : undefined);
            const observed = await store.read(planId);
            const body = "# Edit between conversion and retry\n";
            await store.editBody(planId, { body, expectedRevision: observed.revision });
            if (empty)
                await seedPlanController(
                    root,
                    { planId, planName: "active" },
                    { executionReport: "A legacy writer ran after transfer" },
                );
            await checkoutPlanAccess.withExecution(root, "active", async () => {
                const current = await checkoutPlanDocuments.open(root).load("active");
                equal(current?.body, body);
                equal(current?.attrs.worktreeId, "original-attempt");
                equal(current?.attrs.executionReport, undefined);
                equal(current?.attrs.validationCiAttempts, empty ? undefined : 4);
                equal(current?.attrs.validationCheckpoint?.generation, empty ? undefined : "current-semantic");
            });
            const transferred = await read(identity, planId);
            deepEqual(transferred.metadata.workflow?.legacyContinuation, {
                importRecordId: metadata.references.legacyImport?.recordId,
                attemptId: "original-attempt",
                controllerTransferred: true,
            });
            await checkoutPlanAccess.withExecution(root, "active", async () => {});
            deepEqual(await read(identity, planId), transferred);
        } finally {
            await fixture.cleanup();
        }
    });
}

test("a native active package remains editable after its execution checkout and registry become unavailable", async () => {
    const fixture = await publicationFixture();
    try {
        const { root, identity } = fixture;
        const planId = plans.identity.parse("plan-one");
        ok(planId);
        const store = openProjectPlanStore(identity.projectId, { admitted: identity });
        const before = await store.read(planId);
        const frozen = await readReservedContext(identity, "plan-one");
        const attempt = await findById(root, before.attrs.worktreeId!);
        ok(attempt);
        const copy = join(attempt.path, "docs/plans/one.md");
        await fs.mkdir(dirname(copy), { recursive: true });
        await fs.writeFile(copy, "# Conflicting execution copy\n");
        await git(attempt.path, ["switch", "--detach"]);
        equal((await resolveSavedPlan(root, "one")).plan.revision, before.revision);
        equal((await store.read(planId)).body, before.body);
        await git(root, ["worktree", "remove", "--force", attempt.path]);
        const registry = getWorktreeRegistryPath(root);
        await fs.writeFile(registry, "{broken");
        const saved = await store.editBody(planId, {
            body: "# Latest native Plan\n",
            expectedRevision: before.revision,
        });
        equal((await resolveSavedPlan(root, "plan-one")).plan.body, saved.body);
        equal(await fs.readFile(registry, "utf8"), "{broken");
        deepEqual(await readReservedContext(identity, "plan-one"), frozen);
        await rejects(fs.lstat(attempt.path), { code: "ENOENT" });
    } finally {
        await fixture.cleanup();
    }
});

test("Manual QA reads and saves use the Epic package while the child attempt is unfinished", async () => {
    const epicId = plans.identity.parse("retained-epic")!;
    const fixture = await retainedFixture(epicId);
    try {
        const { root, planId, store } = fixture;
        const checklist = join(root, "docs/plans/epic/manual-qa.md");
        await fs.mkdir(dirname(checklist), { recursive: true });
        await fs.writeFile(checklist, "# Checkout checklist\n");
        const { artifacts } = store;
        const relativePath = `plans/${epicId}/manual-qa.md`;
        const absent = await passiveReadState(fixture);
        equal(await artifacts.read(epicId, "manual-qa.md"), null);
        deepEqual(await artifacts.findManualQaSection(epicId, planId), { exists: false, relativePath });
        deepEqual(await passiveReadState(fixture), absent);

        const body = `# Saved checklist\n\n<!-- runwield:manual-qa child="${planId}" -->\n- [ ] Review the saved Plan\n`;
        await artifacts.save(epicId, "manual-qa.md", body, (await store.read(epicId)).revision);
        const saved = await artifacts.read(epicId, "manual-qa.md");
        ok(saved);
        equal(saved.body, body);
        await artifacts.save(epicId, "manual-qa.md", body.replace("[ ]", "[x]"), saved.revision);
        await rejects(artifacts.save(epicId, "manual-qa.md", body, saved.revision));
        equal(await fs.readFile(checklist, "utf8"), "# Checkout checklist\n");
        await checkoutPlanAccess.withExecution(root, "epic/active", async () => {
            await updateEntry(root, "original-attempt", { status: "abandoned" });
        });
        equal((await read(fixture.identity, planId)).metadata.workflow?.legacySettlement?.outcome, "abandoned");
        equal((await artifacts.read(epicId, "manual-qa.md"))?.body, body.replace("[ ]", "[x]"));
    } finally {
        await fixture.cleanup();
    }
});

test("Plan reads ignore conflicting checkout and committed prose and never migrate the controller", async () => {
    const fixture = await retainedFixture(undefined, true);
    try {
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        await fs.writeFile(fixture.checkoutPath, original.replace("# Original attempt", "# Committed execution"));
        await git(fixture.execution, ["add", "docs/plans/active.md"]);
        await git(fixture.execution, ["commit", "-m", "Conflicting historical prose"]);
        const conflict = original.replace("# Original attempt", "# Live checkout");
        await fs.writeFile(fixture.checkoutPath, conflict);
        await seedPlanController(
            fixture.root,
            { planId: fixture.planId, planName: "active" },
            {
                executionReport: "Newer legacy controller evidence",
            },
        );
        const before = await passiveReadState(fixture);
        const live = await fixture.store.read(fixture.planId);
        equal(live.attrs.worktreeId, "original-attempt");
        equal(live.attrs.executionReport, undefined);
        equal(live.body, "# Original attempt\n");
        const loaded = await resolveSavedPlan(fixture.root, "active");
        equal(loaded.plan.body, live.body);
        equal(loaded.plan.revision, live.revision);
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), conflict);
        deepEqual(await passiveReadState(fixture), before);
        const checked = await driver({
            identity: fixture.identity,
            planId: fixture.planId,
            name: "active",
            command: "workflow-location",
            boundary: "checkout-document-lookup",
        });
        equal(checked.code, 0, JSON.stringify(checked));
        deepEqual(JSON.parse(checked.output.trim().split("\n").at(-1)!), {
            kind: "success",
            result: {
                loaded: "# Original attempt\n",
                read: "# Original attempt\n",
                saved: "# Stored without a checkout lookup\n",
            },
        });
    } finally {
        await fixture.cleanup();
    }
});

test("Project and workflow editors share the versioned package and reject stale writers", async () => {
    const fixture = await retainedFixture();
    try {
        const { root, planId, identity, store } = fixture;
        const owner = projects.home.inspect(identity.projectId, identity.repositoryId);
        const canonical = await openProjectPlanStore(identity.projectId, { admitted: owner }).read(planId);
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        const liveText = original.replace("# Original attempt", "# Live execution");
        await fs.writeFile(fixture.checkoutPath, liveText);
        const live = await store.read(planId);
        equal(live.revision, canonical.revision);
        equal(live.body, "# Original attempt\n");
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

        await rejects(
            editCheckoutPlanBody(root, planId, {
                body,
                expectedBodyHash: await hashPlanBody(liveText),
                expectedRevision: live.revision,
            }),
            StalePlanBodyError,
        );
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), liveText);

        const edited = await editCheckoutPlanBody(root, planId, {
            body,
            expectedBodyHash: liveHash,
            expectedRevision: live.revision,
        });
        equal(edited.resource.body, body);
        notEqual(edited.resource.revision, live.revision);
        equal(edited.resource.attrs.worktreeId, live.attrs.worktreeId);
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), liveText);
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
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), liveText);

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
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), liveText);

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
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), liveText);
        equal(await fs.readFile(fixture.source, "utf8"), original);
        equal(await git(root, ["show-ref"]), refs);
        notEqual((await tree(packagePath))["context.md"], packageBytes["context.md"]);
    } finally {
        await fixture.cleanup();
    }
});

test("the Project editor preserves exact body whitespace and never rewrites checkout delimiters", async () => {
    const fixture = await retainedFixture();
    try {
        const { checkoutPath, planId, root, store } = fixture;
        const header = `\ufeff---yaml\r\n# Keep this comment\r\nplanId: ${planId}\r\nclassification: PLANNED_CHANGE\r\nstatus: implemented\r\n= yaml =  \r\n`;
        const initialBody = "\r\n\r\n# Original attempt\r\n\r\n ";
        await fs.writeFile(checkoutPath, header + initialBody);
        const observed = await store.read(planId);
        equal(observed.body, "# Original attempt\n");

        const firstBody = "\r\n# First edit\r\n\r\n";
        const first = await store.editBody(planId, { expectedRevision: observed.revision, body: firstBody });
        equal(first.body, firstBody);
        equal(await fs.readFile(checkoutPath, "utf8"), header + initialBody);

        const secondBody = "\r\n\r\n  # Second edit\r\n\r\n  ";
        const second = await editCheckoutPlanBody(root, planId, {
            expectedRevision: first.revision,
            expectedBodyHash: await hashPlanBody(firstBody),
            body: secondBody,
        });
        equal(second.resource.body, secondBody);
        equal(await fs.readFile(checkoutPath, "utf8"), header + initialBody);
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

test("Project lifecycle uses the package revision and refuses to archive active work", async () => {
    const fixture = await retainedFixture();
    try {
        const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
        const initial = await fixture.store.read(fixture.planId);
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        await fs.writeFile(fixture.checkoutPath, original.replace("# Original attempt", "# Live execution"));
        const observed = await fixture.store.read(fixture.planId);
        const canonical = await read(fixture.identity, fixture.planId);
        const primary = await fs.readFile(fixture.source, "utf8");
        equal(observed.revision, initial.revision);
        const held = await lifecycle.applyEvent(fixture.planId, {
            event: "plan_held",
            expectedRevision: observed.revision,
            details: { holdReason: "Wait for the dependency." },
        });
        const live = await fixture.store.read(fixture.planId);
        equal(live.attrs.status, "on_hold");
        equal(live.attrs.worktreeId, "original-attempt");
        equal(live.body, "# Original attempt\n");
        deepEqual(held, { planId: fixture.planId, revision: live.revision });
        await rejects(
            lifecycle.archive(fixture.planId, { expectedRevision: held.revision, force: true }),
            /original execution is settled/,
        );
        await rejects(fixture.store.readArchived(fixture.planId));
        deepEqual((await read(fixture.identity, fixture.planId)).documents, canonical.documents);
        equal(await fs.readFile(fixture.source, "utf8"), primary);
        equal((await fixture.store.read(fixture.planId)).revision, held.revision);
    } finally {
        await fixture.cleanup();
    }
});

test("Project lifecycle keeps its first write on a Plan without reading controller fields from checkout prose", async () => {
    const fixture = await retainedFixture();
    try {
        const markdown = await fs.readFile(fixture.checkoutPath, "utf8");
        await fs.writeFile(
            fixture.checkoutPath,
            markdown.replace("status: implemented", "status: implemented\nexecutionReport: Historical report"),
        );
        const lifecycle = openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
        const observed = await fixture.store.read(fixture.planId);
        equal(observed.attrs.executionReport, undefined);

        const receipt = await lifecycle.applyEvent(fixture.planId, {
            event: "plan_held",
            expectedRevision: observed.revision,
        });
        const current = await fixture.store.read(fixture.planId);
        equal(current.attrs.status, "on_hold");
        equal(current.attrs.executionReport, undefined);
        deepEqual(receipt, { planId: fixture.planId, revision: current.revision });
    } finally {
        await fixture.cleanup();
    }
});

test("Project lifecycle verifies a retained child without reading controller fields from checkout prose", async () => {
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
        equal(observed.attrs.executionReport, undefined);

        const receipt = await lifecycle.applyEvent(fixture.planId, {
            event: "manual_user_verified",
            expectedRevision: observed.revision,
            details: { userVerificationNote: "Checked the original attempt." },
        });
        const child = await fixture.store.read(fixture.planId);
        equal(child.attrs.status, "user_verified");
        equal(child.attrs.executionReport, undefined);
        deepEqual(receipt, { planId: fixture.planId, revision: child.revision });
    } finally {
        await fixture.cleanup();
    }
});

test(
    "Project lifecycle returns the committed package revision after an outside edit",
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
                const { path } = await read(fixture.identity, fixture.planId);
                await fs.writeFile(join(path, "context.md"), "# Outside edit\n");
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
                checkoutPlanAccess.withExecution(root, attempt.planName, () => Promise.resolve("resumed"), planId),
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

        equal((await fixture.store.read(fixture.planId)).body, "# Original attempt\n");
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
        equal((await store.read(planId)).body, "# Original attempt\n");

        await git(root, ["worktree", "remove", "--force", fixture.execution]);
        // The recorded branch still holds the original attempt, even without its directory.
        const before = await store.read(planId);
        equal(await checkoutPlanArchive.abandonLostExecution(root, "active"), false);
        equal((await store.read(planId)).revision, before.revision);
        await rejects(archive(), /original execution is settled/);
        await git(root, ["branch", "-D", "execution"]);
        await git(root, ["rm", "-q", "docs/plans/active.md"]);
        await git(root, ["commit", "-m", "Plans moved to the Project store"]);
        await rejects(archive(), /original execution is settled/);

        equal(await checkoutPlanArchive.abandonLostExecution(root, "active"), true);
        equal(await checkoutPlanArchive.abandonLostExecution(root, "active"), false);
        await archive();
        equal((await store.readArchived(planId)).planId, planId);
    } finally {
        await fixture.cleanup();
    }
});

test("a reachable or replaced branch never supplies the document or its version", async () => {
    const fixture = await retainedFixture();
    try {
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        await fs.writeFile(fixture.checkoutPath, original.replace("# Original attempt", "# Committed execution"));
        await git(fixture.execution, ["add", "docs/plans/active.md"]);
        await git(fixture.execution, ["commit", "-m", "Advance retained execution"]);
        const live = await fixture.store.read(fixture.planId);
        await git(fixture.root, ["worktree", "remove", fixture.execution]);
        const before = await passiveReadState(fixture);
        equal((await resolveSavedPlan(fixture.root, fixture.planId)).plan.revision, live.revision);
        deepEqual(await passiveReadState(fixture), before);

        const treeId = await git(fixture.root, ["rev-parse", "refs/heads/execution^{tree}"]);
        const unrelated = await git(fixture.root, ["commit-tree", treeId, "-m", "Unrelated branch history"]);
        await git(fixture.root, ["update-ref", "refs/heads/execution", unrelated]);
        const edited = await fixture.store.editBody(fixture.planId, {
            body: "# Saved replacement\n",
            expectedRevision: live.revision,
        });
        equal(edited.body, "# Saved replacement\n");
        equal(await git(fixture.root, ["rev-parse", "refs/heads/execution"]), unrelated);
        await rejects(fs.lstat(fixture.execution), { code: "ENOENT" });
    } finally {
        await fixture.cleanup();
    }
});

test("imported active attempt continues its recorded owner and abandoned settlement survives checkout removal", async () => {
    const fixture = await retainedFixture();
    try {
        await checkoutPlanAccess.withExecution(fixture.root, "active", async () => {
            ok(checkoutPlanAccess.capture());
            const plan = await checkoutPlanDocuments.open(fixture.root).load("active");
            equal(plan?.attrs.worktreeId, "original-attempt");
            const observed = await fixture.store.read(fixture.planId);
            await fixture.store.editBody(fixture.planId, {
                expectedRevision: observed.revision,
                body: "# Later canonical edit\n",
            });
            await updateEntry(fixture.root, "original-attempt", { status: "abandoned" });
        });
        const settled = await read(fixture.identity, "retained-plan");
        equal(settled.metadata.workflow?.legacySettlement?.outcome, "abandoned");
        equal(settled.metadata.workflow?.legacySettlement?.attemptId, "original-attempt");
        await fs.rm(join(fixture.root, "docs"), { recursive: true });
        await fs.rm(fixture.execution, { recursive: true });
        equal((await fixture.store.read(fixture.planId)).body, "# Later canonical edit\n");
        await checkoutPlanAccess.withWorkflow(fixture.root, "active", async () => {
            ok(checkoutPlanAccess.capture());
            equal((await checkoutPlanDocuments.open(fixture.root).load("active"))?.body, "# Later canonical edit\n");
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

test("branch changes block execution without blocking Plan edits", async () => {
    const fixture = await retainedFixture();
    try {
        const live = await fixture.store.read(fixture.planId);
        const bytes = await fs.readFile(fixture.checkoutPath, "utf8");
        const attempt = await findById(fixture.root, "original-attempt");
        const resume = async () => {
            const workflow = await openCheckoutWorkflow({
                cwd: fixture.root,
                planName: "active",
                planId: fixture.planId,
            });
            await workflow.resumeAttempt({ attemptId: "original-attempt" });
        };
        await git(fixture.execution, ["switch", "--detach"]);
        await rejects(resume, /Original execution code is unavailable/);
        const edited = await fixture.store.editBody(fixture.planId, {
            body: "# Replacement\n",
            expectedRevision: live.revision,
        });
        equal(edited.body, "# Replacement\n");
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), bytes);
        deepEqual(await findById(fixture.root, "original-attempt"), attempt);
        await git(fixture.execution, ["switch", "execution"]);

        const registryPath = getWorktreeRegistryPath(fixture.root);
        const original = await fs.readFile(registryPath, "utf8");
        await fs.writeFile(registryPath, original.replace('"branch": "execution"', '"branch": "changed"'));
        await rejects(resume, /Imported execution owner changed/);
        equal((await fixture.store.read(fixture.planId)).revision, edited.revision);
        equal((await read(fixture.identity, fixture.planId)).metadata.workflow?.legacySettlement, undefined);
    } finally {
        await fixture.cleanup();
    }
});

test("an imported continuation cannot settle an abandoned attempt that changed its base", async () => {
    const fixture = await retainedFixture();
    try {
        const before = await read(fixture.identity, fixture.planId);
        await rejects(
            checkoutPlanAccess.withExecution(fixture.root, "active", async () => {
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
        equal(after.metadata.workflow?.legacySettlement, undefined);
        deepEqual(after.documents, before.documents);
    } finally {
        await fixture.cleanup();
    }
});

test("a replaced attempt blocks execution, while a replaced checkout document is ignored", async () => {
    const fixture = await retainedFixture();
    try {
        const unrelated = await fixture.store.create({ planName: "unrelated", contextMarkdown: "# Canonical\n" });
        const registryPath = getWorktreeRegistryPath(fixture.root);
        const registry = await fs.readFile(registryPath, "utf8");
        await fs.writeFile(registryPath, registry.replace('"id": "original-attempt"', '"id": "replacement-attempt"'));
        const replacedAttempt = await passiveReadState(fixture);
        const observed = await fixture.store.read(fixture.planId);
        equal(observed.body, "# Original attempt\n");
        equal((await fixture.store.read(unrelated.planId)).body, "# Canonical\n");
        deepEqual(await passiveReadState(fixture), replacedAttempt);
        await rejects(
            checkoutPlanAccess.withExecution(fixture.root, "active", () =>
                Promise.reject(new Error("The replacement must never reach this action")),
            ),
            /Original execution attempt is unavailable/,
        );

        await fs.writeFile(registryPath, registry);
        const original = await fs.readFile(fixture.checkoutPath, "utf8");
        const replacedPlan = original.replace(fixture.planId, unrelated.planId);
        await fs.writeFile(fixture.checkoutPath, replacedPlan);
        const before = await passiveReadState(fixture);
        equal((await fixture.store.read(fixture.planId)).revision, observed.revision);
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), replacedPlan);
        deepEqual(await passiveReadState(fixture), before);
    } finally {
        await fixture.cleanup();
    }
});

test("imported semantic validation publishes the original attempt and frozen Plan after repository Markdown is removed", async () => {
    await installProcessWorkRecordMnemotecaFixture();
    const fixture = await retainedFixture(undefined, true, false, true);
    try {
        const { root, planId, checkoutPath, source, execution, store } = fixture;
        setExactProjectCustomSetting("plans", { deliveryCopies: true }, root);
        await git(root, ["add", ".wld/settings.json"]);
        await git(root, ["rm", "docs/plans/active.md"]);
        await git(root, ["commit", "-m", "Remove the original Plan document and enable delivery copies"]);
        await git(execution, ["rm", "docs/plans/active.md"]);
        await git(execution, ["commit", "-m", "Remove the execution Plan document"]);
        const current = await store.read(planId);
        const edited = await store.editBody(planId, {
            body: "# Later package edit\n",
            expectedRevision: current.revision,
        });
        const workflow = await openCheckoutWorkflow({ cwd: root, planName: "active", planId });
        const attemptId = "original-attempt";
        const before = await findById(root, attemptId);
        ok(before);
        const resumed = await workflow.resumeAttempt({ attemptId });
        equal(resumed.state.worktreeId, attemptId);
        equal(resumed.state.packageAttemptId, attemptId);
        equal(resumed.state.executionCwd, execution);
        equal(resumed.state.triageMeta.validationCheckpoint?.generation, "paused-semantic");
        equal(resumed.state.triageMeta.validationCheckpoint?.nextPhase, "semantic");
        const saved = await workflow.resumeSavedAttempt({ workflow: resumed.state });
        equal(saved.state.triageMeta.validationCheckpoint?.generation, "paused-semantic");
        deepEqual(await findById(root, attemptId), before);
        await fs.writeFile(join(execution, "implementation.txt"), "saved execution work\n");
        const result = await saved.advanceHostValidation();
        ok(result.kind === "host_request" && result.request.kind === "reviewer", JSON.stringify(result));
        equal(result.request.identity.attemptId, attemptId);
        equal(result.request.identity.generation, "paused-semantic");
        ok(result.request.prompt.includes("# Frozen input"), result.request.prompt);
        ok(!result.request.prompt.includes("# Later package edit"));
        ok(!result.request.prompt.includes("# Original attempt"));
        const displayed = await store.read(planId);
        equal(displayed.body, edited.body);
        const latest = await store.editBody(planId, {
            body: "# Saved during review\n",
            expectedRevision: displayed.revision,
        });
        const report = {
            kind: "reviewer" as const,
            identity: result.request.identity,
            outcome: { approved: true },
            coverage: coverage(result.request),
        };
        await saved.preflightHostValidation(report);
        const offer = await saved.continueHostValidation(report);
        ok(offer.kind === "host_request" && offer.request.kind === "decision", JSON.stringify(offer));
        const review = await saved.answerInteraction({
            kind: "decision",
            identity: offer.request.identity,
            answer: { outcome: "selected", value: "open" },
        });
        ok(review.kind === "host_request" && review.request.kind === "decision", JSON.stringify(review));
        equal(review.request.interaction.type, "code_review");
        const reviewPlan = review.request.interaction._meta?.planContent;
        ok(typeof reviewPlan === "string" && reviewPlan.includes("# Frozen input"));
        await rejects(fs.lstat(source), { code: "ENOENT" });
        await rejects(fs.lstat(checkoutPath), { code: "ENOENT" });
        const record = await saved.answerInteraction({
            kind: "decision",
            identity: review.request.identity,
            answer: { outcome: "approved" },
        });
        ok(record.kind === "host_request" && record.request.kind === "recorder", JSON.stringify(record));
        equal(record.request.identity.attemptId, attemptId);
        const delivered = await saved.continueHostValidation({
            kind: "recorder",
            identity: record.request.identity,
            sections: JSON.stringify({ title: "Imported delivery", summary: "Delivered the original implementation." }),
        });
        equal(delivered.kind, "verified", JSON.stringify(delivered));
        const progress = await saved.readProgress({ confirmDelivery: true });
        equal(progress.attemptId, attemptId);
        equal(progress.publication, "confirmed");
        equal(await git(root, ["show", "main:implementation.txt"]), "saved execution work");
        equal(await git(root, ["show", "main:docs/plans/active/context.md"]), "# Frozen input");
        await rejects(git(root, ["cat-file", "-e", "main:docs/plans/active.md"]));
        const recorded = await checkoutPlanAccess.withWorkflow(root, "active", () =>
            checkoutWorkRecords.preparePublishedSource(root, "active"),
        );
        equal(recorded?.body, "# Frozen input\n");
        equal(recorded?.recordingAttemptId, attemptId);
        equal(recorded?.attrs.workRecord?.status, "generated");
        const currentPlan = await store.read(planId);
        equal(currentPlan.attrs.status, "verified");
        equal(currentPlan.body, latest.body);
    } finally {
        await fixture.cleanup();
    }
});

for (const baseline of ["missing", "changed"] as const) {
    test(`saved imported validation preserves its checkpoint when frozen input is ${baseline}`, async () => {
        const fixture = await retainedFixture(undefined, true, false, baseline === "changed");
        try {
            const { root, planId, execution, checkoutPath } = fixture;
            const attemptId = "original-attempt";
            const checkout = await fs.readFile(checkoutPath, "utf8");
            await fs.writeFile(checkoutPath, checkout.replace("# Original attempt", "# Later checkout edit"));
            await fs.writeFile(join(execution, "implementation.txt"), "saved execution work\n");
            await git(execution, ["add", "docs/plans/active.md", "implementation.txt"]);
            await git(execution, ["commit", "-m", "Complete implementation"]);
            const implementationCommit = await git(execution, ["rev-parse", "HEAD"]);
            await updateEntry(root, attemptId, { implementationCommit });
            if (baseline === "changed") {
                await fs.writeFile(checkoutPath, checkout.replace("status: implemented", "status: ready_for_work"));
                await updateEntry(root, attemptId, {
                    executionBaselineTree: await captureWorktreeTree(execution, ["docs/plans/active.md"]),
                });
            }
            const workflow = await openCheckoutWorkflow({ cwd: root, planName: "active", planId });
            const attempt = await workflow.resumeAttempt({ attemptId });
            const before = await resolveSavedPlan(root, planId);
            const checkpoint = before.plan.attrs.validationCheckpoint;
            ok(checkpoint);

            const result = await attempt.advanceHostValidation();
            equal(result.kind, "paused", result.kind);
            if (result.kind === "paused") equal(result.recovery?.code, "imported_validation_input_missing");
            const after = await resolveSavedPlan(root, planId);
            deepEqual(after.plan.attrs.validationCheckpoint, checkpoint);
            equal(after.plan.revision, before.plan.revision);
        } finally {
            await fixture.cleanup();
        }
    });
}

test("a foreign repository at the recorded path cannot resume and cannot block editing", async () => {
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

        equal((await fixture.store.read(fixture.planId)).revision, live.revision);
        deepEqual(await passiveReadState(fixture), before);
        await rejects(
            checkoutPlanAccess.withExecution(fixture.root, "active", () =>
                Promise.reject(new Error("The foreign repository must never reach this action")),
            ),
            /different branch or repository|Linked checkout identity/,
        );
        const saved = await fixture.store.editBody(fixture.planId, {
            body: "# Local edit\n",
            expectedRevision: live.revision,
        });
        equal(saved.body, "# Local edit\n");
        equal(await fs.readFile(fixture.checkoutPath, "utf8"), foreignMarkdown);
    } finally {
        await fixture.cleanup();
    }
});

function withLegacyPublication(root: string, attempt: WorktreeRegistryEntry, commit: string): WorktreeRegistryEntry {
    ok(attempt.planId);
    const now = new Date().toISOString();
    return {
        ...attempt,
        status: "validated",
        publication: {
            version: 1,
            revision: 1,
            phase: "publication_verified",
            attemptId: attempt.id,
            planId: attempt.planId,
            planName: attempt.planName,
            targetBranch: "main",
            executionBranch: attempt.branch,
            executionCwd: attempt.path,
            publicationRoot: openPublication(root).attempt(attempt.id).stagingRoot(),
            validatedCommit: commit,
            targetHeadAtSeal: attempt.baseCommit,
            artifactCommit: attempt.baseCommit,
            planPaths: ["docs/plans/active.md"],
            targetBaseCommit: attempt.baseCommit,
            integrationCommit: commit,
            publicationMode: "local",
            publishedCommit: commit,
            verifiedAt: now,
            createdAt: now,
            updatedAt: now,
        },
    };
}

test("requested cleanup cannot touch a sole same-name replacement of an imported attempt", async () => {
    const fixture = await retainedFixture(undefined, false, true);
    try {
        const { root, execution } = fixture;
        const original = await findById(root, "original-attempt");
        ok(original);
        await removeEntry(root, original.id);
        const replacementId = "replacement-attempt";
        const replacement = withLegacyPublication(root, { ...original, id: replacementId }, original.baseCommit);
        await addEntry(root, replacement);
        const before = await passiveReadState(fixture);
        await rejects(resumePlanPublicationCleanup(root, fixture.planId, replacementId), /recorded attempt/);
        deepEqual(await passiveReadState(fixture), before);
        deepEqual(await findById(root, replacementId), replacement);
        ok((await fs.stat(execution)).isDirectory());
    } finally {
        await fixture.cleanup();
    }
});

test("cleanup cannot settle an imported publication that has lost target proof", async () => {
    const fixture = await retainedFixture();
    try {
        const { root, execution, planId, store } = fixture;
        const original = await findById(root, "original-attempt");
        ok(original);
        await fs.writeFile(join(execution, "implemented.txt"), "original implementation\n");
        await git(execution, ["add", "implemented.txt"]);
        await git(execution, ["commit", "-m", "Implement in the original attempt"]);
        const commit = await git(execution, ["rev-parse", "HEAD"]);
        await git(root, ["merge", "--ff-only", "execution"]);
        const { publication } = withLegacyPublication(root, original, commit);
        await updateEntry(root, original.id, { status: "validated", publication });
        await git(root, ["update-ref", "refs/heads/main", original.baseCommit, commit]);
        const before = await passiveReadState(fixture);
        const revision = (await store.read(planId)).revision;
        const [result] = await resumePlanPublicationCleanup(root, planId, original.id);
        equal(result.complete, false);
        ok(result.details.some((detail) => detail.includes("still contains the published commits")));
        deepEqual(await passiveReadState(fixture), before);
        equal((await store.read(planId)).revision, revision);
    } finally {
        await fixture.cleanup();
    }
});

test("cleanup preserves dirty older checkouts and retries without live Plan Markdown", async () => {
    const fixture = await retainedFixture();
    try {
        const { root, execution, checkoutPath, source, planId, store } = fixture;
        const original = await findById(root, "original-attempt");
        ok(original && !original.checkoutId);
        equal((await projects.checkout.admit(execution)).kind, "existing");
        await git(execution, ["rm", "docs/plans/active.md"]);
        await git(execution, ["commit", "-m", "remove obsolete Plan copy"]);
        const commit = await git(execution, ["rev-parse", "HEAD"]);
        await git(root, ["merge", "--ff-only", "execution"]);
        const { publication } = withLegacyPublication(root, original, commit);
        await updateEntry(root, original.id, { status: "validated", publication });
        const note = join(execution, "uncommitted.txt");
        await fs.writeFile(note, "Keep these files\n");
        const current = await store.read(planId);
        await store.editBody(planId, { body: "# Later edit\n", expectedRevision: current.revision });

        const [blocked] = await resumePlanPublicationCleanup(root, planId, original.id);
        equal(blocked.complete, false);
        ok(
            blocked.details.some((line) => line.includes("no recorded checkout ID")),
            blocked.details.join("\n"),
        );
        equal(await fs.readFile(note, "utf8"), "Keep these files\n");
        equal(await git(root, ["rev-parse", "refs/heads/execution"]), commit);
        equal((await findById(root, original.id))?.publication?.phase, "publication_verified");
        await rejects(fs.lstat(checkoutPath), { code: "ENOENT" });
        await rejects(fs.lstat(source), { code: "ENOENT" });

        await fs.unlink(note);
        const [cleaned] = await resumePlanPublicationCleanup(root, planId, original.id);
        equal(cleaned.complete, true, cleaned.details.join("\n"));
        await rejects(fs.lstat(execution), { code: "ENOENT" });
        equal(await findById(root, original.id), null);
        equal((await store.read(planId)).body, "# Later edit\n");
    } finally {
        await fixture.cleanup();
    }
});

test("an imported Plan with a pruned registry settles only from the original attempt's receipt", async () => {
    const fixture = await retainedFixture(undefined, false, true);
    try {
        const { root, planId, identity, store } = fixture;
        const originalAttempt = "original-attempt";
        await pruneEntry(root, originalAttempt);
        const commit = await git(root, ["rev-parse", "HEAD"]);
        const receipt = (attemptId: string) =>
            seedPlanController(
                root,
                { planId, planName: "active" },
                {
                    publicationReceipt: { validatedCommit: commit, publishedCommit: commit, targetBranch: "main" },
                    publicationObservation: { attemptId, eventId: "observed-publication", coverage: "complete" },
                },
            );
        await receipt("different-attempt");
        await checkoutPlanAccess.withExecution(root, "active", () => {
            ok(checkoutPlanAccess.capture());
            return Promise.resolve();
        });
        equal((await store.read(planId)).attrs.status, "implemented");
        equal((await read(identity, planId)).metadata.workflow?.legacySettlement, undefined);

        await checkoutPlanAccess.withExecution(root, "active", () => receipt(originalAttempt));
        const settled = await read(identity, planId);
        equal(settled.metadata.workflow?.legacySettlement?.outcome, "published");
        equal(settled.metadata.workflow?.legacySettlement?.attemptId, originalAttempt);
        const plan = await store.read(planId);
        equal(plan.attrs.status, "verified");
        equal(plan.body, "# Original attempt\n");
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
        const validatedCommit = await git(fixture.execution, ["rev-parse", "HEAD"]);
        const base = await git(fixture.root, ["rev-parse", "HEAD"]);
        await seedPlanController(
            fixture.root,
            { planId: fixture.planId, planName: "active" },
            {
                deliveryEvidence: {
                    version: 1,
                    mode: "worktree_merge",
                    executionCommit: validatedCommit,
                    targetBranch: "main",
                    targetHeadBeforeMerge: base,
                },
            },
        );
        const observed = await fixture.store.read(fixture.planId);
        await fixture.store.editBody(fixture.planId, {
            body: "# Saved after capture\n",
            expectedRevision: observed.revision,
        });
        // A terminal registry label alone cannot prove that the target received this work.
        equal((await fixture.store.read(fixture.planId)).body, "# Saved after capture\n");
        await checkoutPlanAccess.withExecution(fixture.root, "active", () => {
            ok(checkoutPlanAccess.capture());
            return Promise.resolve();
        });
        equal((await read(fixture.identity, "retained-plan")).metadata.workflow?.legacySettlement, undefined);
        await git(fixture.root, ["merge", "--ff-only", "execution"]);
        await checkoutPlanAccess.withExecution(fixture.root, "active", () => {
            ok(checkoutPlanAccess.capture());
            return Promise.resolve();
        });
        equal((await read(fixture.identity, "retained-plan")).metadata.workflow?.legacySettlement, undefined);
        equal((await fixture.store.read(fixture.planId)).attrs.status, "implemented");

        const attempt = await findById(fixture.root, "original-attempt");
        ok(attempt);
        const { publication } = withLegacyPublication(fixture.root, attempt, validatedCommit);
        ok(publication);
        await updateEntry(fixture.root, attempt.id, {
            publication: { ...publication, phase: "cleanup_complete", cleanedAt: publication.updatedAt },
        });
        await checkoutPlanAccess.withExecution(fixture.root, "active", () => {
            ok(checkoutPlanAccess.capture());
            return Promise.resolve();
        });
        const settled = await read(fixture.identity, "retained-plan");
        equal(settled.metadata.workflow?.legacySettlement?.outcome, "published");
        equal(settled.metadata.workflow?.legacySettlement?.attemptId, attempt.id);
        equal(settled.metadata.workflow?.legacySettlement?.targetBranch, "main");
        await fs.rm(join(fixture.root, "docs"), { recursive: true });
        await fs.rm(fixture.execution, { recursive: true });
        const canonical = await fixture.store.read(fixture.planId);
        equal(canonical.body, "# Saved after capture\n");
        equal(canonical.attrs.status, "verified");
        await checkoutPlanAccess.withExecution(fixture.root, "active", async () => {
            ok(checkoutPlanAccess.capture());
            equal((await checkoutPlanDocuments.open(fixture.root).load("active"))?.attrs.status, "verified");
        });
    } finally {
        await fixture.cleanup();
    }
});

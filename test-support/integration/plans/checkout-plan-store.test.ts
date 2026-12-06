import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { mock } from "bun:test";
import { checkoutPlanStore } from "@runwield/plans/checkout-plan-store";
import {
    withPlanSubmission,
    type PlanSubmissionDocument,
    type SubmittedPlanVersion,
} from "@runwield/plans/checkout-plan-submission";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { plans } from "@runwield/plans";
import {
    PlanNotFoundError,
    StalePlanWriteError,
    type ProjectPlanCatalogEntry,
    type ProjectPlanDocument,
} from "@runwield/plans/store";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { getOwnerCoordinationDatabasePath, OWNER_COORDINATION_SCHEMA_V1_SQL } from "@runwield/resources/owner-database";
import { DatabaseSync } from "@runwield/resources/sqlite";
import { parseProjectId, ProjectRegistrationMissing, projects } from "@runwield/projects";
import { openProjectOwnerCoordination } from "@runwield/projects/owner-coordination";
import { getWorkspaceSearchRefreshMarker } from "@runwield/resources/workspace-search-refresh";
import { addEntry } from "@runwield/project-runtime/test-fixtures";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs, { lstat, mkdir, open, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { checkoutPlanLifecycle, openProjectPlanLifecycle } from "@runwield/plans/project-lifecycle";
import { preparePlanReviewVersion } from "@runwield/plans/retained-plan-review";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { deepEqual, equal, match, notEqual, ok, rejects, throws } from "node:assert/strict";
import { test } from "node:test";
import { git } from "../../../src/shared/git-test-fixture.ts";
import { create, packageFixture, tree } from "../../../src/shared/testing/plan-package-fixture.ts";
import {
    holdPlanFixtureLock,
    inspectPlanFixtureController,
    legacyPlanFixturePath,
    recordPlanEvent,
    seedPlan,
} from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { openProjectPlanStore } from "@runwield/plans/store";
import { archiveSavedPlan, restoreSavedPlan } from "@runwield/plans/testing/checkout-archive";
import { withProcessGlobalTestLock } from "../../../src/testing/process-global-lock.ts";

async function waitForLockBoundary<Result>(event: Promise<void>, operation: Promise<Result>, description: string) {
    await Promise.race([
        event,
        operation.then(() => {
            throw new Error(`Operation finished before ${description}.`);
        }),
        delay(15_000, undefined, { ref: false }).then(() => {
            throw new Error(`Timed out waiting for ${description}.`);
        }),
    ]);
}

async function whilePlanLockIsContended<Result>(
    cwd: string,
    name: string,
    lockFile: string,
    run: () => Promise<Result>,
    whileBlocked: () => Promise<void>,
): Promise<Result> {
    return await withProcessGlobalTestLock(async () => {
        const acquired = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const holding = holdPlanFixtureLock(cwd, name, async () => {
            acquired.resolve();
            await release.promise;
        });
        const contended = Promise.withResolvers<void>();
        const filesystem = { ...(await import("node:fs/promises")) };
        let operation: Promise<Result> | undefined;
        try {
            await waitForLockBoundary(acquired.promise, holding, "the fixture acquired the Plan lock");
            // The holder is idle. A real stat of its lock file is the contender reading the
            // existing lease after exclusive acquisition failed.
            const stat = async (...args: Parameters<typeof fs.stat>) => {
                const result = await filesystem.stat(...args);
                if (args[0] === lockFile) contended.resolve();
                return result;
            };
            mock.module("node:fs/promises", () => ({ ...filesystem, stat }));
            operation = Promise.resolve().then(run);
            await waitForLockBoundary(contended.promise, operation, "the operation encountered the held Plan lock");
            await whileBlocked();
        } finally {
            mock.module("node:fs/promises", () => filesystem);
            release.resolve();
            await holding;
            await operation?.catch(() => {});
        }
        return await operation;
    });
}

function ownerDatabaseSnapshot(databasePath: string) {
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try {
        const schema = database.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name").all();
        const tables = schema
            .filter(({ type }) => type === "table")
            .map(({ name }) => {
                if (typeof name !== "string") throw new Error("Missing owner database table name.");
                const identifier = `"${name.replaceAll('"', '""')}"`;
                return [name, database.prepare(`SELECT * FROM ${identifier}`).all()];
            });
        return {
            schema,
            tables,
            schemaVersion: database.prepare("PRAGMA schema_version").get(),
            userVersion: database.prepare("PRAGMA user_version").get(),
            journalMode: database.prepare("PRAGMA journal_mode").get(),
        };
    } finally {
        database.close();
    }
}

test("a laptop-registered Project reopens Plans without a checkout or Workspace registration", async () => {
    const projectId = parseProjectId(randomUUID());
    ok(projectId);
    const database = getOwnerCoordinationDatabasePath();
    const personalRuntime = dirname(database);
    await rejects(lstat(database), { code: "ENOENT" });
    const beforeRegistration = await tree(personalRuntime);
    throws(() => openProjectPlanStore(projectId), ProjectRegistrationMissing);
    deepEqual(await tree(personalRuntime), beforeRegistration);

    const owner = await projects.home.register({
        projectId,
        repositoryId: randomUUID(),
        displayName: "Laptop Project",
    });
    const authored = await openProjectPlanStore(projectId, { admitted: owner }).create({
        planName: "proposal",
        contextMarkdown: "# Laptop Plan\n",
    });
    await rejects(lstat(database), { code: "ENOENT" });

    const beforeRead = await tree(personalRuntime);
    const reopened = openProjectPlanStore(projectId);
    equal(reopened.projectId, projectId);
    deepEqual(
        (await reopened.list()).resources.map((entry) => entry.planId),
        [authored.planId],
    );
    const document = await reopened.read(authored.planId);
    equal(document.planId, authored.planId);
    equal(document.body, "# Laptop Plan\n");
    deepEqual(await tree(personalRuntime), beforeRead);
});

test("registered Plan reads preserve owner databases and runtime while writes still prepare storage", async () => {
    const fixture = await packageFixture();
    try {
        const { projectId, executionAccountHome } = fixture.identity;
        const database = getOwnerCoordinationDatabasePath({ home: executionAccountHome });
        await rejects(lstat(database), { code: "ENOENT" });
        const legacy = new DatabaseSync(database);
        try {
            legacy.exec(OWNER_COORDINATION_SCHEMA_V1_SQL);
            legacy.exec("INSERT INTO schema_migrations(version, applied_at) VALUES (1, 't1')");
            legacy
                .prepare(
                    `INSERT INTO projects(id, display_name, registered_root, current_root, lifecycle, created_at, updated_at)
                 VALUES (?, 'Catalog Project', ?, ?, 'enabled', 't1', 't1')`,
                )
                .run(projectId, fixture.root, fixture.root);
            legacy
                .prepare(
                    `INSERT INTO project_roots(id, project_id, entered_root, canonical_root, root_state, created_at)
                 VALUES ('root', ?, ?, ?, 'current', 't1')`,
                )
                .run(projectId, fixture.root, fixture.root);
        } finally {
            legacy.close();
        }

        const saved = await create(fixture.identity, { name: "saved", planId: "01-saved-id" });
        const planId = saved.metadata.planId;
        ok(plans.identity.isValid(planId));
        const suffix = plans.identity.parse("saved-id");
        ok(suffix);
        const databaseName = basename(database);
        const databaseFiles = new Set([databaseName, `${databaseName}-wal`, `${databaseName}-shm`]);
        const snapshot = async () => {
            const personalRuntime = await tree(dirname(database));
            for (const file of databaseFiles) delete personalRuntime[file];
            return {
                checkout: await tree(fixture.root),
                personalRuntime,
                database: ownerDatabaseSnapshot(database),
            };
        };
        const checkPassiveReads = async () => {
            const before = await snapshot();
            const store = openProjectPlanStore(projectId);
            deepEqual(
                (await store.list()).resources.map((entry) => entry.planId),
                [planId],
            );
            const document = await store.read(planId);
            equal(document.planId, planId);
            equal(document.body, "# A Plan\n\nProse — 世界\n");
            await rejects(() => store.read(suffix), PlanNotFoundError);
            deepEqual(await snapshot(), before);
        };

        // Exercise the original v1 registration before a writable opener applies migrations.
        await checkPassiveReads();
        const registry = projects.registrations.open();
        try {
            equal(registry.requireActiveRoot(projectId), fixture.root);
        } finally {
            registry.close();
        }
        await checkPassiveReads();

        const { layoutMarkerPath } = resolveProjectRuntimeLayout(fixture.root).primary;
        await rejects(lstat(layoutMarkerPath), { code: "ENOENT" });
        const store = openProjectPlanStore(projectId);
        const authored = await store.create({ planName: "proposal", contextMarkdown: "# Registered Plan\n" });
        equal((await store.read(authored.planId)).body, "# Registered Plan\n");
        equal(openProjectPlanLifecycle(projectId).projectId, projectId);
        equal((await lstat(layoutMarkerPath)).isFile(), true);
    } finally {
        await fixture.cleanup();
    }
});

test("Project lifecycle writes and rechecks the explicitly selected registry", async () => {
    const fixture = await packageFixture();
    const { projectId } = fixture.identity;
    const { database, projects: registry } = openProjectOwnerCoordination({
        dbPath: join(fixture.root, "selected-registry.sqlite3"),
    });
    try {
        equal(registry.register({ root: fixture.root }).projectId, projectId);
        throws(() => projects.registrations.inspectActiveRoot(projectId), ProjectRegistrationMissing);
        const store = openProjectPlanStore(projectId, { admitted: fixture.identity });
        const plan = await store.create({ planName: "proposal", contextMarkdown: "# Selected registry Plan\n" });
        const lifecycle = openProjectPlanLifecycle(projectId, { registry });
        const archived = await lifecycle.archive(plan.planId, { expectedRevision: plan.revision, force: true });
        equal((await store.readArchived(plan.planId)).revision, archived.revision);

        registry.setStatus(projectId, "inactive");
        await rejects(lifecycle.restore(plan.planId, archived.revision), /Project is inactive/);
        equal((await store.readArchived(plan.planId)).revision, archived.revision);
    } finally {
        database.close();
        await fixture.cleanup();
    }
});

test("a project-bound store preserves Plan identity and guards each write across independent opens", async () => {
    const fixture = await packageFixture();
    const other = await packageFixture();
    try {
        // These are admitted CLI projects with no Workspace registration.
        const open = () => openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const first = open();
        const second = open();
        const lifecycle = () => openProjectPlanLifecycle(fixture.identity.projectId, { admitted: fixture.identity });
        const { layoutMarkerPath } = resolveProjectRuntimeLayout(fixture.root).primary;
        equal((await first.list()).resources.length, 0);
        await rejects(lstat(layoutMarkerPath), { code: "ENOENT" });
        const created = await first.create({ planName: "proposal", contextMarkdown: "# Draft\n" });
        equal((await lstat(layoutMarkerPath)).isFile(), true);
        const id = created.planId;
        equal(created.attrs.status, "draft");
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))?.attrs.planId, id);
        await rejects(second.create({ planName: "proposal", contextMarkdown: "duplicate" }), StalePlanWriteError);
        const foreign = openProjectPlanStore(other.identity.projectId, { admitted: other.identity });
        await rejects(foreign.read(id));

        const attempts = await Promise.allSettled(
            [first, second].map((store, i) =>
                store.editBody(id, { body: `# Revision ${i}\n`, expectedRevision: created.revision }),
            ),
        );
        equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
        const winner = attempts[0].status === "fulfilled" ? 0 : 1;
        const edited = await open().read(id);
        equal(edited.body, `# Revision ${winner}\n`);
        notEqual(edited.revision, created.revision);
        await rejects(
            lifecycle().applyEvent(id, { event: "readiness_passed", expectedRevision: created.revision }),
            StalePlanWriteError,
        );
        equal((await second.read(id)).attrs.status, "draft");
        const review = Reflect.apply(lifecycle().applyEvent, undefined, [
            id,
            { event: "review_approved", expectedRevision: edited.revision },
        ]);
        equal((await review).cancellationReason, "stale_plan_review");
        equal((await second.read(id)).revision, edited.revision);
        equal((await second.history.list(id)).milestones.length, 0);
        const source = (await checkoutPlanDocuments.open(fixture.root).load("proposal"))!;
        const { displayedVersion } = await preparePlanReviewVersion(fixture.root, "proposal", source.path, {
            expectedRevision: edited.revision,
        });
        const decision = await lifecycle().applyEvent(id, {
            event: "review_approved",
            displayedVersion,
            approvalAction: "later",
        });
        equal(decision.approved, true, decision.feedback ?? "The saved review should commit.");
        const approved = await first.read(id);
        equal(approved.attrs.status, "approved");
        equal(decision.revision, approved.revision);
        const history = await second.history.list(id);
        equal(history.revision, approved.revision);
        const version = history.milestones[0].version;
        equal((await first.history.read(id, version))["context.md"], edited.body);
        await foreign.create({ planName: id, contextMarkdown: "Names cannot grant access to this ID." });
        await rejects(foreign.history.list(id), /requires an admitted Plan/);
        await rejects(foreign.history.read(id, version), /requires an admitted Plan/);
        await rejects(foreign.history.restore(id, version, history.revision), /requires an admitted Plan/);

        await rejects(lifecycle().archive(id, { expectedRevision: edited.revision, force: true }), StalePlanWriteError);
        const archived = await lifecycle().archive(id, { expectedRevision: approved.revision, force: true });
        const savedArchive = await open().readArchived(id);
        deepEqual(archived, { planId: savedArchive.planId, revision: savedArchive.revision });
        equal(savedArchive.planId, id);
        await rejects(first.read(id));
        await rejects(
            first.revise(id, { contextMarkdown: "# Cannot revise archive\n", expectedRevision: archived.revision }),
            PlanNotFoundError,
        );
        equal((await first.history.read(id, version))["context.md"], edited.body);
        await rejects(first.history.restore(id, version, archived.revision), /Restore the archived Plan/);
        await rejects(lifecycle().restore(id, approved.revision), StalePlanWriteError);
        const restored = await lifecycle().restore(id, savedArchive.revision);
        equal(restored.planId, id);
        await rejects(first.readArchived(id));
        equal((await checkoutPlanDocuments.open(fixture.root).load("proposal"))?.body, edited.body);
        const current = await open().read(id);
        deepEqual(restored, { planId: current.planId, revision: current.revision });
    } finally {
        await Promise.all([fixture.cleanup(), other.cleanup()]);
    }
});

for (const operation of ["create", "revise"] as const) {
    test(
        `local Plan ${operation} returns the committed document after an outside editor replaces the body`,
        {
            skip: process.platform === "win32",
        },
        async () => {
            const fixture = await packageFixture();
            const marker = await getWorkspaceSearchRefreshMarker(fixture.root);
            try {
                const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
                const planName = "authoring-result";
                const before =
                    operation === "revise"
                        ? await store.create({ planName, contextMarkdown: "# Initial draft\n" })
                        : undefined;
                // Search invalidation runs after the package commits and before the public store returns.
                await mkdir(dirname(marker), { recursive: true });
                await rm(marker, { force: true });
                execFileSync("mkfifo", [marker]);
                const contextMarkdown = "# Committed Plan\n\nProse — 世界\n";
                const definition = { title: "Committed title", summary: "Saved at the write revision" };
                const input = { contextMarkdown, definition, validationMarkdown: "# Committed validation\n" };
                let settled = false;
                const pending = before
                    ? store.revise(before.planId, { ...input, expectedRevision: before.revision })
                    : store.create({ ...input, planName });
                const markSettled = () => {
                    settled = true;
                };
                void pending.then(markSettled, markSettled);
                const deadline = Date.now() + 5_000;
                const laterBody = "# Outside edit\n";
                let expected: ProjectPlanDocument;
                let acknowledged: ProjectPlanDocument;
                try {
                    let committed: ProjectPlanCatalogEntry | undefined;
                    while (!settled && Date.now() < deadline) {
                        try {
                            const visible = (await store.list()).resources.find(({ name }) => name === planName);
                            if (visible?.attrs.title === definition.title) {
                                committed = visible;
                                break;
                            }
                        } catch (error) {
                            // The passive catalog can overlap the pending phase of this authoring transaction.
                            if (!(error instanceof Error && "kind" in error && error.kind === "pending_recovery")) {
                                throw error;
                            }
                        }
                        await delay(10);
                    }
                    ok(!settled, "The authoring response should wait for search invalidation.");
                    ok(committed?.planId, "The authored generation should become visible before releasing the FIFO.");
                    expected = await store.read(committed.planId);
                    equal(expected.body, contextMarkdown);
                    equal(expected.revision, committed.revision);
                    equal(expected.attrs.title, definition.title);
                    const document = await checkoutPlanDocuments.open(fixture.root).load(planName);
                    ok(document);
                    await writeFile(document.path, laterBody);
                } finally {
                    const reader = await open(marker, fsConstants.O_RDWR | fsConstants.O_NONBLOCK);
                    try {
                        acknowledged = await pending;
                    } finally {
                        await reader.close();
                    }
                }
                deepEqual(acknowledged, expected);
                const current = await store.read(expected.planId);
                equal(current.body, laterBody);
                notEqual(current.revision, expected.revision);
            } finally {
                await rm(marker, { force: true });
                await fixture.cleanup();
            }
        },
    );
}

test("canonical display catalogs report damaged packages while workflow and archive catalogs reject them", async () => {
    const fixture = await packageFixture();
    try {
        const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const healthy = await store.create({ planName: "healthy", contextMarkdown: "# Healthy\n" });
        const damaged = await create(fixture.identity, { name: "damaged" });
        const privatePath = join(damaged.path, "context.md");
        await unlink(privatePath);
        await mkdir(privatePath);

        const display = await store.list();
        deepEqual(display.resources, [healthy]);
        deepEqual(
            display.diagnostics.map(({ name, kind }) => ({ name, kind })),
            [{ name: "Plan package", kind: "malformed" }],
        );
        equal("path" in display.diagnostics[0], false);
        const operational = await checkoutPlanDocuments.open(fixture.root).catalog();
        equal(operational.diagnostics.length, 1);
        equal(operational.diagnostics[0].message, `Package resource is not a regular file: ${privatePath}`);
        match(display.diagnostics[0].message, /^Package resource is not a regular file: (?:\[workspace path\])+$/);
        await rejects(checkoutPlanDocuments.open(fixture.root).list(), { message: operational.diagnostics[0].message });
        await rejects(checkoutPlanDocuments.open(fixture.root).archives(), {
            message: operational.diagnostics[0].message,
        });
    } finally {
        await fixture.cleanup();
    }
});

test("a checkout-bound Plan store repairs missing registration only on authoring", async () => {
    const fixture = await packageFixture();
    try {
        const { executionAccountHome, projectId } = fixture.identity;
        const registration = join(executionAccountHome, ".wld", "projects", projectId, "project.wld.json");
        await unlink(registration);

        const store = checkoutPlanStore.open(fixture.root)!;
        equal(store.projectId, projectId);
        equal(checkoutPlanLifecycle.open(fixture.root)?.projectId, projectId);
        equal((await store.list()).resources.length, 0);
        await rejects(lstat(registration), { code: "ENOENT" });

        const contextMarkdown = "---\nstatus: draft\n---\n# Invalid typed authoring\n";
        const invalidDraft = { planName: "proposal", contextMarkdown };
        await rejects(store.create(invalidDraft), /Live Plan documents contain Markdown only/);
        await rejects(lstat(registration), { code: "ENOENT" });

        const missing = plans.identity.parse("missing-plan")!;
        await rejects(store.revise(missing, { contextMarkdown, expectedRevision: "old" }), PlanNotFoundError);
        await rejects(lstat(registration), { code: "ENOENT" });

        const created = await store.create({ planName: "proposal", contextMarkdown: "# Draft\n" });
        equal((await lstat(registration)).isFile(), true);
        equal((await store.read(created.planId)).body, "# Draft\n");
        await unlink(registration);

        await rejects(store.revise(created.planId, { contextMarkdown, expectedRevision: "old" }), {
            name: "StalePlanWriteError",
            expectedRevision: "old",
            currentRevision: created.revision,
        });
        await rejects(
            store.revise(created.planId, { contextMarkdown, expectedRevision: created.revision }),
            /Live Plan documents contain Markdown only/,
        );
        await rejects(lstat(registration), { code: "ENOENT" });

        const revised = await store.revise(created.planId, {
            contextMarkdown: "# Revised\n",
            expectedRevision: created.revision,
        });
        equal((await lstat(registration)).isFile(), true);
        equal(revised.planId, created.planId);
        equal(revised.body, "# Revised\n");
    } finally {
        await fixture.cleanup();
    }
});

test("local Plan ID operations stay exact when another Plan has that name", async () => {
    const fixture = await packageFixture();
    try {
        const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const created = await store.create({ planName: "z-proposal", contextMarkdown: "# Draft\n" });
        const alias = await store.create({ planName: created.planId, contextMarkdown: created.body });
        equal(alias.revision, created.revision);
        equal((await store.read(created.planId)).name, created.name);
        const edited = await store.revise(created.planId, {
            contextMarkdown: "# Edited\n",
            definition: { title: "Edited title", executionAgent: "frontend-engineer" },
            validationMarkdown: "# Updated validation\n",
            expectedRevision: created.revision,
        });
        const reopened = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        equal((await reopened.read(created.planId)).body, "# Edited\n");
        const validation = await checkoutPlanAccess.withWorkflow(
            fixture.root,
            created.name,
            () => checkoutPlanDocuments.readPackageDocument(created.planId, "validation.md"),
            created.planId,
        );
        equal(validation.body, "# Updated validation\n");
        equal(edited.attrs.title, "Edited title");
        equal(edited.attrs.executionAgent, "frontend-engineer");
        await rejects(
            store.revise(created.planId, { contextMarkdown: "stale", expectedRevision: created.revision }),
            StalePlanWriteError,
        );
        equal((await store.read(alias.planId)).body, created.body);
        equal((await store.read(alias.planId)).attrs.title, alias.attrs.title);
        await recordPlanEvent({
            cwd: fixture.root,
            planName: created.name,
            expectedPlanId: created.planId,
            event: "review_approved",
            expectedRevision: edited.revision,
        });
        const lifecycle = checkoutPlanLifecycle.open(fixture.root)!;
        const approved = await lifecycle.applyEvent(created.planId, {
            event: "readiness_passed",
            expectedRevision: (await store.read(created.planId)).revision,
        });
        const ready = await store.read(created.planId);
        equal(ready.attrs.status, "ready_for_work");
        deepEqual(approved, { planId: ready.planId, revision: ready.revision });
        equal((await store.read(alias.planId)).attrs.status, "draft");
        const byReference = checkoutPlanStore.open(fixture.root)!;
        equal(await byReference.resolveHistoryPlan(alias.name), created.planId);
        equal((await store.history.list(created.planId)).milestones.length, 1);
        equal((await store.history.list(alias.planId)).milestones.length, 0);

        const archived = await lifecycle.archive(created.planId, { expectedRevision: approved.revision, force: true });
        equal(await byReference.resolveHistoryPlan(alias.name), created.planId);
        await archiveSavedPlan(fixture.root, alias.name, { force: true });
        const archivedPlan = await store.readArchived(created.planId);
        equal(archivedPlan.body, edited.body);
        deepEqual(archived, { planId: archivedPlan.planId, revision: archivedPlan.revision });
        equal((await store.readArchived(alias.planId)).body, created.body);
        const restored = await lifecycle.restore(created.planId, archived.revision);
        const restoredPlan = await store.read(created.planId);
        equal(restoredPlan.body, edited.body);
        deepEqual(restored, { planId: restoredPlan.planId, revision: restoredPlan.revision });
        equal((await restoreSavedPlan(fixture.root, alias.name)).attrs.planId, alias.planId);
        equal((await store.read(alias.planId)).body, created.body);
        await recordPlanEvent({
            cwd: fixture.root,
            planName: alias.name,
            expectedPlanId: alias.planId,
            event: "review_approved",
            expectedRevision: (await store.read(alias.planId)).revision,
        });
        equal((await store.read(alias.planId)).attrs.status, "approved");
    } finally {
        await fixture.cleanup();
    }
});

test("a linked checkout reads saved menu and workflow documents through its admitted owner", async () => {
    const fixture = await packageFixture();
    try {
        const linked = join(fixture.root, ".linked");
        await git(fixture.root, ["worktree", "add", "-b", "review", linked]);
        const admitted = await projects.checkout.admit(linked, { context: fixture.identity });
        equal(admitted.kind, "existing");
        const plan = await create(fixture.identity, { name: "proposal.v2", planId: "proposal.v2" });
        const before = await tree(fixture.root);
        const reader = checkoutPlanDocuments.open(linked);
        const choices = await reader.selectable();
        equal(choices.length, 1);
        equal(choices[0].projectId, fixture.identity.projectId);
        equal(choices[0].planId, plan.metadata.planId);
        const picked = await reader.menu(choices[0]);
        const loaded = await reader.saved(plan.metadata.planId);
        equal(loaded?.path, picked.path);
        equal(loaded?.body, picked.body);
        equal((await reader.evidenceById(plan.metadata.planId)).path, picked.path);
        const strict = await reader.strict(picked.planName);
        equal(strict.kind, "loaded");
        deepEqual(await tree(fixture.root), before);
    } finally {
        await fixture.cleanup();
    }
});

test("an admitted submodule and its linked checkout select their own Plan instead of the superproject's", async () => {
    const fixture = await packageFixture();
    const source = await packageFixture();
    try {
        const child = join(fixture.root, "component");
        await git(fixture.root, ["-c", "protocol.file.allow=always", "submodule", "add", source.root, "component"]);
        const initial = await projects.checkout.admit(child);
        const admitted =
            initial.kind === "pending"
                ? await projects.checkout.admit(child, { choice: { kind: "new", candidates: initial.candidates } })
                : initial;
        ok(admitted.kind === "existing", JSON.stringify(admitted));
        notEqual(admitted.identity.projectId, fixture.identity.projectId);
        notEqual(admitted.identity.repositoryId, fixture.identity.repositoryId);
        equal(projects.checkout.primaryRoot(child), child);

        const parentStore = checkoutPlanStore.open(fixture.root)!;
        const childStore = checkoutPlanStore.open(child)!;
        const parent = await parentStore.create({ planName: "proposal", contextMarkdown: "# Superproject" });
        const own = await childStore.create({ planName: "proposal", contextMarkdown: "# Submodule" });
        const linked = join(fixture.root, ".linked-component");
        await git(child, ["worktree", "add", "-b", "linked-component", linked]);
        const linkedOwner = await projects.checkout.admit(linked, { context: admitted.identity });
        ok(linkedOwner.kind === "existing", JSON.stringify(linkedOwner));
        equal(linkedOwner.identity.repositoryId, admitted.identity.repositoryId);
        equal(projects.checkout.primaryRoot(linked), child);

        for (const root of [child, linked]) {
            const selection = await checkoutPlanAccess.select(root, own.name, own.planId, childStore.projectId);
            ok(selection);
            await checkoutPlanAccess.withAccess(root, selection, async () => {
                equal((await checkoutPlanDocuments.open(root).load(own.name))?.body, own.body);
            });
            await rejects(
                () => checkoutPlanAccess.select(root, parent.name, parent.planId, parentStore.projectId),
                /another Project/,
            );
        }
        const continuation = await checkoutPlanAccess.select(linked, own.name, own.planId, childStore.projectId);
        ok(continuation);
        await git(child, ["worktree", "remove", linked]);
        await rejects(lstat(linked), { code: "ENOENT" });
        const newBody = "# Submodule after cleanup";
        await checkoutPlanAccess.withAccess(child, continuation, async () => {
            const current = await checkoutPlanDocuments.open(child).load(own.name);
            equal(current?.attrs.planId, own.planId);
            ok(current);
            await checkoutPlanUpdates.saveProse(child, own.name, newBody, current.revision);
        });
        equal((await childStore.read(own.planId)).body, newBody);
        equal((await parentStore.read(parent.planId)).body, parent.body);
    } finally {
        await Promise.all([fixture.cleanup(), source.cleanup()]);
    }
});

test("a checkout reader and picker keep the Project that admitted the Plan", async () => {
    const first = await packageFixture();
    const second = await packageFixture();
    try {
        const owner = checkoutPlanStore.open(first.root)!;
        const other = openProjectPlanStore(second.identity.projectId, { admitted: second.identity });
        const saved = await owner.create({ planName: "proposal", contextMarkdown: "First" });
        const foreign = await other.create({ planName: "proposal", contextMarkdown: "Second" });
        const reader = checkoutPlanDocuments.open(second.root);
        equal((await reader.load("proposal"))?.body, "Second");
        await owner.withWorkflow(saved.planId, saved.name, async () => {
            await rejects(() => reader.load("proposal"), /different Project/);
            await rejects(() => other.history.list(foreign.planId), /different Project/);
        });
        await rejects(
            () => checkoutPlanAccess.select(second.root, saved.name, saved.planId, owner.projectId),
            /another Project/,
        );
    } finally {
        await Promise.all([first.cleanup(), second.cleanup()]);
    }
});

test("workflow entry rejects an ID paired with another active Plan's name", async () => {
    const fixture = await packageFixture();
    try {
        const owner = checkoutPlanStore.open(fixture.root);
        ok(owner);
        const first = await owner.create({ planName: "first-proposal", contextMarkdown: "# First Plan\n" });
        const second = await owner.create({ planName: "second-proposal", contextMarkdown: "# Second Plan\n" });
        const readBoth = () => Promise.all([owner.read(first.planId), owner.read(second.planId)]);
        const before = await readBoth();
        let entered = false;

        await rejects(
            () =>
                owner.withWorkflow(first.planId, second.name, () => {
                    entered = true;
                    return Promise.resolve();
                }),
            /The bound Plan identity changed/,
        );

        equal(entered, false);
        deepEqual(await readBoth(), before);
    } finally {
        await fixture.cleanup();
    }
});

test("a prose save rechecks its checkout when another Project has the same Plan", async () => {
    const first = await packageFixture();
    const second = await packageFixture();
    try {
        const planId = plans.identity.parse("shared-plan-id");
        ok(planId);
        const name = "proposal";
        await Promise.all([first, second].map(({ identity }) => create(identity, { planId, name })));
        const owner = checkoutPlanStore.open(first.root)!;
        const other = checkoutPlanStore.open(second.root)!;
        notEqual(owner.projectId, other.projectId);
        const readBoth = () => Promise.all([owner.read(planId), other.read(planId)]);
        const before = await readBoth();
        equal(before[0].revision, before[1].revision);

        await owner.withWorkflow(planId, name, async () => {
            await rejects(
                checkoutPlanUpdates.saveProse(second.root, name, "# Wrong Project\n", before[1].revision),
                /different Project/,
            );
        });
        deepEqual(await readBoth(), before);

        const linked = join(first.root, "linked");
        execFileSync("git", ["worktree", "add", "-b", "linked", linked], { cwd: first.root, stdio: "pipe" });
        const linkedOwner = await projects.checkout.admit(linked);
        ok(linkedOwner.kind === "existing");
        equal(linkedOwner.identity.projectId, first.identity.projectId);
        equal(linkedOwner.identity.repositoryId, first.identity.repositoryId);
        await owner.withWorkflow(planId, name, async () => {
            await checkoutPlanUpdates.saveProse(linked, name, "# Right Project\n", before[0].revision);
        });
        equal((await owner.read(planId)).body, "# Right Project\n");
        deepEqual(await other.read(planId), before[1]);
        await checkoutPlanUpdates.saveProse(second.root, name, "# Independent Project\n", before[1].revision);
        equal((await other.read(planId)).body, "# Independent Project\n");
    } finally {
        await Promise.all([first.cleanup(), second.cleanup()]);
    }
});

test("retained submission checks the Session Project and exact Plan before any write", async () => {
    const fixture = await packageFixture();
    const foreign = await packageFixture();
    try {
        const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const canonical = await store.create({ planName: "proposal", contextMarkdown: "# Canonical\n" });
        await withRetainedPlanFixture(fixture.root, async () => {
            const retainedId = crypto.randomUUID();
            await seedPlan(fixture.root, "proposal", "# Retained\n", { planId: retainedId });
            const save = ({ saveDefinition }: PlanSubmissionDocument) => saveDefinition({ executionAgent: "engineer" });
            await rejects(
                () =>
                    withPlanSubmission(
                        fixture.root,
                        "proposal",
                        { expectedProjectId: foreign.identity.projectId },
                        save,
                    ),
                /another Session Project/,
            );
            await rejects(
                () => withPlanSubmission(fixture.root, "proposal", { expectedPlanId: canonical.planId }, save),
                /bound Plan identity changed/,
            );
            await rejects(
                () =>
                    withPlanSubmission(
                        fixture.root,
                        "proposal",
                        { prepareAuthor: () => ({ contextMarkdown: "# Replacement\n" }) },
                        save,
                    ),
                /requires the canonical Project owner/,
            );
            const before = await checkoutPlanDocuments.open(fixture.root).load("proposal");
            equal(before?.attrs.executionAgent, undefined);
            equal(before?.body, "# Retained\n");
            await withPlanSubmission(
                fixture.root,
                "proposal",
                { expectedProjectId: fixture.identity.projectId, expectedPlanId: retainedId },
                async ({ readPlan, saveDefinition, submitDefinition }) => {
                    const submitted = await submitDefinition({ executionAgent: "engineer" });
                    const current = await readPlan();
                    ok(current);
                    equal(submitted.planId, retainedId);
                    equal(submitted.revision, current.revision);
                    equal(submitted.controllerRevision, current.controllerRevision);
                    await rejects(() => saveDefinition({ collaborationRecommendation: "pair" }), StalePlanWriteError);
                    await saveDefinition({ collaborationRecommendation: "pair" }, current);
                },
            );
            const submitted = await checkoutPlanDocuments.open(fixture.root).load("proposal");
            equal(submitted?.attrs.executionAgent, "engineer");
            equal(submitted?.attrs.collaborationRecommendation, "pair");
            equal(submitted?.attrs.planId, retainedId);
        });
        const after = await store.read(canonical.planId);
        equal(after.revision, canonical.revision);
        equal(after.body, canonical.body);
    } finally {
        await Promise.all([fixture.cleanup(), foreign.cleanup()]);
    }
});

test("retained submission refuses same-name replacements before and after assigning an anonymous Plan identity", async () => {
    const { root, cleanup } = await packageFixture();
    try {
        await withRetainedPlanFixture(root, async () => {
            const name = "proposal";
            const path = legacyPlanFixturePath(root, name);
            const documents = checkoutPlanDocuments.open(root);
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, "---\nstatus: draft\n---\n# Original\n");
            await withPlanSubmission(root, name, {}, async ({ identifyForReview, readPlan }) => {
                await writeFile(path, "---\nstatus: draft\n---\n# Anonymous replacement\n");
                const before = await documents.load(name);
                ok(before);
                const controller = await inspectPlanFixtureController(root, { planName: name });
                await rejects(readPlan, StalePlanWriteError);
                await rejects(identifyForReview, /reviewed anonymous Plan changed/);
                equal((await documents.load(name))?.markdown, before.markdown);
                deepEqual(await inspectPlanFixtureController(root, { planName: name }), controller);
            });

            await withPlanSubmission(
                root,
                name,
                {},
                async ({ identifyForReview, readPlan, reopenReview, saveDefinition }) => {
                    await saveDefinition({ executionAgent: "engineer" });
                    const chosen = await identifyForReview();
                    ok(chosen.planId);
                    equal((await readPlan())?.attrs.planId, chosen.planId);
                    equal(chosen.executionAgent, "engineer");

                    const replacementId = randomUUID();
                    await writeFile(
                        path,
                        `---\nplanId: ${replacementId}\nstatus: approved\n---\n# Identified replacement\n`,
                    );
                    const before = await documents.load(name);
                    ok(before);
                    equal(before.attrs.status, "approved");
                    const identity = { planName: name, planId: replacementId };
                    const controller = await inspectPlanFixtureController(root, identity);
                    await rejects(readPlan, /bound Plan identity changed/);
                    await rejects(identifyForReview, /bound Plan identity changed/);
                    await rejects(
                        () =>
                            reopenReview({
                                planName: `${name}.md`,
                                expectedPlanId: replacementId,
                                currentStatus: before.attrs.status,
                                expectedRevision: before.revision,
                            }),
                        /bound Plan identity changed/,
                    );
                    equal((await documents.load(name))?.markdown, before.markdown);
                    deepEqual(await inspectPlanFixtureController(root, identity), controller);
                },
            );
        });
    } finally {
        await cleanup();
    }
});

test("retained submission leaves an unrelated checkout at the admitted path untouched", async () => {
    const original = await packageFixture();
    const foreign = await packageFixture();
    const originalStorage = `${original.root}-original`;
    const identified = "identified";
    const anonymous = "anonymous";
    const planId = randomUUID();
    try {
        for (const root of [original.root, foreign.root]) {
            const path = legacyPlanFixturePath(root, identified);
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, `---\nplanId: ${planId}\nstatus: approved\n---\n# Identical Plan\n`);
            await writeFile(
                legacyPlanFixturePath(root, anonymous),
                "---\nstatus: draft\n---\n# Identical anonymous Plan\n",
            );
        }
        await withRetainedPlanFixture(original.root, () =>
            withPlanSubmission(original.root, identified, { expectedPlanId: planId }, (known) =>
                withPlanSubmission(original.root, anonymous, {}, async (unidentified) => {
                    await rename(original.root, originalStorage);
                    try {
                        await rename(foreign.root, original.root);
                        try {
                            const replacement = projects.checkout.inspect(original.root);
                            ok(replacement.kind === "existing");
                            equal(replacement.identity.projectId, foreign.identity.projectId);
                            equal(replacement.identity.checkoutId, foreign.identity.checkoutId);
                            const before = await tree(original.root);
                            const ownerChanged = /another Project or repository/;
                            await rejects(() => known.saveDefinition({ executionAgent: "engineer" }), ownerChanged);
                            await rejects(() => known.submitDefinition({ executionAgent: "engineer" }), ownerChanged);
                            await rejects(
                                () => unidentified.submitDefinition({ executionAgent: "engineer" }),
                                ownerChanged,
                            );
                            await rejects(known.identifyForReview, ownerChanged);
                            await rejects(
                                () =>
                                    known.reopenReview({
                                        planName: identified,
                                        currentStatus: known.plan.attrs.status,
                                        expectedRevision: known.plan.revision,
                                        expectedPlanId: planId,
                                    }),
                                ownerChanged,
                            );
                            await rejects(() => known.prepareSequenceReview(), ownerChanged);
                            deepEqual(await tree(original.root), before);
                        } finally {
                            await rename(original.root, foreign.root);
                        }
                    } finally {
                        await rename(originalStorage, original.root);
                    }
                }),
            ),
        );
    } finally {
        await Promise.all([original.cleanup(), foreign.cleanup()]);
    }
});

test("scoped Sequence preparation refuses a replaced parent before assigning child identity or policy", async () => {
    const { root, cleanup } = await packageFixture();
    try {
        await withRetainedPlanFixture(root, async () => {
            const name = "sequence";
            const childName = "sequence/first";
            const path = legacyPlanFixturePath(root, name);
            const childPath = legacyPlanFixturePath(root, childName);
            await mkdir(dirname(childPath), { recursive: true });
            await writeFile(
                path,
                `---\nplanId: ${randomUUID()}\nclassification: PROJECT\ntype: sequence\n---\n# Selected\n`,
            );
            await writeFile(
                childPath,
                "---\nclassification: PLANNED_CHANGE\nparentPlan: sequence\norder: 1\n---\n# Anonymous child\n",
            );
            const documents = checkoutPlanDocuments.open(root);
            await withPlanSubmission(root, name, {}, async ({ prepareSequenceReview }) => {
                const replacementId = randomUUID();
                await writeFile(
                    path,
                    `---\nplanId: ${replacementId}\nclassification: PROJECT\ntype: sequence\n---\n# Replacement\n`,
                );
                const identities = [{ planName: name, planId: replacementId }, { planName: childName }];
                const before = await Promise.all(identities.map(({ planName }) => documents.load(planName)));
                const controllerBefore = await Promise.all(
                    identities.map((identity) => inspectPlanFixtureController(root, identity)),
                );
                await rejects(
                    () => prepareSequenceReview([{ planName: childName, collaborationRecommendation: "pair" }]),
                    /bound Sequence Plan changed/,
                );
                const after = await Promise.all(identities.map(({ planName }) => documents.load(planName)));
                deepEqual(
                    after.map((plan) => plan?.markdown),
                    before.map((plan) => plan?.markdown),
                );
                deepEqual(
                    await Promise.all(identities.map((identity) => inspectPlanFixtureController(root, identity))),
                    controllerBefore,
                );
            });
        });
    } finally {
        await cleanup();
    }
});

test("canonical and anonymous retained submissions return their saved versions", async () => {
    const { root, identity, cleanup } = await packageFixture();
    const name = "proposal";
    async function checkSavedVersion() {
        const documents = checkoutPlanDocuments.open(root);
        const submitted = await withPlanSubmission(root, name, {}, ({ submitDefinition }) =>
            submitDefinition({ executionAgent: "engineer" }),
        );
        const saved = await documents.load(name);
        ok(saved?.attrs.planId);
        equal(saved.attrs.executionAgent, "engineer");
        const expected: SubmittedPlanVersion = {
            planId: saved.attrs.planId,
            revision: saved.revision,
            controllerRevision: saved.controllerRevision,
        };
        deepEqual(submitted, expected);
    }
    try {
        const store = openProjectPlanStore(identity.projectId, { admitted: identity });
        await store.create({ planName: name, contextMarkdown: "# Package\n" });
        await checkSavedVersion();
        await withRetainedPlanFixture(root, async () => {
            const path = legacyPlanFixturePath(root, name);
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, "---\nstatus: draft\n---\n# Anonymous retained Plan\n");
            await checkSavedVersion();
        });
    } finally {
        await cleanup();
    }
});

test("a retained submission reports its own commit when another writer saves before it returns", async () => {
    const { root, cleanup } = await packageFixture();
    try {
        await withRetainedPlanFixture(root, () =>
            withProcessGlobalTestLock(async () => {
                const name = "proposal";
                const planId = randomUUID();
                await seedPlan(root, name, "# Retained Plan\n", { planId });
                const lockPath = join(resolveProjectRuntimeLayout(root).selected.planLocksDir, "proposal.lock");
                const documents = checkoutPlanDocuments.open(root);
                const unlocked = Promise.withResolvers<void>();
                const returnFirst = Promise.withResolvers<void>();
                const originalRemove = fs.rm;
                let paused = false;
                fs.rm = async (path, options) => {
                    await originalRemove(path, options);
                    if (path !== lockPath || paused) return;
                    // The real lock pathname is gone. Pause only the first writer's return.
                    paused = true;
                    unlocked.resolve();
                    await returnFirst.promise;
                };
                const first = withPlanSubmission(root, name, { expectedPlanId: planId }, ({ submitDefinition }) =>
                    submitDefinition({ executionAgent: "engineer" }),
                );
                try {
                    await waitForLockBoundary(unlocked.promise, first, "the first writer released its Plan lock");
                    await rejects(lstat(lockPath), { code: "ENOENT" });
                    const observedFirst = await documents.load(name);
                    ok(observedFirst);
                    equal(observedFirst.attrs.executionAgent, "engineer");
                    const second = await withPlanSubmission(
                        root,
                        name,
                        { expectedPlanId: planId },
                        ({ submitDefinition }) => submitDefinition({ collaborationRecommendation: "pair" }),
                    );
                    ok(second);
                    const observedSecond = await documents.load(name);
                    equal(observedSecond?.revision, second.revision);
                    equal(observedSecond?.attrs.collaborationRecommendation, "pair");
                    notEqual(second.revision, observedFirst.revision);
                    ok(second.controllerRevision > observedFirst.controllerRevision);
                    returnFirst.resolve();
                    deepEqual(await first, {
                        planId,
                        revision: observedFirst.revision,
                        controllerRevision: observedFirst.controllerRevision,
                    });
                } finally {
                    fs.rm = originalRemove;
                    returnFirst.resolve();
                    await first.catch(() => {});
                }
            }),
        );
    } finally {
        await cleanup();
    }
});

test("a retained submission rechecks the linked document checkout after waiting for its Plan lock", async () => {
    const { root, cleanup } = await packageFixture();
    const linked = join(root, "linked");
    const parked = join(root, "parked");
    const branch = "retained-attempt";
    const name = "proposal";
    const planId = randomUUID();
    const markdown = `---\nplanId: ${planId}\nstatus: draft\n---\n# Identical Plan\n`;
    try {
        await git(root, ["worktree", "add", "-b", branch, linked]);
        const original = await projects.checkout.admit(linked);
        ok(original.kind === "existing");
        await withRetainedPlanFixture(root, async () => {
            const path = legacyPlanFixturePath(linked, name);
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, markdown);
            const baseCommit = await git(root, ["rev-parse", "HEAD"]);
            await addEntry(root, {
                id: branch,
                planName: name,
                planId,
                baseBranch: "main",
                baseRef: "main",
                baseCommit,
                branch,
                path: linked,
                status: "active",
                createdAt: "2026-01-01",
                updatedAt: "2026-01-01",
            });
            const lockPath = join(resolveProjectRuntimeLayout(linked).selected.planLocksDir, "proposal.lock");
            const controller = await inspectPlanFixtureController(root, { planName: name, planId });
            await rejects(
                whilePlanLockIsContended(
                    linked,
                    name,
                    lockPath,
                    () =>
                        withPlanSubmission(root, name, { expectedPlanId: planId }, async (document) => {
                            equal(document.documentRoot, linked);
                            return await document.submitDefinition({ executionAgent: "engineer" });
                        }),
                    async () => {
                        await git(root, ["worktree", "move", linked, parked]);
                        await git(parked, ["checkout", "--detach"]);
                        await git(root, ["worktree", "add", linked, branch]);
                        const replacement = await projects.checkout.admit(linked);
                        ok(replacement.kind === "existing");
                        equal(replacement.identity.projectId, original.identity.projectId);
                        equal(replacement.identity.repositoryId, original.identity.repositoryId);
                        notEqual(replacement.identity.checkoutId, original.identity.checkoutId);
                        await mkdir(dirname(path), { recursive: true });
                        await writeFile(path, markdown);
                    },
                ),
                /retained Plan checkout changed after admission/,
            );
            equal(await readFile(path, "utf8"), markdown);
            equal(await readFile(legacyPlanFixturePath(parked, name), "utf8"), markdown);
            deepEqual(await inspectPlanFixtureController(root, { planName: name, planId }), controller);
        });
    } finally {
        await cleanup();
    }
});

test("retained Sequence preparation waits for child locks before assigning any member IDs", async () => {
    const { root, cleanup } = await packageFixture();
    try {
        await withRetainedPlanFixture(root, async () => {
            const parent = "sequence";
            const child = "sequence/first";
            const parentPath = legacyPlanFixturePath(root, parent);
            const childPath = legacyPlanFixturePath(root, child);
            const parentMarkdown = "---\nclassification: PROJECT\ntype: sequence\nstatus: draft\n---\n# Sequence\n";
            const childMarkdown = "---\nclassification: PLANNED_CHANGE\nparentPlan: sequence\norder: 1\n---\n# First\n";
            await mkdir(dirname(childPath), { recursive: true });
            await writeFile(parentPath, parentMarkdown);
            await writeFile(childPath, childMarkdown);
            const lockPath = join(resolveProjectRuntimeLayout(root).selected.planLocksDir, "sequence-first.lock");
            const prepared = await whilePlanLockIsContended(
                root,
                child,
                lockPath,
                () => withPlanSubmission(root, parent, {}, ({ prepareSequenceReview }) => prepareSequenceReview()),
                async () => {
                    equal(await readFile(parentPath, "utf8"), parentMarkdown);
                    equal(await readFile(childPath, "utf8"), childMarkdown);
                },
            );
            ok(prepared);
            deepEqual(
                prepared.map(({ planName }) => planName),
                [parent, child],
            );
            ok(prepared[0].planId);
            ok(prepared[1].planId);
            notEqual(prepared[0].planId, prepared[1].planId);
        });
    } finally {
        await cleanup();
    }
});

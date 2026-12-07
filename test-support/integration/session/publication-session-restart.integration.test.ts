import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../src/testing/assertions.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rename as fsRename,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { ok as assert, rejects } from "node:assert/strict";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";

import { makeManagedSessionFixture } from "../../../src/testing/managed-session-fixture.ts";
import { configureFixtureIdentity, defineGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { publishExecutionWorktreeIsolated } from "@runwield/workflow/isolated-publication";
import { createTestWorktreeAttempt } from "../../../src/shared/worktree-test-helpers.ts";
import { openPublication } from "@runwield/workflow/publication-runtime";
import { projects } from "@runwield/projects";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import {
    createInteractiveSessionRuntime,
    resolveSessionContinuation,
    SESSION_CHECKOUT_UNAVAILABLE,
} from "@runwield/session-runtime/services";
import { runResumeCommand } from "../../../apps/cli/cmd/resume/index.ts";

const planId = "11111111-1111-4111-8111-111111111111";
const repository = defineGitFixture((root) =>
    withRetainedPlanFixture(root, async () => {
        await fsWriteFile(join(root, ".gitignore"), ".wld/\n");
        await seedPlan(root, "delivery", "# Reviewed delivery\n", {
            planId,
            classification: "PLANNED_CHANGE",
            status: "reviewed",
        });
        await git(root, ["add", "."]);
        await git(root, ["commit", "-m", "Reviewed Plan"]);
    }),
);

for (const { kind, legacy } of [
    { kind: "execution", legacy: true },
    { kind: "semantic_repair", legacy: true },
    { kind: "planning", legacy: true },
    { kind: "planning", legacy: false },
] as const) {
    test(`published Session restart uses the primary after removing its checkout (${kind}, ${legacy ? "legacy" : "current"} marker)`, async () => {
        await withRuntimeCommandFixture("published-session-restart-", async ({ homeDir, setModelResponseFactory }) => {
            const source = await repository.checkout();
            const temporary = await fsRealpath(await fsMkdtemp(join(tmpdir(), "published-session-worktree-")));
            const remote = join(temporary, "remote.git");
            const launcherRoot = join(temporary, "launcher-clone");
            const root = join(temporary, "execution-clone");
            await git(source, ["init", "--bare", "--initial-branch=main", remote]);
            await git(source, ["remote", "add", "origin", remote]);
            await git(source, ["push", "-u", "origin", "main"]);
            await git(source, ["clone", remote, launcherRoot]);
            await git(source, ["clone", remote, root]);
            await configureFixtureIdentity(root);
            const launcher = await projects.checkout.admit(launcherRoot);
            assert(launcher.kind === "existing");
            const localStore = openLocalFileSessionStore();
            try {
                localStore.ensureRuntimeProject({ root: launcherRoot, now: () => "1970-01-01T00:00:00.000Z" });
            } finally {
                localStore.close();
            }
            const pending = await projects.checkout.admit(root);
            assert(pending.kind === "pending");
            const target = await projects.checkout.admit(root, {
                choice: { kind: "link", projectId: launcher.identity.projectId, candidates: pending.candidates },
            });
            assert(target.kind === "existing");
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot: root });
            let handle = fixture.openRuntime("test", "before-publication");
            try {
                await withRetainedPlanFixture(root, async () => {
                    const launchSession = await handle.runtime.createSession({
                        cwd: launcherRoot,
                        deferPersistenceUntilFirstMessage: true,
                    });
                    const saved = (await handle.runtime.listResumableSessions(launcherRoot)).find(
                        (item) => item.path === fixture.session.transcriptPath,
                    );
                    assert(saved);
                    const inspectSaved = () =>
                        handle.runtime.inspectResumableSession({
                            cwd: launcherRoot,
                            sessionId: saved.id,
                            sessionPath: saved.path,
                        });
                    assertEquals((await inspectSaved()).cwd, root);
                    assertEquals(handle.store.requireSessionProjectRoot(fixture.session.projectId), launcherRoot);
                    const primaryHead = await git(root, ["rev-parse", "HEAD"]);
                    const entry = await createTestWorktreeAttempt({
                        projectRoot: root,
                        worktreeRoot: temporary,
                        planName: "delivery",
                        planId,
                    });
                    const origin = await fsRealpath(entry.path);
                    if (kind !== "planning") {
                        await handle.runtime.rollManagedSessionSegment(handle.adoptedSessionId, {
                            kind,
                            transcriptCwd: origin,
                            continuation: { mode: "repair" },
                        });
                    }
                    const selected = await handle.runtime.setActiveExecutionWorkflow(handle.adoptedSessionId, {
                        planName: "delivery",
                        projectRoot: root,
                        executionCwd: origin,
                        executionAgent: "engineer",
                        executionMode: "worktree",
                        worktreeId: entry.id,
                        ...(!legacy ? { worktreeBranch: entry.branch } : {}),
                        triageMeta: { classification: "PLANNED_CHANGE", ...(!legacy ? { planId } : {}) },
                    });
                    assertEquals(selected.ok, true);
                    await handle.runtime.recordPlanAssociation(handle.adoptedSessionId, {
                        planId,
                        planName: "delivery",
                        purpose: "execution",
                    });
                    if (kind !== "planning") await handle.runtime.clearActiveExecutionWorkflow(handle.adoptedSessionId);
                    await handle.runtime.renameSession(handle.adoptedSessionId, "Delivery checkout");
                    await handle.runtime.closeSession(launchSession.sessionId);
                    handle = await fixture.restartRuntime(handle, "pending-publication");
                    await handle.runtime.synchronizeManagedSession(handle.adoptedSessionId);
                    const transcriptCwd = kind !== "planning" ? origin : await fsRealpath(root);
                    assertEquals(
                        await fsRealpath(handle.runtime.getSessionSnapshot(handle.adoptedSessionId)!.cwd),
                        transcriptCwd,
                    );

                    assertEquals((await inspectSaved()).cwd, origin);
                    const healthy = await resolveSessionContinuation(launcherRoot, fixture.session.runwieldSessionId);
                    assert(healthy?.kind === "available");
                    assertEquals(healthy.resumeCwd, origin);
                    const latest = await resolveSessionContinuation(launcherRoot);
                    assert(latest?.kind === "available");
                    assertEquals(latest.resumeCwd, origin);

                    // A second Git registration can occupy the saved path on the same branch in the same clone.
                    const moved = join(temporary, "original-checkout");
                    await git(root, ["worktree", "move", origin, moved]);
                    await git(moved, ["checkout", "--detach"]);
                    await git(root, ["worktree", "add", origin, entry.branch]);
                    try {
                        assertEquals((await inspectSaved()).cwd, null);
                        assertEquals(
                            await resolveSessionContinuation(launcherRoot, fixture.session.runwieldSessionId),
                            { kind: "checkout_unavailable" },
                        );
                        await rejects(
                            () =>
                                handle.runtime.listCatalogedSessionCommands(
                                    fixture.project.projectId,
                                    fixture.session.runwieldSessionId,
                                ),
                            { message: "The Session checkout no longer belongs to this Project." },
                        );
                    } finally {
                        await git(root, ["worktree", "remove", origin]);
                        await git(moved, ["checkout", entry.branch]);
                        await git(root, ["worktree", "move", moved, origin]);
                    }

                    const launcherForPicker = await handle.runtime.createSession({
                        cwd: launcherRoot,
                        deferPersistenceUntilFirstMessage: true,
                    });
                    const parked = join(temporary, "parked-worktree");
                    await fsRename(origin, parked);
                    let modelCalls = 0;
                    setModelResponseFactory(() => {
                        modelCalls += 1;
                        return fauxAssistantMessage(fauxText("Unexpected resume"));
                    });
                    try {
                        for (const foreign of [false, true]) {
                            if (foreign) await git(root, ["clone", remote, origin]);
                            assertEquals((await inspectSaved()).cwd, null);
                            assertEquals(
                                await resolveSessionContinuation(launcherRoot, fixture.session.runwieldSessionId),
                                {
                                    kind: "checkout_unavailable",
                                },
                            );
                            await rejects(
                                () =>
                                    handle.runtime.resumeSession({
                                        cwd: launcherRoot,
                                        sessionId: fixture.session.runwieldSessionId,
                                    }),
                                { message: SESSION_CHECKOUT_UNAVAILABLE },
                            );
                            const prompts: string[] = [];
                            const messages: string[] = [];
                            await runResumeCommand([], {
                                sessionId: launcherForPicker.sessionId,
                                sessionRuntime: handle.runtime,
                                editor: { disableSubmit: true, setText() {} },
                                uiAPI: {
                                    appendSystemMessage(message) {
                                        messages.push(message);
                                    },
                                    promptSelect(title, options) {
                                        prompts.push(title);
                                        return Promise.resolve(options[0]?.value ?? null);
                                    },
                                },
                                replaceRuntimeSession() {
                                    throw new Error("Resume used an unavailable worktree");
                                },
                            });
                            assertEquals(prompts.length, 1);
                            assertEquals(messages, [SESSION_CHECKOUT_UNAVAILABLE]);
                            if (foreign) await fsRm(origin, { recursive: true });
                        }
                        await rejects(() => runResumeCommand([fixture.session.runwieldSessionId]), {
                            message: SESSION_CHECKOUT_UNAVAILABLE,
                        });
                        assertEquals(modelCalls, 0);
                    } finally {
                        await fsRm(origin, { recursive: true, force: true });
                        await fsRename(parked, origin);
                        await handle.runtime.closeSession(launcherForPicker.sessionId);
                    }

                    await fsWriteFile(join(entry.path, "feature.txt"), "Delivered implementation\n");
                    await git(entry.path, ["add", "."]);
                    await git(entry.path, ["commit", "-m", "Seal implementation"]);
                    const commit = await git(entry.path, ["rev-parse", "HEAD"]);
                    let attempt = await openPublication(root).attempt(entry.id).start({
                        planName: "delivery",
                        targetBranch: "main",
                        executionBranch: entry.branch,
                        executionCwd: entry.path,
                        validatedCommit: commit,
                        targetHeadAtSeal: primaryHead,
                    });
                    attempt = await openPublication(root)
                        .resume(attempt)
                        .advance("artifacts_committed", {
                            artifactCommit: commit,
                            planPaths: ["docs/plans/delivery.md"],
                        });
                    await publishExecutionWorktreeIsolated({
                        projectRoot: root,
                        executionCwd: entry.path,
                        executionBranch: entry.branch,
                        targetBranch: "main",
                        planName: "delivery",
                        sealedExecutionCommit: commit,
                        allowedPlanPaths: ["docs/plans/delivery.md"],
                        publicationRoot: attempt.publicationRoot,
                        onIntegrated: async (evidence) => {
                            attempt = await openPublication(root)
                                .resume(attempt)
                                .advance("target_integrated", evidence);
                        },
                        onPublished: async (evidence) => {
                            attempt = await openPublication(root).resume(attempt).advance("target_published", evidence);
                        },
                    });
                    attempt = await openPublication(root).resume(attempt).reconcile();
                    const cleanup = await openPublication(root).resume(attempt).cleanup();
                    assert(cleanup.complete);
                    assertEquals(await fsStat(origin).catch(() => null), null);
                    assertEquals(await git(root, ["rev-parse", "HEAD"]), primaryHead);
                    assertEquals((await checkoutPlanDocuments.open(root).load("delivery"))?.attrs.status, "verified");

                    const prompts = join(root, ".wld", "prompts");
                    await fsMkdir(prompts, { recursive: true });
                    await fsWriteFile(
                        join(prompts, "after-delivery.md"),
                        "---\nagent: engineer\n---\nSummarize the published change",
                    );
                    handle = await fixture.restartRuntime(handle, "after-publication");
                    const startup = await resolveSessionContinuation(launcherRoot, fixture.session.runwieldSessionId);
                    assert(startup?.kind === "available");
                    assertEquals(startup.resumeCwd, root);
                    const freshRuntime = createInteractiveSessionRuntime({ sessionStore: handle.store });
                    try {
                        const resumed = await freshRuntime.resumeSession({
                            cwd: launcherRoot,
                            sessionId: fixture.session.runwieldSessionId,
                        });
                        assertEquals(resumed.cwd, root);
                    } finally {
                        await freshRuntime.closeAllSessionsWhenIdle();
                    }
                    const listed = await handle.runtime.listCatalogedSessionCommands(
                        fixture.project.projectId,
                        fixture.session.runwieldSessionId,
                    );
                    assertEquals(
                        listed.templates.find(({ name }) => name === "after-delivery")?.description,
                        "Summarize the published change",
                    );
                    await handle.runtime.synchronizeManagedSession(handle.adoptedSessionId);
                    assertEquals(
                        await fsRealpath(handle.runtime.getSessionSnapshot(handle.adoptedSessionId)!.cwd),
                        await fsRealpath(root),
                    );
                    let modelInput = "";
                    setModelResponseFactory((context) => {
                        modelInput = JSON.stringify(context.messages);
                        return fauxAssistantMessage(fauxText("The delivered Session remains usable."));
                    });
                    const followup = await handle.runtime.promptUserTurn(handle.adoptedSessionId, {
                        initialRequest: "/after-delivery Explain the delivered change.",
                    });
                    assertStringIncludes(modelInput, "Summarize the published change");
                    assertStringIncludes(modelInput, "Explain the delivered change.");
                    assertEquals(followup.ok, true);
                    assertEquals(
                        await fsRealpath(handle.runtime.getSessionSnapshot(handle.adoptedSessionId)!.cwd),
                        await fsRealpath(root),
                    );
                    assertEquals(
                        await fsStat(origin).catch(() => null),
                        null,
                        "Resume must not recreate the removed checkout.",
                    );
                    const segment = handle.store.getCurrentSessionSegment(fixture.session.runwieldSessionId);
                    assert(segment);
                    assertEquals(segment.transcriptCwd, kind === "planning" ? root : transcriptCwd);
                    const header = JSON.parse((await fsReadFile(segment.transcriptPath, "utf8")).split("\n")[0]);
                    assertEquals(header.cwd, segment.transcriptCwd);
                    const published = await git(remote, ["rev-parse", "refs/heads/main"]);
                    await git(remote, ["update-ref", "refs/heads/main", primaryHead, published]);
                    assertEquals(await resolveSessionContinuation(launcherRoot, fixture.session.runwieldSessionId), {
                        kind: "checkout_unavailable",
                    });
                    await assertRejects(
                        () =>
                            handle.runtime.listCatalogedSessionCommands(
                                fixture.project.projectId,
                                fixture.session.runwieldSessionId,
                            ),
                        Error,
                        "The Session checkout no longer belongs to this Project.",
                    );
                    await git(remote, ["update-ref", "refs/heads/main", published, primaryHead]);
                    await fsMkdir(origin, { recursive: true });
                    await git(origin, ["init", "-b", "foreign"]);
                    await assertRejects(
                        () =>
                            handle.runtime.listCatalogedSessionCommands(
                                fixture.project.projectId,
                                fixture.session.runwieldSessionId,
                            ),
                        Error,
                        "The Session checkout no longer belongs to this Project.",
                    );
                    await fsRm(origin, { recursive: true });

                    if (legacy) {
                        // The valid receipt is last. Selecting only the newest association would wrongly release.
                        for (const associationPlanId of ["22222222-2222-4222-8222-222222222222", planId]) {
                            const association = await handle.runtime.recordPlanAssociation(handle.adoptedSessionId, {
                                planId: associationPlanId,
                                planName: "delivery",
                                purpose: "execution",
                            });
                            assertEquals(association.ok, true);
                            assert(
                                "committedGeneration" in association &&
                                    typeof association.committedGeneration === "number",
                            );
                        }
                        await assertRejects(
                            () =>
                                handle.runtime.listCatalogedSessionCommands(
                                    fixture.project.projectId,
                                    fixture.session.runwieldSessionId,
                                ),
                            Error,
                            "The Session checkout no longer belongs to this Project.",
                        );
                        assertEquals(
                            await resolveSessionContinuation(launcherRoot, fixture.session.runwieldSessionId),
                            {
                                kind: "checkout_unavailable",
                            },
                        );
                    }
                });
            } finally {
                await handle.close();
                await fixture.cleanup();
                await fsRm(source, { recursive: true });
                await fsRm(temporary, { recursive: true });
            }
        });
    });
}

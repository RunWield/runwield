import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../testing/retained-plan-fixture.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "../../testing/assertions.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../../cmd/testing/runtime-command-fixture.ts";

import { makeManagedSessionFixture } from "../../testing/managed-session-fixture.ts";
import { defineGitFixture, git } from "../git-test-fixture.ts";
import { publishExecutionWorktreeIsolated } from "../isolated-publication.ts";
import { createTestWorktreeAttempt } from "../worktree-test-helpers.ts";
import { openPublication } from "@runwield/workflow/publication-runtime";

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
    { kind: "semantic_repair", legacy: true },
    { kind: "planning", legacy: true },
    { kind: "planning", legacy: false },
] as const) {
    test(`published Session restart uses the primary after removing its checkout (${kind}, ${legacy ? "legacy" : "current"} marker)`, async () => {
        await withRuntimeCommandFixture("published-session-restart-", async ({ homeDir, setModelResponseFactory }) => {
            const root = await repository.checkout();
            const temporary = await fsMkdtemp(join(tmpdir(), "published-session-worktree-"));
            const fixture = await makeManagedSessionFixture({ home: homeDir, projectRoot: root });
            let handle = fixture.openRuntime("test", "before-publication");
            try {
                await withRetainedPlanFixture(root, async () => {
                    const remote = join(temporary, "remote.git");
                    await git(root, ["init", "--bare", "--initial-branch=main", remote]);
                    await git(root, ["remote", "add", "origin", remote]);
                    await git(root, ["push", "-u", "origin", "main"]);
                    const primaryHead = await git(root, ["rev-parse", "HEAD"]);
                    const entry = await createTestWorktreeAttempt({
                        projectRoot: root,
                        worktreeRoot: temporary,
                        planName: "delivery",
                        planId,
                    });
                    const origin = await fsRealpath(entry.path);
                    if (kind === "semantic_repair") {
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
                    if (kind === "semantic_repair")
                        await handle.runtime.clearActiveExecutionWorkflow(handle.adoptedSessionId);
                    handle = await fixture.restartRuntime(handle, "pending-publication");
                    await handle.runtime.synchronizeManagedSession(handle.adoptedSessionId);
                    const transcriptCwd = kind === "semantic_repair" ? origin : await fsRealpath(root);
                    assertEquals(
                        await fsRealpath(handle.runtime.getSessionSnapshot(handle.adoptedSessionId)!.cwd),
                        transcriptCwd,
                    );

                    const promptsInWorktree = join(origin, ".wld", "prompts");
                    await fsMkdir(promptsInWorktree, { recursive: true });
                    await fsWriteFile(join(promptsInWorktree, "original.md"), "Read from the original worktree");
                    const commands = await handle.runtime.listCatalogedSessionCommands(
                        fixture.project.projectId,
                        fixture.session.runwieldSessionId,
                    );
                    assertEquals(
                        commands.templates.find(({ name }) => name === "original")?.description,
                        "Read from the original worktree",
                    );

                    const moved = join(temporary, "original-checkout");
                    await git(root, ["worktree", "move", origin, moved]);
                    await git(moved, ["checkout", "--detach"]);
                    await git(root, ["worktree", "add", origin, entry.branch]);
                    try {
                        await assertRejects(
                            () =>
                                handle.runtime.listCatalogedSessionCommands(
                                    fixture.project.projectId,
                                    fixture.session.runwieldSessionId,
                                ),
                            Error,
                            "The Session checkout no longer belongs to this Project.",
                        );
                        await assertRejects(
                            () =>
                                handle.runtime.promptUserTurn(handle.adoptedSessionId, {
                                    initialRequest: "/replacement-prompt This checkout must not receive a turn.",
                                }),
                            Error,
                            "The Session checkout no longer belongs to this Project.",
                        );
                    } finally {
                        await git(root, ["worktree", "remove", origin]);
                        await git(moved, ["checkout", entry.branch]);
                        await git(root, ["worktree", "move", moved, origin]);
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
                    }
                });
            } finally {
                await handle.close();
                await fixture.cleanup();
                await fsRm(root, { recursive: true });
                await fsRm(temporary, { recursive: true });
            }
        });
    });
}

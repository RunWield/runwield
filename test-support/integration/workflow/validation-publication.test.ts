import { ok } from "node:assert/strict";
import { openNativeWorkRecordRecording } from "@runwield/session-runtime/host/work-records";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { recordPlanEvent, seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

import { listWorkRecords } from "@runwield/plans/work-record-store";
import { stageValidationPassedInExecutionWorktree } from "@runwield/plans/checkout-lifecycle-events";

import { publishExecutionWorktreeIsolated } from "@runwield/workflow/isolated-publication";
import type { PublicationAttempt } from "@runwield/workflow/publication";
import { openPublication } from "@runwield/workflow/publication-runtime";
import { createTestWorktreeAttempt, git, makeRepo } from "../../../src/shared/worktree-test-helpers.ts";
import { checkpointExecutionWorktree, removeWorktreeGitArtifacts } from "@runwield/project-runtime/test-fixtures";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import type { RuntimeSystemStatusEvent, SessionRuntimeEvent } from "@runwield/session-runtime/events";
import { createValidationSessionPort } from "@runwield/session-runtime/host/validation";
import { createValidationProgress } from "@runwield/workflow/state";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { createWorkRecordMnemotecaFixture } from "../../../src/shared/work-records/test-fixtures/mnemoteca-port.ts";
import { buildVerifiedResult } from "@runwield/workflow/validation-publication";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { PlanLockTimeoutError } from "@runwield/plans/store-errors";

import { validationRecovery, type GitPublicationErrorKind } from "@runwield/workflow/validation-recovery";
import {
    annotatePublicationStage,
    normalizePublicationFailure,
    publicationFailureNeedsUserAction,
} from "@runwield/workflow/validation-merge-repair";
import { buildValidationUserMessage } from "@runwield/workflow/decisions";

function decidePublicationFailure(kind: GitPublicationErrorKind) {
    return validationRecovery.decide({
        failure: validationRecovery.classify({
            source: "git_publication",
            kind,
            operation: "publication",
            message: `${kind} during publication`,
        }),
        attempt: 1,
        correctionAttempt: 1,
        nextPhase: "delivery",
        policy: { enabled: true, maxRetries: 3, baseDelayMs: 2_000, maxDelayMs: 60_000 },
        randomUnit: 0,
    });
}

test("publication dispatches merge repair only for a content conflict", () => {
    const cases: Array<{ kind: GitPublicationErrorKind; action: "retry" | "correct" | "pause" | "halt" }> = [
        { kind: "target_reference_race", action: "retry" },
        { kind: "remote_unavailable", action: "retry" },
        { kind: "content_conflict", action: "correct" },
        { kind: "primary_checkout_dirty", action: "pause" },
        { kind: "post_publication_bookkeeping", action: "pause" },
        { kind: "permission_denied", action: "halt" },
        { kind: "policy_violation", action: "halt" },
    ];

    for (const scenario of cases) {
        const decision = decidePublicationFailure(scenario.kind);
        assertEquals(decision.action, scenario.action, scenario.kind);
    }
});

test("permission and branch-policy failures halt publication", () => {
    const permissionDenied = decidePublicationFailure("permission_denied");
    assertEquals(permissionDenied.action, "halt");
    assertEquals(permissionDenied.result.kind, "terminal");

    const policyViolation = decidePublicationFailure("policy_violation");
    assertEquals(policyViolation.action, "halt");
    assertEquals(policyViolation.result.kind, "terminal");
});

test("publication maps local merge conflicts to correction and protected-branch rejection to fatal", () => {
    assertEquals(validationRecovery.publicationFailureKind("local_publication_conflict"), "content_conflict");
    assertEquals(
        decidePublicationFailure(validationRecovery.publicationFailureKind("local_publication_conflict")).action,
        "correct",
    );

    assertEquals(validationRecovery.publicationFailureKind("policy_violation"), "policy_violation");
    assertEquals(
        decidePublicationFailure(validationRecovery.publicationFailureKind("policy_violation")).action,
        "halt",
    );
});

test("publication offers Retry only when the user can change the outcome", () => {
    assertEquals(
        publicationFailureNeedsUserAction(normalizePublicationFailure(new Error("internal publication failure"))),
        false,
    );
    assertEquals(
        publicationFailureNeedsUserAction(
            normalizePublicationFailure(
                Object.assign(new Error("conflict"), { mergeFailureKind: "isolated_publication_conflict" }),
            ),
        ),
        true,
    );
    assertEquals(
        publicationFailureNeedsUserAction(
            normalizePublicationFailure(
                Object.assign(new Error("push failed"), { mergeFailureKind: "publication_push_failed" }),
            ),
        ),
        true,
    );
});

test("publication failures retain the stage that actually failed", () => {
    const error = annotatePublicationStage(new Error("pre-commit hook failed"), "candidate_checkpoint");
    const failure = normalizePublicationFailure(error);
    assertEquals(failure.reason, "pre-commit hook failed");
    assertEquals(failure.publicationStage, "candidate_checkpoint");
});

test("a checkpoint failure does not claim the saved publication copy is incomplete", () => {
    const message = buildValidationUserMessage({
        kind: "publication_blocked",
        planName: "demo",
        stage: "candidate_checkpoint",
    });
    assertEquals(message.includes("saved copy"), false);
    assertEquals(message.includes("Update RunWield"), false);
    assertEquals(message.includes("Git could not save the final validation files"), true);
});

test("publication explains a busy Plan operation without prescribing a failed reload", () => {
    const failure = normalizePublicationFailure(
        annotatePublicationStage(new PlanLockTimeoutError("/private/project/catalog.lock"), "lifecycle_staging"),
    );
    const message = buildValidationUserMessage({
        kind: "publication_blocked",
        planName: "demo",
        stage: failure.publicationStage || "git_publication",
        blockedByPlanLock: failure.blockedByPlanLock,
    });
    assertEquals(message.includes("another RunWield operation"), true);
    assertEquals(message.includes("review decision are saved"), true);
    assertEquals(message.includes("Let that operation finish, then retry publication"), true);
    assertEquals(message.includes("/private/project"), false);
    assertEquals(message.includes("Load this Plan and run validation again"), false);
});

for (const primaryCopy of ["stale", "missing"] as const) {
    for (const remote of [false, true]) {
        if (!remote && primaryCopy === "missing") continue;
        for (const epic of [false, true]) {
            test(`verified ${epic ? "Epic child" : "standalone"} completion retains preflight recording failure after ${remote ? "remote" : "local"} delivery (${primaryCopy} primary)`, async () => {
                await withRuntimeCommandFixture(
                    "record-completion-",
                    async ({ projectRoot: fixtureRoot, setModelMessages }) => {
                        const projectRoot = remote ? await makeRepo() : fixtureRoot;
                        // These cases retain Git publication copies from an unfinished pre-cutover owner.
                        return await withRetainedPlanFixture(projectRoot, async () => {
                            const planName = epic ? "epic/01-child" : "completed";
                            const ownerName = epic ? "epic" : planName;
                            const planPath = `docs/plans/${planName}.md`;
                            if (epic) {
                                await seedPlan(projectRoot, ownerName, "# Epic\n", {
                                    planId: "parent-plan",
                                    classification: "PROJECT",
                                    status: "ready_for_work",
                                });
                            }
                            if (remote) {
                                await seedPlan(projectRoot, planName, "# Completed\n", {
                                    planId: "completed-plan",
                                    classification: "PLANNED_CHANGE",
                                    status: "implemented",
                                    ...(epic ? { parentPlan: ownerName, order: 1 } : {}),
                                });
                                await git(projectRoot, ["add", ".gitignore", "docs/plans"]);
                                await git(projectRoot, ["commit", "-m", "Save source Plan"]);
                            }
                            const worktreeRoot = remote
                                ? await fsMkdtemp(join(tmpdir(), "record-outcome-worktree-"))
                                : undefined;
                            const worktree = worktreeRoot
                                ? await createTestWorktreeAttempt({
                                      projectRoot,
                                      planName,
                                      planId: "completed-plan",
                                      worktreeRoot,
                                  })
                                : undefined;
                            const remoteRoot = remote
                                ? await fsMkdtemp(join(tmpdir(), "record-outcome-remote-"))
                                : undefined;
                            const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd: projectRoot });
                            const events: RuntimeSystemStatusEvent[] = [];
                            hostedSession.setEventSink((event: SessionRuntimeEvent) => {
                                if (event.type === "system_status") events.push(event);
                            });
                            const session = createValidationSessionPort(hostedSession);
                            try {
                                const sourceRoot = worktree?.path || projectRoot;
                                const existing = await checkoutPlanDocuments.open(sourceRoot).load(planName);
                                await seedPlan(
                                    sourceRoot,
                                    planName,
                                    "# Completed\n",
                                    {
                                        planId: "completed-plan",
                                        classification: "PLANNED_CHANGE",
                                        status: worktree || epic ? "reviewed" : "verified",
                                        ...(epic ? { parentPlan: ownerName, order: 1 } : {}),
                                    },
                                    { expectedRevision: existing?.revision },
                                );
                                let planPaths = [planPath];
                                if (worktree) {
                                    const staged = await stageValidationPassedInExecutionWorktree({
                                        projectRoot,
                                        executionCwd: sourceRoot,
                                        planName,
                                        details: {
                                            executionMode: "worktree",
                                            deliveryEvidence: {
                                                version: 1,
                                                mode: "worktree_merge",
                                                executionCommit: await git(sourceRoot, ["rev-parse", "HEAD"]),
                                                targetBranch: "main",
                                                targetHeadBeforeMerge: await git(projectRoot, ["rev-parse", "HEAD"]),
                                            },
                                        },
                                    });
                                    planPaths = staged.planPaths;
                                } else if (epic) {
                                    await recordPlanEvent({
                                        cwd: sourceRoot,
                                        planName,
                                        event: "validation_passed",
                                        currentStatus: "reviewed",
                                        details: {
                                            executionMode: "non_git_in_place",
                                            deliveryEvidence: {
                                                version: 1,
                                                mode: "non_git_in_place",
                                                workRecordSource: await checkoutWorkRecords.bindRetainedInPlaceSource(
                                                    sourceRoot,
                                                    planName,
                                                ),
                                            },
                                        },
                                    });
                                }
                                if (epic) {
                                    assertEquals(
                                        (await checkoutPlanDocuments.open(sourceRoot).load(ownerName))?.attrs
                                            .epicCompletionMode,
                                        "done_enough",
                                    );
                                    assertEquals(
                                        (await checkoutPlanDocuments.open(sourceRoot).load(planName))?.attrs.workRecord,
                                        undefined,
                                    );
                                }
                                await fsMkdir(`${sourceRoot}/docs/work-records`, { recursive: true });
                                const invalidRecord = "# Existing invalid record without front matter\n";
                                await fsWriteFile(`${sourceRoot}/docs/work-records/invalid.md`, invalidRecord);
                                const recording = await openNativeWorkRecordRecording(
                                    sourceRoot,
                                    createWorkRecordMnemotecaFixture(),
                                ).automatic(planName, worktree ? "prepare_publication" : "completion");
                                ok(recording.status === "failed", JSON.stringify(recording));
                                assertStringIncludes(recording.error || "", "invalid.md");
                                assertEquals(recording.targetPlanName, ownerName);
                                const saved = await checkoutPlanDocuments.open(sourceRoot).load(ownerName);
                                assertEquals(saved?.attrs.status, worktree ? "reviewed" : "verified");
                                assertEquals(saved?.attrs.workRecord?.status, "failed");
                                assertStringIncludes(saved?.attrs.workRecord?.error || "", "invalid.md");
                                assertEquals(
                                    await fsReadFile(`${sourceRoot}/docs/work-records/invalid.md`, "utf8"),
                                    invalidRecord,
                                );
                                let publication: PublicationAttempt | undefined;
                                if (worktree && remoteRoot) {
                                    const delivery = openPublication(projectRoot);
                                    const sealed = await delivery.attempt(worktree.id).start({
                                        planName,
                                        targetBranch: "main",
                                        executionBranch: worktree.branch,
                                        executionCwd: worktree.path,
                                        validatedCommit: await git(worktree.path, ["rev-parse", "HEAD"]),
                                        targetHeadAtSeal: await git(projectRoot, ["rev-parse", "HEAD"]),
                                    });
                                    const { executionCommit } = await checkpointExecutionWorktree({
                                        worktreePath: worktree.path,
                                        branch: worktree.branch,
                                        planName,
                                        mergeTargetRef: sealed.targetHeadAtSeal,
                                        publicationAttemptId: sealed.attemptId,
                                        publicationPlanPaths: planPaths,
                                    });
                                    let attempt = await delivery.resume(sealed).advance("artifacts_committed", {
                                        artifactCommit: executionCommit,
                                        planPaths,
                                    });
                                    await git(remoteRoot, ["init", "--bare"]);
                                    await git(projectRoot, ["remote", "add", "origin", remoteRoot]);
                                    await git(projectRoot, ["push", "-u", "origin", "main"]);
                                    const delivered = await publishExecutionWorktreeIsolated({
                                        projectRoot,
                                        executionCwd: worktree.path,
                                        executionBranch: worktree.branch,
                                        targetBranch: "main",
                                        planName,
                                        sealedExecutionCommit: executionCommit,
                                        allowedPlanPaths: planPaths,
                                        publicationRoot: attempt.publicationRoot,
                                        onIntegrated: async (evidence) => {
                                            attempt = await delivery
                                                .resume(attempt)
                                                .advance("target_integrated", evidence);
                                        },
                                        onPublished: async (evidence) => {
                                            attempt = await delivery
                                                .resume(attempt)
                                                .advance("target_published", evidence);
                                        },
                                    });
                                    assert(delivered.publicationMode === "remote");
                                    publication = await delivery.resume(attempt).verify();
                                    assertEquals(
                                        await git(remoteRoot, ["rev-parse", "main"]),
                                        delivered.publicationCommit,
                                    );
                                    assertStringIncludes(
                                        await git(remoteRoot, ["show", `main:docs/plans/${ownerName}.md`]),
                                        "invalid.md",
                                    );
                                    await removeWorktreeGitArtifacts({ projectRoot, path: worktree.path, force: true });
                                    assertEquals(await delivery.resume(sealed).retainFailedWorkRecord(), true);
                                    const ownerId = epic ? "parent-plan" : "completed-plan";
                                    assertEquals(
                                        await git(projectRoot, [
                                            "rev-parse",
                                            `refs/runwield/record-sources/${ownerId}`,
                                        ]),
                                        executionCommit,
                                    );
                                    assertEquals(
                                        (await checkoutPlanDocuments.open(projectRoot).load(ownerName))?.attrs
                                            .workRecord,
                                        undefined,
                                    );
                                }
                                session.setCurrentProgress(
                                    createValidationProgress({ kind: "workflow", stage: "merge" }),
                                );
                                const result = await buildVerifiedResult(
                                    {
                                        planName,
                                        planContent: "# Completed",
                                        triageMeta: { classification: "PLANNED_CHANGE", status: "verified" },
                                        session,
                                        git: createGitPort(),
                                        localCI: {
                                            run: () => {
                                                throw new Error("Completion must not rerun CI");
                                            },
                                        },
                                        workRecordMnemotecaPort: createWorkRecordMnemotecaFixture(),
                                    },
                                    projectRoot,
                                    undefined,
                                    "main",
                                    publication,
                                );
                                assertEquals(result.kind, "verified");
                                const final = events.at(-1);
                                assertEquals(final?.level, "warning");
                                assertEquals(final?.validationProgress?.outcome, "verified");
                                assertEquals(final?.validationProgress?.checks.merge, "passed");
                                assertEquals(final?.validationProgress?.workRecordFailed, true);
                                assertStringIncludes(final?.message || "", "Work Record failed");
                                assertStringIncludes(
                                    final?.message || "",
                                    epic ? "run wld wr retry epic/01-child." : "run wld wr retry completed.",
                                );
                                assertEquals(final?.validationProgress?.workRecordPlanName, planName);
                                if (remote && remoteRoot) {
                                    const primaryHead = await git(projectRoot, ["rev-parse", "HEAD"]);
                                    const remoteHead = await git(remoteRoot, ["rev-parse", "main"]);
                                    const originalBody = (await checkoutPlanDocuments.open(projectRoot).load(ownerName))
                                        ?.body;
                                    if (primaryCopy === "missing") {
                                        await fsRm(`${projectRoot}/docs/plans/${planName}.md`);
                                        if (epic) await fsRm(`${projectRoot}/docs/plans/${ownerName}.md`);
                                    }
                                    setModelMessages([
                                        fauxAssistantMessage(
                                            fauxToolCall("work_record_completed", {
                                                title: "Recovered delivered record",
                                                summary: "Recorded only the delivered work.",
                                            }),
                                        ),
                                    ]);
                                    const retried = await openNativeWorkRecordRecording(
                                        projectRoot,
                                        createWorkRecordMnemotecaFixture(),
                                    ).retry(planName);
                                    ok(retried.status === "generated", retried.message);
                                    assertEquals((await listWorkRecords(projectRoot)).length, 1);
                                    if (primaryCopy === "stale") {
                                        assertEquals(
                                            (await checkoutPlanDocuments.open(projectRoot).load(ownerName))?.body,
                                            originalBody,
                                        );
                                    } else {
                                        assertEquals(
                                            (await checkoutPlanDocuments.open(projectRoot).load(ownerName))?.attrs
                                                .planId,
                                            epic ? "parent-plan" : "completed-plan",
                                        );
                                    }
                                    assertEquals(await git(projectRoot, ["rev-parse", "HEAD"]), primaryHead);
                                    assertEquals(await git(remoteRoot, ["rev-parse", "main"]), remoteHead);
                                    const again = await openNativeWorkRecordRecording(
                                        projectRoot,
                                        createWorkRecordMnemotecaFixture(),
                                    ).retry(planName);
                                    ok(again.status === "skipped", again.message);
                                    assertEquals(again.reason, "existing_backlink");
                                    assertEquals(again.recordId, retried.recordId);
                                    assertEquals(
                                        (await listWorkRecords(projectRoot)).map(({ attrs }) => attrs.recordId),
                                        [retried.recordId],
                                    );
                                }
                            } finally {
                                hostedSession.dispose();
                                if (remote) await fsRm(projectRoot, { recursive: true });
                                if (worktreeRoot) await fsRm(worktreeRoot, { recursive: true });
                                if (remoteRoot) await fsRm(remoteRoot, { recursive: true });
                            }
                        });
                    },
                );
            });
        }
    }
}

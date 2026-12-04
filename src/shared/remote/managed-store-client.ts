import { samePackagePublicationReference } from "@runwield/plans/publication-copies";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { workRecordCollections } from "@runwield/plans/project-store-collections";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { authorCheckoutPlan } from "@runwield/plans/project-plan-authoring";
import { StalePlanWriteError } from "@runwield/plans/store";
import { ProjectStorePreconditionError } from "@runwield/plans/store-errors";
import { ProjectStoreRequestRefusedError } from "@runwield/plans/project-store-wire";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
/** Separate execution process exercising production bootstrap and the public Plan owner. */
import { projects } from "@runwield/projects";
import { plans, type PlanId } from "@runwield/plans";
import type { ProjectWorkflows } from "@runwield/workflow";
import { openHostProjectWorkflows } from "@runwield/workflow/project-host";
import { checkoutExecutionDocuments } from "@runwield/plans/checkout-execution-documents";
import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { stdinStream } from "../../testing/stdin-stream.ts";
import { processLines } from "./remote-runtime-lines.ts";
import { activateRemoteProjectOwner } from "./managed-project-owner.ts";
import type { RemoteInteractiveConfig } from "./entry.ts";
async function observeManagedStore<Result>(read: () => Promise<Result>) {
    const fetchOwner = globalThis.fetch;
    const commands: string[] = [];
    const routes: string[] = [];
    globalThis.fetch = Object.assign(
        (request: Parameters<typeof fetchOwner>[0], init?: Parameters<typeof fetchOwner>[1]) => {
            if (request instanceof URL && request.pathname.startsWith("/project-store")) routes.push(request.pathname);
            if (request instanceof URL && request.pathname === "/project-store" && typeof init?.body === "string") {
                const message: { command: { kind: string } } = JSON.parse(init.body);
                commands.push(message.command.kind);
            }
            return fetchOwner(request, init);
        },
        { preconnect: fetchOwner.preconnect },
    );
    try {
        return { result: await read(), commands, routes };
    } finally {
        globalThis.fetch = fetchOwner;
    }
}

async function assertManagedBatchActivity(
    project: ProjectWorkflows,
    activePlanId: PlanId,
    idlePlanId: PlanId,
    activeAttemptId: string,
    cwd: string,
) {
    const {
        result: activity,
        routes,
        commands,
    } = await observeManagedStore(() => project.readActivity([idlePlanId, activePlanId]));
    equal(activity.get(activePlanId)?.attemptId, activeAttemptId);
    equal(activity.get(activePlanId)?.status, "active");
    equal(activity.has(idlePlanId), false);
    deepEqual(routes, ["/project-store"]);
    deepEqual(commands, ["read-workflow-attempts"]);
    const { readFile, writeFile } = await import("node:fs/promises");
    const { getWorktreeRegistryPath } = await import("@runwield/project-runtime/test-fixtures");
    const path = getWorktreeRegistryPath(cwd);
    const original = await readFile(path, "utf8");
    const registry: { version: number; entries: WorktreeRegistryEntry[] } = JSON.parse(original);
    const active = registry.entries.find((entry) => entry.id === activeAttemptId);
    ok(active);
    const absent = plans.identity.parse("absent-activity-plan");
    ok(absent);
    try {
        const orphanedAttempt = { ...active, id: "orphaned-idle-attempt-1", planId: idlePlanId };
        registry.entries.push(orphanedAttempt);
        await writeFile(path, JSON.stringify(registry));
        equal((await project.readActivity([idlePlanId])).size, 0);
        registry.entries.push({ ...orphanedAttempt, id: "orphaned-idle-attempt-2" });
        await writeFile(path, JSON.stringify(registry));
        equal((await project.readActivity([absent])).size, 0);
        await rejects(project.readActivity([idlePlanId]), /more than one unfinished worktree attempt/);
    } finally {
        await writeFile(path, original);
    }
}
async function executeManagedFixture() {
    const lines = processLines(stdinStream());
    const input: Pick<RemoteInteractiveConfig, "cwd" | "resources" | "connection"> & {
        copyDocuments: boolean;
        recordParent: boolean;
        remoteTarget: boolean;
        revalidateCandidate?: boolean;
        historicalRetainedPolicy?: "automatic" | "explicit";
        collaborationUrl: string;
        preparationOperationId: string;
    } = JSON.parse((await lines.read()).value || "{}");
    await lines.cancel();
    const { getHomeDir } = await import("../../constants.ts");
    const { getRunWieldRuntimeDir } = await import("@runwield/project-runtime/legacy-paths");
    const { mkdir: seedDirectory, writeFile: seedFile, rename: moveSeed } = await import("node:fs/promises");
    const { join: seedPath } = await import("node:path");
    const { readFile: readFixtureSettings, rm: removeFixtureSettings } = await import("node:fs/promises");
    const historicalSettingsPath = seedPath(input.cwd, ".wld", "settings.json");
    const originalHistoricalSettings = input.historicalRetainedPolicy
        ? await readFixtureSettings(historicalSettingsPath).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
              return undefined;
          })
        : undefined;
    async function restoreHistoricalSettings() {
        if (!input.historicalRetainedPolicy) return;
        if (originalHistoricalSettings) await seedFile(historicalSettingsPath, originalHistoricalSettings);
        else await removeFixtureSettings(historicalSettingsPath, { force: true });
    }
    const { withRetainedPlanFixture } = await import("../testing/retained-plan-fixture.ts");
    const { createTestWorktreeAttempt, git: fixtureGit } = await import("../worktree-test-helpers.ts");
    if (input.historicalRetainedPolicy) {
        const gitDirectory = await fixtureGit(input.cwd, ["rev-parse", "--absolute-git-dir"]);
        const excludes = seedPath(gitDirectory, "info", "exclude");
        const existing = await readFixtureSettings(excludes, "utf8");
        await seedFile(excludes, `${existing}\n.wld/settings.json\n`);
    }
    const { seedPlanController, planFixtureControllerPath } = await import("../testing/plan-state-fixture.ts");
    const { resolveProjectRuntimeLayout: seedLayout } = await import("@runwield/project-runtime/layout");
    const retainedPlanId = crypto.randomUUID();
    const retainedParentId = crypto.randomUUID();
    const abandonedPlanId = crypto.randomUUID();
    await seedDirectory(seedPath(input.cwd, "docs", "plans"), { recursive: true });
    if (input.recordParent)
        await seedFile(
            seedPath(input.cwd, "docs", "plans", "retained-parent.md"),
            `---\nplanId: "${retainedParentId}"\nclassification: "PROJECT"\ntype: "epic"\nstatus: "user_verified"\nuserVerificationNote: "Accepted original parent."\n---\n# Retained parent\n`,
        );
    await seedFile(
        seedPath(input.cwd, "docs", "plans", "retained.md"),
        `---\nplanId: "${retainedPlanId}"\nclassification: "PLANNED_CHANGE"\n${input.recordParent ? 'parentPlan: "retained-parent"\n' : ""}status: "in_progress"\nexecutionMode: "worktree"\n---\n# Retained execution\n`,
    );
    await seedFile(
        seedPath(input.cwd, "docs/plans/abandoned-original.md"),
        `---\nplanId: "${abandonedPlanId}"\nclassification: "PLANNED_CHANGE"\nstatus: "in_progress"\nexecutionMode: "worktree"\n---\n# Original abandonment\n`,
    );
    await fixtureGit(input.cwd, ["add", "docs/plans"]);
    await fixtureGit(input.cwd, ["commit", "-m", "Retained execution fixture"]);
    if (!input.resources.personalOwner) throw new Error("Fixture requires its managed personal owner.");
    const seededAttempts = await projects.launch.withContext(
        { executionAccountHome: getHomeDir(), personalOwner: input.resources.personalOwner },
        () =>
            withRetainedPlanFixture(input.cwd, async () => {
                const attempt = await createTestWorktreeAttempt({
                    projectRoot: input.cwd,
                    planName: "retained",
                    planId: retainedPlanId,
                    attemptId: crypto.randomUUID(),
                });
                await seedPlanController(
                    input.cwd,
                    { planName: "retained", planId: retainedPlanId },
                    { documentWorktreeId: attempt.id, executionReport: "Retained implementation checkpoint." },
                );
                const abandoned = await createTestWorktreeAttempt({
                    projectRoot: input.cwd,
                    planName: "abandoned-original",
                    planId: abandonedPlanId,
                    attemptId: crypto.randomUUID(),
                });
                await seedPlanController(
                    input.cwd,
                    { planName: "abandoned-original", planId: abandonedPlanId },
                    { documentWorktreeId: abandoned.id },
                );
                if (input.recordParent) {
                    const parentAttempt = await createTestWorktreeAttempt({
                        projectRoot: input.cwd,
                        planName: "retained-parent",
                        planId: retainedParentId,
                        attemptId: crypto.randomUUID(),
                    });
                    await seedPlanController(
                        input.cwd,
                        { planName: "retained-parent", planId: retainedParentId },
                        { documentWorktreeId: parentAttempt.id, executionReport: "Original parent controller." },
                    );
                }
                const controllerPath = planFixtureControllerPath(input.cwd, {
                    planName: "retained",
                    planId: retainedPlanId,
                });
                const registryPath = seedLayout(input.cwd).primary.worktreeRegistryPath;
                const runtime = seedPath(getRunWieldRuntimeDir(input.cwd), "internal");
                await seedDirectory(seedPath(runtime, "controller", "plans"), { recursive: true });
                await moveSeed(controllerPath, seedPath(runtime, "controller", "plans", `${retainedPlanId}.json`));
                for (const [planName, planId] of [
                    ["abandoned-original", abandonedPlanId],
                    ...(input.recordParent ? [["retained-parent", retainedParentId]] : []),
                ]) {
                    await moveSeed(
                        planFixtureControllerPath(input.cwd, { planName, planId }),
                        seedPath(runtime, "controller/plans", `${planId}.json`),
                    );
                }
                await moveSeed(registryPath, seedPath(runtime, "worktrees.json"));
                return { retained: attempt, abandoned };
            }),
    );
    const retainedAttempt = seededAttempts.retained;
    const clear = await activateRemoteProjectOwner(input);
    try {
        const { openPlanStoreForCheckout, reservePlanExecution, readPlanResource, savePlanDocument, savePlanProse } =
            await import("../../plan-store/index.ts");
        const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
        const { recordPlanEvent } = await import("../testing/plan-state-fixture.ts");
        const before = await checkoutPlanDocuments.open(input.cwd).list();
        if (before.length) throw new Error("Passive catalog must remain empty before authoring.");
        const canonicalStore = openPlanStoreForCheckout(input.cwd);
        ok(canonicalStore);

        const savedRetainedAccess: import("@runwield/plans/checkout-access").PlanAccess = JSON.parse(
            JSON.stringify(
                await checkoutPlanAccess.withWorkflow(input.cwd, "retained", () =>
                    Promise.resolve(checkoutPlanAccess.capture()),
                ),
            ),
        );
        const savedAbandonedAccess: import("@runwield/plans/checkout-access").PlanAccess = JSON.parse(
            JSON.stringify(
                await checkoutPlanAccess.withWorkflow(input.cwd, "abandoned-original", () =>
                    Promise.resolve(checkoutPlanAccess.capture()),
                ),
            ),
        );
        const staleRetainedAccess: import("@runwield/plans/checkout-access").PlanAccess = JSON.parse(
            JSON.stringify({ ...savedRetainedAccess, revision: "stale" }),
        );
        await rejects(
            checkoutPlanAccess.withAccess(input.cwd, staleRetainedAccess, () =>
                Promise.reject(new Error("Entered a stale selection.")),
            ),
            /Managed Plan admission changed/,
        );
        equal(checkoutPlanAccess.capture(), undefined);
        const inspectedIdentity = projects.checkout.inspect(input.cwd);
        if (inspectedIdentity.kind !== "existing") throw new Error("Original execution identity is unavailable.");
        const historicalAccess: import("@runwield/plans/checkout-access").PlanAccess = JSON.parse(
            JSON.stringify({ identity: inspectedIdentity.identity, planId: retainedPlanId, expectedRevision: 1 }),
        );
        await checkoutPlanAccess.resumeAttempt(
            input.cwd,
            historicalAccess,
            retainedAttempt.id,
            async () => {
                if (
                    (await checkoutPlanDocuments.open(input.cwd).load("retained"))?.attrs.executionReport !==
                    "Retained implementation checkpoint."
                )
                    throw new Error("Saved pre-cutover admission lost its original controller.");
                await rejects(canonicalStore.list(), /Managed Plan owner is unavailable/);
                deepEqual(JSON.parse(JSON.stringify(checkoutPlanAccess.capture())), savedRetainedAccess);
            },
            "retained",
        );
        equal(checkoutPlanAccess.capture(), undefined);
        equal((await canonicalStore.list()).resources.length, 0);
        await checkoutPlanAccess.withWorkflow(input.cwd, "abandoned-original", async () => {
            const { detachPlanExecution } = await import("../../plan-store/index.ts");
            let refused = false;
            try {
                await detachPlanExecution(input.cwd, "abandoned-original", abandonedPlanId);
            } catch {
                refused = true;
            }
            if (!refused) throw new Error("Active original attempt was detached without abandonment proof.");
            await (
                await import("@runwield/project-runtime/test-fixtures")
            ).updateEntry(input.cwd, seededAttempts.abandoned.id, { status: "abandoned" });
            await detachPlanExecution(input.cwd, "abandoned-original", abandonedPlanId);
        });
        let abandonedResumeRejected = false;
        try {
            await checkoutPlanAccess.select(input.cwd, abandonedPlanId);
        } catch {
            abandonedResumeRejected = true;
        }
        if (!abandonedResumeRejected) throw new Error("Deliberately abandoned original attempt remained resumable.");
        const retainedAccess = await checkoutPlanAccess.select(input.cwd, retainedPlanId);
        if (!retainedAccess) throw new Error("Retained execution admission is unavailable.");
        let retainedRecordId = "";
        await checkoutPlanAccess.resumeAttempt(
            input.cwd,
            savedRetainedAccess,
            retainedAttempt.id,
            async () => {
                const retained = await checkoutPlanDocuments.open(input.cwd).load("retained");
                if (
                    !retained ||
                    retained.attrs.planId !== retainedPlanId ||
                    retained.attrs.worktreeId !== retainedAttempt.id ||
                    retained.attrs.executionReport !== "Retained implementation checkpoint."
                )
                    throw new Error("Retained execution did not restore its original controller and worktree.");
                if (
                    input.recordParent &&
                    (await checkoutPlanDocuments.open(input.cwd).load("retained-parent"))?.attrs.executionReport !==
                        "Original parent controller."
                )
                    throw new Error("Related original parent lost its own controller admission.");
                const retainedSource = await checkoutExecutionDocuments.inspect(retainedAttempt.path, "retained");
                if (retainedSource.kind !== "loaded" || retainedSource.attrs.planId !== retainedPlanId)
                    throw new Error("Retained execution source was mistaken for a canonical package.");
                const retainedFile = await checkoutExecutionDocuments.materialize({
                    executionCwd: retainedAttempt.path,
                    planName: "retained",
                    canonicalSource: retainedSource,
                });
                if (!["present", "reconciled"].includes(retainedFile.kind) || retainedFile.path !== retainedSource.path)
                    throw new Error(
                        `Retained original execution document is unavailable: ${JSON.stringify(retainedFile)}`,
                    );
                const { recordPlanHumanReview } = await import("../../plan-store/index.ts");
                await recordPlanHumanReview(input.cwd, "retained", {
                    humanReviewMode: "ask",
                    humanReviewDecision: "skipped",
                    humanReviewedAt: null,
                });
                const checkpointed = await checkoutPlanDocuments.open(input.cwd).load("retained");
                if (checkpointed?.attrs.humanReviewDecision !== "skipped")
                    throw new Error("Retained checkpoint did not reach its laptop controller.");
                const { retainPublicationCompletion } = await import("../../plan-store/index.ts");
                const { createPublicationAttempt } = await import("@runwield/workflow/publication");
                const { openPublication } = await import("@runwield/workflow/publication-runtime");
                const deliveries = openPublication(input.cwd);
                const unproved = createPublicationAttempt({
                    attemptId: retainedAttempt.id,
                    planId: retainedPlanId,
                    planName: "retained",
                    targetBranch: "main",
                    executionBranch: retainedAttempt.branch,
                    executionCwd: retainedAttempt.path,
                    publicationRoot: deliveries.attempt(retainedAttempt.id).stagingRoot(),
                    validatedCommit: retainedAttempt.baseCommit,
                    targetHeadAtSeal: retainedAttempt.baseCommit,
                });
                let refusedConfidence = false;
                try {
                    await retainPublicationCompletion(input.cwd, {
                        ...unproved,
                        phase: "publication_verified",
                        verifiedAt: new Date().toISOString(),
                        publishedCommit: retainedAttempt.baseCommit,
                    });
                } catch {
                    refusedConfidence = true;
                }
                if (
                    !refusedConfidence ||
                    (await checkoutPlanDocuments.open(input.cwd).load("retained"))?.attrs.verifiedAt
                )
                    throw new Error("A retained client verdict was accepted without independent Git publication.");
                await seedFile(seedPath(retainedAttempt.path, "resumed-sentinel.txt"), "Original execution resumed.\n");
                const { checkpointExecutionWorktree } = await import("@runwield/project-runtime/test-fixtures");
                const { stageValidationPassedInExecutionWorktree } = await import("../../plan-store/index.ts");

                const { publishExecutionWorktreeIsolated } = await import("../isolated-publication.ts");
                await recordPlanEvent({
                    cwd: retainedAttempt.path,
                    planName: "retained",
                    event: "implementation_finished",
                    currentStatus: "in_progress",
                });
                await recordPlanEvent({
                    cwd: retainedAttempt.path,
                    planName: "retained",
                    event: "mechanical_validation_passed",
                    currentStatus: "implemented",
                });
                await recordPlanEvent({
                    cwd: retainedAttempt.path,
                    planName: "retained",
                    event: "semantic_review_passed",
                    currentStatus: "implemented",
                });
                const candidate = await checkpointExecutionWorktree({
                    worktreePath: retainedAttempt.path,
                    branch: retainedAttempt.branch,
                    planName: "retained",
                });
                let publication = await deliveries.attempt(retainedAttempt.id).start({
                    planName: "retained",
                    targetBranch: "main",
                    executionBranch: retainedAttempt.branch,
                    executionCwd: retainedAttempt.path,
                    validatedCommit: candidate.executionCommit,
                    targetHeadAtSeal: retainedAttempt.baseCommit,
                });
                if (input.historicalRetainedPolicy) {
                    // The pre-policy registry persisted version 1 delivery metadata without this field.
                    const { updatePublication } = await import("@runwield/project-runtime/test-fixtures");
                    await updatePublication(input.cwd, retainedAttempt.id, publication, {
                        ...publication,
                        retainedPublicationPolicy: undefined,
                    });
                    const original = await deliveries.attempt(retainedAttempt.id).load();
                    ok(original);
                    equal(original.deliveryMetadataVersion, 1);
                    equal(Object.hasOwn(original, "retainedPublicationPolicy"), false);
                    publication = original;
                }
                const staging = await stageValidationPassedInExecutionWorktree({
                    projectRoot: input.cwd,
                    executionCwd: retainedAttempt.path,
                    planName: "retained",
                    details: {
                        executionMode: "worktree",
                        deliveryEvidence: {
                            version: 1,
                            mode: "worktree_merge",
                            executionCommit: candidate.executionCommit,
                            targetBranch: "main",
                            targetHeadBeforeMerge: retainedAttempt.baseCommit,
                        },
                    },
                });
                const { autoGenerateWorkRecordForCompletedPlan: recordRetained } =
                    await import("../work-records/auto-generation.ts");
                const { SYSTEM_WORK_RECORD_MNEMOTECA_PORT: retainedIndex } =
                    await import("@runwield/plans/work-record-mnemoteca");
                const existingRecordId = input.recordParent ? crypto.randomUUID() : undefined;
                if (existingRecordId) {
                    const { recorderCheckpoint } = await import("../work-records/test-fixtures/package-records.ts");
                    const child = await checkoutPlanDocuments.open(input.cwd).load("retained");
                    if (!child) throw new Error("Retained child is missing.");
                    await checkoutPlanUpdates.saveValidationCheckpoint(
                        input.cwd,
                        "retained",
                        recorderCheckpoint(retainedAttempt.id, retainedAttempt.path, existingRecordId),
                        { expectedRevision: child.revision, expectedControllerRevision: child.controllerRevision },
                    );
                }
                const { workflowExecutionPreferences } = await import("@runwield/workflow/execution-preferences");
                if (input.historicalRetainedPolicy) {
                    await workflowExecutionPreferences.update(input.cwd, "project", {
                        key: "autoGenerateWorkRecords",
                        enabled: false,
                    });
                    const disabled = await recordRetained({
                        cwd: retainedAttempt.path,
                        planName: "retained",
                        pendingPublication: true,
                        mnemotecaPort: retainedIndex,
                        runRecorderStep: () => {
                            throw new Error(
                                "Automatic Recorder ran with historical metadata and a disabled preference.",
                            );
                        },
                    });
                    equal(disabled.status, "disabled");
                    if (input.historicalRetainedPolicy === "automatic")
                        await workflowExecutionPreferences.update(input.cwd, "project", {
                            key: "autoGenerateWorkRecords",
                            enabled: true,
                        });
                }
                if (input.historicalRetainedPolicy !== "explicit") {
                    let recorderCalls = 0;
                    const retainedRecord = await recordRetained({
                        cwd: input.cwd,
                        planName: "retained",
                        pendingPublication: true,
                        mnemotecaPort: retainedIndex,
                        runRecorderStep: (prompt) => {
                            recorderCalls++;
                            const reference: { successorRecordId: string; source: { planId: string } } =
                                JSON.parse(prompt);
                            if (
                                existingRecordId &&
                                (reference.successorRecordId !== existingRecordId ||
                                    reference.source.planId !== retainedParentId)
                            )
                                throw new Error("Retained child checkpoint did not reach its parent's Recorder.");
                            return Promise.resolve({
                                title: "Retained delivery",
                                summary: "Delivered the original execution through its laptop owner.",
                            });
                        },
                    });
                    if (retainedRecord.status !== "generated" && retainedRecord.status !== "linked")
                        throw new Error(`Retained Recorder failed: ${JSON.stringify(retainedRecord)}`);
                    if (input.historicalRetainedPolicy) equal(recorderCalls, 1);
                    retainedRecordId = retainedRecord.recordId || "";
                    if (existingRecordId && retainedRecordId !== existingRecordId)
                        throw new Error("Retained recording lost the child's checkpointed Work Record identity.");
                }
                const artifact = await checkpointExecutionWorktree({
                    worktreePath: retainedAttempt.path,
                    branch: retainedAttempt.branch,
                    planName: "retained",
                    publicationAttemptId: publication.attemptId,
                    publicationPlanPaths: staging.planPaths,
                });
                publication = await deliveries.resume(publication).advance("artifacts_committed", {
                    artifactCommit: artifact.executionCommit,
                    planPaths: staging.planPaths,
                });
                await publishExecutionWorktreeIsolated({
                    projectRoot: input.cwd,
                    executionCwd: publication.executionCwd,
                    executionBranch: publication.executionBranch,
                    targetBranch: publication.targetBranch,
                    planName: publication.planName,
                    sealedExecutionCommit: publication.artifactCommit!,
                    allowedPlanPaths: publication.planPaths!,
                    publicationRoot: publication.publicationRoot,
                    onIntegrated: async (proof) => {
                        publication = await deliveries.resume(publication).advance("target_integrated", proof);
                    },
                    onPublished: async (proof) => {
                        publication = await deliveries.resume(publication).advance("target_published", proof);
                    },
                    onVerified: async () => {
                        publication = await deliveries.resume(publication).verify();
                    },
                });
                const cleaned = await deliveries.resume(publication).cleanup();
                if (!cleaned.complete) throw new Error(`Retained cleanup failed: ${cleaned.details.join("; ")}`);
            },
            "retained",
        );
        const { retryWorkRecordForPlan } = await import("../work-records/auto-generation.ts");
        const { SYSTEM_WORK_RECORD_MNEMOTECA_PORT: retryIndex } = await import("@runwield/plans/work-record-mnemoteca");
        const { workflowExecutionPreferences } = await import("@runwield/workflow/execution-preferences");
        if (input.historicalRetainedPolicy)
            await workflowExecutionPreferences.update(input.cwd, "project", {
                key: "autoGenerateWorkRecords",
                enabled: false,
            });
        let explicitRecorderCalls = 0;
        const retry = () =>
            retryWorkRecordForPlan({
                cwd: input.cwd,
                planName: "retained",
                mnemotecaPort: retryIndex,
                runRecorderStep: () => {
                    explicitRecorderCalls++;
                    if (input.historicalRetainedPolicy !== "explicit" || explicitRecorderCalls > 1)
                        throw new Error("Accepted retained Recorder sections must survive cleanup.");
                    return Promise.resolve({
                        title: "Explicit historical retry",
                        summary: "Recorded the verified managed Git delivery.",
                    });
                },
            });
        const retriedRetained = await retry();
        if (input.historicalRetainedPolicy === "explicit") {
            equal(retriedRetained.status, "generated", JSON.stringify(retriedRetained));
            ok(retriedRetained.recordId);
            retainedRecordId = retriedRetained.recordId;
            equal((await retry()).recordId, retainedRecordId);
            equal(explicitRecorderCalls, 1);
            deepEqual(
                (await workRecordCollections.forCheckout(input.cwd).list()).map((record) => record.attrs.recordId),
                [retainedRecordId],
            );
        }
        if (retriedRetained.recordId !== retainedRecordId)
            throw new Error(`Retained record retry lost identity: ${JSON.stringify(retriedRetained)}`);
        await restoreHistoricalSettings();
        if ((await checkoutPlanDocuments.open(input.cwd).list()).length)
            throw new Error("Retained execution became a canonical Plan implicitly.");
        await authorCheckoutPlan(input.cwd, {
            planName: "public-tool",
            contextMarkdown: "# Public owner\n",
            validationMarkdown: "Initial validation\n",
            definition: { targetBranch: "main" },
        });
        const plan = await checkoutPlanDocuments.open(input.cwd).load("public-tool");
        if (!plan?.attrs.planId) throw new Error("Authored Plan cannot be read through its owner.");
        if (!plan.path.startsWith(`${input.resources.globalRoot}/projects/`))
            throw new Error("Plan locator did not use the mounted personal store.");
        const document = await readPlanResource(
            input.cwd,
            { planId: plan.attrs.planId, planName: "public-tool" },
            "validation.md",
        );
        const edited = await savePlanDocument(
            plan.attrs.planId,
            "validation.md",
            document.revision,
            "Run the real Git fixture.\n",
        );
        await savePlanProse(input.cwd, "public-tool", "# Public owner\nUpdated prose.\n", edited.revision);
        const updated = await checkoutPlanDocuments.open(input.cwd).load("public-tool");
        if (!updated) throw new Error("Edited Plan is unavailable.");
        await checkoutPlanUpdates.saveDefinition(
            input.cwd,
            "public-tool",
            { summary: "Exercise managed ownership" },
            { expectedRevision: updated.revision, expectedPlanId: plan.attrs.planId },
        );
        const { capturePlanReviewInput } = await import("@runwield/plans/testing/retained-review");
        const { applyPlanReviewForExecution } = await import("../testing/plan-query-fixture.ts");
        const reviewPlan = await checkoutPlanDocuments.open(input.cwd).load("public-tool");
        if (!reviewPlan || reviewPlan.attrs.summary !== "Exercise managed ownership")
            throw new Error("The owner did not retain the submitted Plan definition.");
        const { assertAuthorizedPlanPath, assertReadablePlanResource, loadPlanDetail, readPlanReviewPresentation } =
            await import("../../plan-store/index.ts");
        const detail = await loadPlanDetail(input.cwd, plan.attrs.planId);
        const presented = await checkoutPlanAccess.withWorkflow(input.cwd, "public-tool", () =>
            readPlanReviewPresentation(),
        );
        if (
            detail.resource.planId !== plan.attrs.planId ||
            !detail.bodyEditing ||
            presented?.planName !== "public-tool" ||
            (await checkoutPlanDocuments.open(input.cwd).evidenceById(plan.attrs.planId)).path !== plan.path ||
            (await checkoutPlanDocuments.open(input.cwd).catalog()).resources.length !== 1 ||
            (await checkoutPlanDocuments.open(input.cwd).resolve("public-tool")).planName !== "public-tool"
        )
            throw new Error("Browser Plan queries lost their managed owner.");
        await assertAuthorizedPlanPath(input.cwd, reviewPlan.path, "public-tool");
        await assertReadablePlanResource(input.cwd, {
            path: reviewPlan.path,
            planName: "public-tool",
            planId: plan.attrs.planId,
        });
        let rejectedForeignPath = false;
        try {
            await assertAuthorizedPlanPath(
                input.cwd,
                seedPath(input.cwd, "docs", "plans", "public-tool.md"),
                "public-tool",
            );
        } catch {
            rejectedForeignPath = true;
        }
        if (!rejectedForeignPath) throw new Error("Managed resource authorization accepted a checkout path.");
        const reviewInput = await capturePlanReviewInput(input.cwd, "public-tool", reviewPlan.revision);
        const reviewed = await applyPlanReviewForExecution({
            cwd: input.cwd,
            operationId: input.preparationOperationId,
            planName: "public-tool",
            planPath: reviewPlan.path,
            planRevision: reviewPlan.revision,
            planWithFrontMatter: reviewPlan.markdown,
            originalAttrs: reviewPlan.attrs,
            packageInput: reviewInput,
            trustedClassification: "PLANNED_CHANGE",
            trustedWorkKind: "FEATURE",
            decision: {
                approved: true,
                plan: reviewPlan.markdown + "\nAccepted browser edit.\n",
                approvalAction: "run",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
        });
        if (!reviewed.approved) throw new Error("Public browser review did not approve the Plan.");
        if (input.revalidateCandidate) {
            const { setExactProjectCustomSetting } = await import("../settings.ts");
            setExactProjectCustomSetting("verification_command", "test -f managed-code.txt", input.cwd);
            setExactProjectCustomSetting("codereview", "ask", input.cwd);
            await fixtureGit(input.cwd, ["add", "--force", ".wld/settings.json"]);
            await fixtureGit(input.cwd, ["commit", "-m", "Configure managed validation"]);
        }
        const attemptId = await checkoutPlanAccess.withWorkflow(input.cwd, "public-tool", () =>
            reservePlanExecution("public-tool", { targetBranch: "main" }),
        );
        const ready = await checkoutPlanDocuments.open(input.cwd).load("public-tool");
        if (!ready || !ready.markdown.includes("Accepted browser edit.") || ready.attrs.status !== "ready_for_work")
            throw new Error("Approved browser edits and readiness must share the canonical Plan.");
        const attempt = await (
            await openCheckoutWorkflow({
                cwd: input.cwd,
                planName: "public-tool",
                planId: ready.attrs.planId,
                projectId: inspectedIdentity.identity.projectId,
            })
        ).startOrResume({ executionCheckout: input.cwd });
        const execution = attempt.state;
        const { writeFile } = await import("node:fs/promises");
        const { join } = await import("node:path");
        await writeFile(join(execution.executionCwd!, "managed-code.txt"), "delivered code\n");
        await attempt.acceptCompletion({});
        await recordPlanEvent({
            cwd: input.cwd,
            planName: "public-tool",
            event: "mechanical_validation_passed",
            currentStatus: "implemented",
        });
        await recordPlanEvent({
            cwd: input.cwd,
            planName: "public-tool",
            event: "semantic_review_passed",
            currentStatus: "implemented",
        });
        let nonGitCompletionRejected = false;
        try {
            await recordPlanEvent({
                cwd: input.cwd,
                planName: "public-tool",
                event: "validation_passed",
                currentStatus: "reviewed",
                details: {
                    executionMode: "non_git_in_place",
                    deliveryEvidence: { version: 1, mode: "non_git_in_place" },
                },
            });
        } catch {
            nonGitCompletionRejected = true;
        }
        if (
            !nonGitCompletionRejected ||
            (await checkoutPlanDocuments.open(input.cwd).load("public-tool"))?.attrs.status !== "reviewed"
        )
            throw new Error("Git execution completed without matching publication proof.");
        let advancedCandidate: string | undefined;
        await checkoutPlanAccess.withWorkflow(input.cwd, "public-tool", async () => {
            const { openPublication } = await import("@runwield/workflow/publication-runtime");
            const deliveries = openPublication(input.cwd);
            const { publishExecutionWorktreeIsolated } = await import("../isolated-publication.ts");
            const { captureForegroundProcess } = await import("@runwield/resources/process");
            const commit = async (cwd: string, ref: string) => {
                const result = await captureForegroundProcess("git", { cwd, args: ["rev-parse", ref] });
                if (!result.success) throw new Error("Git commit unavailable.");
                return new TextDecoder().decode(result.stdout).trim();
            };
            const { ProjectStoreClient } = await import("@runwield/plans/project-store-wire");
            const { authenticatedProjectStoreRequest } = await import("./project-store-request.ts");
            const { createHash } = await import("node:crypto");
            ok(input.connection && input.resources.personalOwner);
            const owner = new ProjectStoreClient(
                authenticatedProjectStoreRequest(
                    `http://127.0.0.1:${input.connection.port}`,
                    input.connection.credential,
                ),
                {
                    projectId: inspectedIdentity.identity.projectId,
                    repositoryId: inspectedIdentity.identity.repositoryId,
                    ownerId: createHash("sha256").update(input.resources.personalOwner.identity).digest("hex"),
                },
            );
            const sourcePlan = await checkoutPlanDocuments.open(input.cwd).load("public-tool");
            const planId = plans.identity.parse(sourcePlan?.attrs.planId);
            ok(sourcePlan && planId && execution.executionCwd);
            const targetAtStart = await commit(input.cwd, "refs/heads/main");
            const codeAtStart = await commit(execution.executionCwd, "HEAD");
            const policy = { plans: input.copyDocuments, workRecords: input.copyDocuments, autoGenerateRecords: true };
            if (input.revalidateCandidate) {
                for (const validatedCommit of [targetAtStart, codeAtStart]) {
                    for (const preparation of [true, false]) {
                        const operationId = crypto.randomUUID();
                        await rejects(
                            owner.execute({
                                kind: "seal-publication",
                                planId,
                                attemptId,
                                expectedRevision: sourcePlan.revision,
                                operationId,
                                validatedCommit,
                                targetBranch: "main",
                                preparation,
                                publicationPolicy: policy,
                            }),
                            { status: 409 },
                        );
                        const { result } = await owner.execute({ kind: "reconcile", planId, operationId });
                        deepEqual(result, { operationId, status: "unstarted" });
                    }
                }
                equal((await checkoutPlanDocuments.open(input.cwd).load("public-tool"))?.revision, sourcePlan.revision);
            }
            const { openHostCheckoutWorktrees } = await import("@runwield/project-runtime/retained-worktrees");
            const worktree = (await openHostCheckoutWorktrees(input.cwd)).forAttempt(attemptId);
            const checkpointRequest = { phase: "candidate" as const, planId, checkpointId: "legacy" };
            const firstCandidate = await worktree.checkpoint({
                ...checkpointRequest,
                mergeTargetRef: targetAtStart,
                ...(input.revalidateCandidate ? {} : { targetBranch: "main" }),
            });
            ok(firstCandidate.commit && firstCandidate.targetCommit);
            if (input.revalidateCandidate) {
                await fixtureGit(input.cwd, ["commit", "--allow-empty", "-m", "Advance the registered target"]);
                const currentTarget = await commit(input.cwd, "refs/heads/main");
                const replayed = await worktree.checkpoint({
                    ...checkpointRequest,
                    mergeTargetRef: currentTarget,
                    targetBranch: "main",
                });
                deepEqual(replayed, { ...firstCandidate, outcome: "already_recorded" });
                await fixtureGit(input.cwd, ["branch", "alternate-target", targetAtStart]);
                await rejects(
                    checkoutPlanPublication.observeReviewedCandidate(input.cwd, {
                        projectId: inspectedIdentity.identity.projectId,
                        repositoryId: inspectedIdentity.identity.repositoryId,
                        personalOwner: input.resources.personalOwner.identity,
                        planId,
                        attemptId,
                        generation: "legacy",
                        targetBranch: "alternate-target",
                    }),
                    /does not match a reviewed candidate checkpoint/,
                );
            }
            const { stageValidationPassedInExecutionWorktree } = await import("../../plan-store/index.ts");
            await stageValidationPassedInExecutionWorktree({
                projectRoot: input.cwd,
                executionCwd: execution.executionCwd,
                planName: "public-tool",
                details: {
                    executionMode: "worktree",
                    deliveryEvidence: {
                        version: 1,
                        mode: "worktree_merge",
                        executionCommit: firstCandidate.commit,
                        targetBranch: "main",
                        targetHeadBeforeMerge: firstCandidate.targetCommit,
                    },
                },
            });
            const reviewed = await checkoutPlanDocuments.open(input.cwd).load("public-tool");
            const evidence = reviewed?.attrs.deliveryEvidence;
            ok(evidence?.mode === "worktree_merge");
            equal(evidence.executionCommit, firstCandidate.commit);
            equal(evidence.targetHeadBeforeMerge, firstCandidate.targetCommit);
            ok(
                await checkoutPlanPublication.prepareRecording(
                    "public-tool",
                    attemptId,
                    firstCandidate.commit,
                    "main",
                    policy,
                ),
            );
            const { autoGenerateWorkRecordForCompletedPlan } = await import("../work-records/auto-generation.ts");
            const { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } = await import("@runwield/plans/work-record-mnemoteca");
            const recorded = await autoGenerateWorkRecordForCompletedPlan({
                cwd: input.cwd,
                planName: "public-tool",
                pendingPublication: true,
                mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                runRecorderStep: () =>
                    Promise.resolve({
                        title: "Managed delivery",
                        summary: "Delivered code with laptop-owned evidence.",
                    }),
            });
            if (recorded.status !== "generated" && recorded.status !== "linked")
                throw new Error(`Managed Recorder failed: ${JSON.stringify(recorded)}`);
            let attempt = await deliveries.attempt(attemptId).start({
                planName: "public-tool",
                targetBranch: "main",
                executionBranch: execution.worktreeBranch!,
                executionCwd: execution.executionCwd!,
                validatedCommit: firstCandidate.commit,
                targetHeadAtSeal: firstCandidate.targetCommit,
            });
            const publicationStore = openPlanStoreForCheckout(input.cwd);
            if (!publicationStore || !attempt.packageInput)
                throw new Error("Managed publication did not retain a Project-bound copy reference.");
            const copies = await publicationStore.publicationCopies.read(attempt.packageInput);
            if (
                input.copyDocuments
                    ? !copies.some((copy) => copy.kind === "plan") ||
                      !copies.some((copy) => copy.kind === "work-record" && copy.text.includes("Managed delivery"))
                    : copies.length !== 0
            )
                throw new Error("Managed publication copies did not match the frozen delivery settings.");
            let refusedUnpublished = false;
            try {
                await checkoutPlanPublication.settle(input.cwd, attempt);
            } catch {
                refusedUnpublished = true;
            }
            if (
                !refusedUnpublished ||
                (await checkoutPlanDocuments.open(input.cwd).load("public-tool"))?.attrs.status !== "reviewed"
            )
                throw new Error("Unpublished Git was incorrectly accepted as delivery.");
            if (input.revalidateCandidate) {
                const original = attempt.packageInput;
                const executionCwd = execution.executionCwd!;
                const { git } = await import("../git-test-fixture.ts");
                const { workflowExecutionPreferences } = await import("@runwield/workflow/execution-preferences");
                const { runHostValidation } = await import("../workflow/testing/run-host-validation.ts");
                const { coverage, hostRequest } = await import("../workflow/testing/validation-host-fixture.ts");
                const before = await checkoutPlanDocuments.open(input.cwd).load("public-tool");
                ok(before?.attrs.planId);
                const recordedId = before.attrs.workRecord?.recordId;
                ok(recordedId);
                await workflowExecutionPreferences.update(input.cwd, "project", {
                    key: "workRecordDeliveryCopies",
                    enabled: false,
                });
                equal(workflowExecutionPreferences.read(executionCwd).publication.workRecords, false);
                await git(input.cwd, ["add", ".wld/settings.json"]);
                await git(input.cwd, ["commit", "-m", "Change Work Record copy preference"]);
                const runtimeLogs = join(executionCwd, ".wld", "debug");
                await seedDirectory(runtimeLogs, { recursive: true });
                await writeFile(join(runtimeLogs, "session.log"), "Untracked runtime bookkeeping.\n");
                await writeFile(join(executionCwd, "managed-code.txt"), "revalidated delivery\n");
                await git(executionCwd, ["add", "managed-code.txt"]);
                await git(executionCwd, ["commit", "-m", "Revalidated managed delivery"]);
                advancedCandidate = await git(executionCwd, ["rev-parse", "HEAD"]);
                ok(/^[a-f0-9]{40}$/.test(advancedCandidate));
                ok(advancedCandidate !== attempt.validatedCommit);
                for (const preparation of [true, false]) {
                    const operationId = crypto.randomUUID();
                    await rejects(
                        owner.execute({
                            kind: "seal-publication",
                            planId: before.attrs.planId,
                            attemptId,
                            operationId,
                            expectedRevision: before.revision,
                            validatedCommit: advancedCandidate,
                            targetBranch: "main",
                            preparation,
                        }),
                        { status: 409 },
                    );
                    const { result } = await owner.execute({
                        kind: "reconcile",
                        planId: before.attrs.planId,
                        operationId,
                    });
                    deepEqual(result, { operationId, status: "unstarted" });
                }
                const run = { projectRoot: input.cwd, planName: "public-tool" };
                const inspectPause = async (outcome: Awaited<ReturnType<typeof runHostValidation>>) => {
                    if (outcome.kind === "verified") return;
                    const { readFile } = await import("node:fs/promises");
                    const { remoteBackgroundTaskLogDirectory } =
                        await import("@runwield/session-runtime/background-tasks");
                    const logs = remoteBackgroundTaskLogDirectory() ?? join(getHomeDir(), ".wld");
                    console.error(await readFile(join(logs, "debug/validation-errors.jsonl"), "utf8").catch(() => ""));
                };
                const initial = await runHostValidation(run);
                if (initial.kind !== "host_request") await inspectPause(initial);
                const reviewer = hostRequest(initial, "reviewer");
                const reviewed = await runHostValidation({
                    ...run,
                    resume: {
                        kind: "reviewer",
                        identity: reviewer.identity,
                        outcome: { approved: true },
                        coverage: coverage(reviewer),
                    },
                });
                const codeReview = hostRequest(reviewed, "decision");
                equal(codeReview.interaction._meta?.presentation, "code_review_offer");
                const plan = await checkoutPlanDocuments.open(input.cwd).load("public-tool");
                ok(plan?.attrs.planId && plan.attrs.validationCheckpoint?.candidateIdentity);
                const planId = plans.identity.parse(plan.attrs.planId);
                ok(planId);
                const { openHostCheckoutWorktrees } = await import("@runwield/project-runtime/retained-worktrees");
                const worktrees = await openHostCheckoutWorktrees(input.cwd);
                const targetAtReview = await git(input.cwd, ["rev-parse", "main"]);
                const checkpoint = () =>
                    worktrees.forAttempt(attemptId).checkpoint({
                        phase: "candidate",
                        planId,
                        checkpointId: plan.attrs.validationCheckpoint!.generation,
                        targetBranch: "main",
                        mergeTargetRef: targetAtReview,
                    });
                const protectedState = async () =>
                    await Promise.all([
                        owner.execute({ kind: "read", resource: "context.md", planId }),
                        owner.execute({ kind: "read-publication", planId, reference: original }),
                        owner.execute({ kind: "read-record", planId, recordId: recordedId }),
                    ]);
                const saved = await protectedState();
                ok("records" in saved[2].result && saved[2].result.records.length === 1);
                const refuse = async (validatedCommit: string, targetBranch: string) => {
                    const operationId = crypto.randomUUID();
                    await rejects(
                        owner.execute({
                            kind: "execution-checkpoint",
                            operationId,
                            planId,
                            attemptId,
                            expectedRevision: plan.revision,
                            checkpoint: {
                                event: "publication_candidate_staged",
                                details: { validatedCommit, targetBranch },
                            },
                        }),
                        { status: 409 },
                    );
                    const { result } = await owner.execute({ kind: "reconcile", planId, operationId });
                    deepEqual(result, { operationId, status: "unstarted" });
                    deepEqual(await protectedState(), saved);
                };
                await writeFile(join(executionCwd, "managed-code.txt"), "Unreviewed edit after approval.\n");
                const late = await checkpoint();
                ok(late.commit && late.commit !== advancedCandidate);
                await refuse(late.commit, "main");
                await git(executionCwd, ["reset", "--keep", advancedCandidate]);
                const good = await checkpoint();
                ok(good.commit && good.commit !== late.commit);
                equal(await git(executionCwd, ["show", `${good.commit}:managed-code.txt`]), "revalidated delivery");
                const housekeeping = await git(executionCwd, ["diff", "--name-only", advancedCandidate, good.commit]);
                ok(housekeeping === "" || housekeeping === ".gitignore");
                advancedCandidate = good.commit;
                const unrelated = await git(input.cwd, ["rev-parse", "main"]);
                ok(unrelated !== advancedCandidate);
                await refuse(unrelated, "main");
                await refuse(advancedCandidate, "wrong-target");

                const outcome = await runHostValidation({
                    ...run,
                    resume: {
                        kind: "decision",
                        identity: codeReview.identity,
                        answer: { outcome: "selected", value: "skip" },
                    },
                });
                await inspectPause(outcome);
                equal(outcome.kind, "verified", JSON.stringify(outcome));
                const settled = await checkoutPlanDocuments.open(input.cwd).load("public-tool");
                equal(settled?.attrs.validationCheckpoint, null);
                const reference = await checkoutPlanPublication.readReference(input.cwd, "public-tool", attempt.planId);
                ok(reference && reference.inputId !== original.inputId);
                const { result } = await owner.execute({ kind: "read-publication", planId: attempt.planId, reference });
                ok("manifest" in result);
                equal(result.manifest.validatedCommit, advancedCandidate);
                equal(result.manifest.recordingOutcome?.recordId, recordedId);
                deepEqual(result.manifest.copies, copies);
                deepEqual(
                    result.manifest.copies.filter(({ kind }) => kind === "work-record"),
                    [result.manifest.preparedRecord],
                );
                deepEqual(await publicationStore.publicationCopies.read(original), copies);
                const originalRecord = copies.find(({ kind }) => kind === "work-record");
                ok(originalRecord);
                const publishedCopy = await captureForegroundProcess("git", {
                    cwd: input.cwd,
                    args: ["show", `main:${originalRecord.path}`],
                });
                ok(publishedCopy.success);
                deepEqual(Buffer.from(publishedCopy.stdout), Buffer.from(originalRecord.text));
                return;
            }
            attempt = await deliveries.resume(attempt).commitCopies();
            await publishExecutionWorktreeIsolated({
                projectRoot: input.cwd,
                executionCwd: attempt.executionCwd,
                executionBranch: attempt.executionBranch,
                targetBranch: attempt.targetBranch,
                planName: attempt.planName,
                sealedExecutionCommit: attempt.artifactCommit || attempt.validatedCommit,
                allowedPlanPaths: attempt.planPaths || [],
                packageInput: attempt.packageInput,
                publicationRoot: attempt.publicationRoot,
                onIntegrated: async (proof) => {
                    attempt = await deliveries.resume(attempt).advance("target_integrated", proof);
                },
                onPublished: async (proof) => {
                    attempt = await deliveries.resume(attempt).advance("target_published", proof);
                },
                onVerified: async () => {
                    attempt = await deliveries.resume(attempt).verify();
                },
            });
            await checkoutPlanPublication.settle(input.cwd, attempt);
            const reference = await checkoutPlanPublication.readReference(input.cwd, "public-tool", attempt.planId);
            if (!attempt.packageInput || !samePackagePublicationReference(reference, attempt.packageInput))
                throw new Error("Managed publication lookup lost the confirmed frozen owner reference.");
            const cleanup = await deliveries.resume(attempt).cleanup();
            if (!cleanup.complete) throw new Error(`Managed cleanup did not finish: ${cleanup.details.join("; ")}`);
            if ((await checkoutPlanDocuments.open(input.cwd).load("public-tool"))?.attrs.status !== "verified")
                throw new Error("Laptop Plan did not receive confirmed remote Git publication.");
        });
        const { readWorkRecord } = await import("@runwield/plans/work-record-store");
        const { basename } = await import("node:path");
        const { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } = await import("@runwield/plans/work-record-mnemoteca");
        const recordId = (await checkoutPlanDocuments.open(input.cwd).load("public-tool"))?.attrs.workRecord?.recordId;
        if (!recordId) throw new Error("Completed Plan lost its record backlink.");
        const canonical = workRecordCollections.forCheckout(input.cwd);
        if (!(await canonical.list()).some((entry) => entry.attrs.recordId === recordId))
            throw new Error("Public record catalog lost its canonical owner.");
        const record = await canonical.read(recordId);
        const displayed = await workRecordIndex.read(input.cwd, recordId, { accessMode: "current" });
        if (
            record?.attrs.status !== "approved" ||
            displayed.status !== "approved" ||
            !displayed.path.startsWith(`${input.resources.globalRoot}/projects/`) ||
            (await readWorkRecord(input.cwd, basename(displayed.path))).attrs.recordId !== recordId
        )
            throw new Error("Public record retrieval lost approved delivery.");
        const searched = await workRecordIndex.search(input.cwd, "Managed delivery", {
            mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
        });
        if (!searched.records.some((entry) => entry.recordId === recordId))
            throw new Error("Public record search omitted confirmed delivery.");
        const { renamePlan } = await import("../../plan-store/index.ts");
        const { archiveSavedPlan, restoreSavedPlan } = await import("../testing/plan-query-fixture.ts");
        const { deleteArchivedPlanUnit } = await import("../testing/plan-query-fixture.ts");
        const delivered = await checkoutPlanDocuments.open(input.cwd).load("public-tool");
        if (!delivered) throw new Error("Published Plan is unavailable for archive.");
        await renamePlan(input.cwd, "public-tool", "renamed-public-tool", delivered.revision);
        await archiveSavedPlan(input.cwd, "renamed-public-tool", { force: true });
        if (
            (await checkoutPlanDocuments.open(input.cwd).list()).length ||
            (await checkoutPlanDocuments.open(input.cwd).archives()).length !== 1 ||
            !(await checkoutPlanDocuments.open(input.cwd).archived(plan.attrs.planId))
        )
            throw new Error("Archive ownership was lost.");
        let retained = false;
        try {
            await deleteArchivedPlanUnit(input.cwd, "renamed-public-tool");
        } catch (error) {
            retained = error instanceof Error && error.message.includes("requires a confirmed retention preview");
        }
        if (!retained) throw new Error("Name-only deletion bypassed the retention preview.");
        await restoreSavedPlan(input.cwd, plan.attrs.planId);
        if (
            (await checkoutPlanDocuments.open(input.cwd).archives()).length ||
            (await checkoutPlanDocuments.open(input.cwd).load("renamed-public-tool"))?.attrs.planId !==
                plan.attrs.planId
        )
            throw new Error("Archive restoration did not preserve identity.");
        const historyStore = openPlanStoreForCheckout(input.cwd)!.history;
        const historyPlanId = plan.attrs.planId;
        if (!plans.identity.isValid(historyPlanId)) throw new Error("Managed Plan lost its durable ID.");
        const history = await historyStore.list(historyPlanId);
        const approvedVersion = history.milestones.find((item) => item.milestone === "approved");
        if (!approvedVersion || !history.milestones.some((item) => item.milestone === "delivered"))
            throw new Error("The laptop did not retain the reviewed and delivered inputs.");
        const frozen = await historyStore.read(historyPlanId, approvedVersion.version);
        const edit = await savePlanProse(input.cwd, "renamed-public-tool", "# Later live edit\n", history.revision);
        const restoredRevision = await historyStore.restore(historyPlanId, approvedVersion.version, edit);
        const replay = await historyStore.restore(historyPlanId, approvedVersion.version, edit);
        const restoredDocument = await checkoutPlanDocuments.open(input.cwd).load("renamed-public-tool");
        if (
            restoredRevision !== replay ||
            restoredDocument?.revision !== restoredRevision ||
            restoredDocument.body !== frozen["context.md"] ||
            restoredDocument.attrs.status !== delivered.attrs.status
        )
            throw new Error("Managed history replay changed the restore outcome or current lifecycle state.");
        await authorCheckoutPlan(input.cwd, {
            planName: "managed-sequence",
            contextMarkdown: "# Sequence\n",
            definition: { classification: "PROJECT", type: "sequence", targetBranch: "main" },
        });
        const { saveChildFeaturePlans } = await import("../../plan-store/index.ts");
        const children = await saveChildFeaturePlans(input.cwd, "managed-sequence", [
            {
                title: "First",
                summary: "First step",
                content: "# First\n",
                order: 1,
                dependencies: [],
                affectedPaths: ["first.ts"],
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
            {
                title: "Second",
                summary: "Second step",
                content: "# Second\n",
                order: 2,
                dependencies: ["first"],
                affectedPaths: ["second.ts"],
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
        ]);
        if (
            children.length !== 2 ||
            children.some((child) => !child.path.startsWith(input.resources.globalRoot)) ||
            (await checkoutPlanDocuments.open(input.cwd).children("managed-sequence")).length !== 2
        )
            throw new Error("Managed child family did not retain its owner.");
        const { prepareSequenceReview } = await import("@runwield/plans/testing/retained-review");
        const { applySequenceReviewDecision } = await import("../testing/plan-query-fixture.ts");
        const sequenceDocuments = await prepareSequenceReview(input.cwd, "managed-sequence");
        if (sequenceDocuments.length !== 3) throw new Error("Managed Sequence snapshot omitted family members.");
        const sequenceDecision = await applySequenceReviewDecision({
            cwd: input.cwd,
            documents: sequenceDocuments,
            decision: {
                approved: true,
                approvalAction: "later",
                documents: sequenceDocuments.map((document) => ({ planId: document.planId, plan: document.plan })),
            },
        });
        if (
            !sequenceDecision.approved ||
            sequenceDecision.recoveryRequired ||
            (await checkoutPlanDocuments.open(input.cwd).load("managed-sequence/first"))?.attrs.status !==
                "ready_for_work"
        )
            throw new Error(`Managed Sequence review failed: ${JSON.stringify(sequenceDecision)}`);
        const sequenceReplay = await applySequenceReviewDecision({
            cwd: input.cwd,
            documents: sequenceDocuments,
            decision: {
                approved: true,
                approvalAction: "later",
                documents: sequenceDocuments.map((document) => ({ planId: document.planId, plan: document.plan })),
            },
        });
        if (
            sequenceReplay.revision !== sequenceDecision.revision ||
            (await checkoutPlanDocuments.open(input.cwd).children("managed-sequence")).some(
                (child) => child.attrs.worktreeId,
            )
        )
            throw new Error("Sequence replay changed its decision or started a later child.");
        const documents = checkoutPlanDocuments.open(input.cwd);
        const first = await documents.load("managed-sequence/first");
        ok(first?.attrs.planId);
        const firstId = first.attrs.planId;
        const parentDirectory = join(input.cwd, "docs", "plans", "managed-sequence");
        const checkoutCopy = join(parentDirectory, "first.md");
        const { readFile, rm } = await import("node:fs/promises");
        const expectedDependency = {
            dependency: "first",
            planId: firstId,
            planName: "managed-sequence/first",
            path: first.path,
            status: "ready_for_work",
            state: "unverified",
        };
        await rejects(readFile(checkoutCopy), { code: "ENOENT" });
        const siblingRead = await observeManagedStore(() =>
            documents.siblingDependencies("managed-sequence", ["first", firstId, "missing"]),
        );
        deepEqual(siblingRead.result, [
            expectedDependency,
            { ...expectedDependency, dependency: firstId },
            { dependency: "missing", state: "missing" },
        ]);
        deepEqual(siblingRead.routes, ["/project-store"]);
        deepEqual(siblingRead.commands, ["list-plans"]);
        await seedDirectory(parentDirectory, { recursive: true });
        const stale = `---\nplanId: ${firstId}\nparentPlan: managed-sequence\nstatus: verified\n---\n# Stale checkout copy\n`;
        await writeFile(checkoutCopy, stale);
        try {
            deepEqual(await documents.siblingDependencies("managed-sequence", ["first"]), [expectedDependency]);
            equal(await readFile(checkoutCopy, "utf8"), stale);
            equal((await documents.load("managed-sequence/first"))?.revision, first.revision);
        } finally {
            await rm(checkoutCopy);
        }

        await authorCheckoutPlan(input.cwd, {
            planName: "managed-epic",
            contextMarkdown: "# Epic\n\n## Objective\nDeliver the family.\n",
            definition: { classification: "PROJECT", type: "epic", targetBranch: "epic/managed" },
        });
        await recordPlanEvent({
            cwd: input.cwd,
            planName: "managed-epic",
            event: "review_approved",
            currentStatus: "draft",
        });
        await recordPlanEvent({
            cwd: input.cwd,
            planName: "managed-epic",
            event: "epic_readiness_passed",
            currentStatus: "approved",
        });
        const { finalizePlanDecomposition, syncEpicChildPlanDeviations, recordIntegrationNotes } =
            await import("../../plan-store/index.ts");
        const decomposed = await finalizePlanDecomposition(input.cwd, "managed-epic", [
            {
                title: "Slice",
                summary: "One slice",
                content: "# Slice\n",
                dependencies: [],
                affectedPaths: ["slice.ts"],
                order: 1,
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            },
        ]);
        if (decomposed.updated.status !== "ready_for_work" || decomposed.childNames.length !== 1)
            throw new Error("Managed Epic decomposition did not finalize its family.");
        const slice = await checkoutPlanDocuments.open(input.cwd).load("managed-epic/slice");
        if (!slice) throw new Error("Managed Epic child is unavailable.");
        await checkoutPlanUpdates.recordDeviation(
            input.cwd,
            "managed-epic/slice",
            {
                id: "fixture-deviation",
                supersededRequirement: "Old requirement",
                replacementRequirement: "Updated requirement",
                approvedAt: "2026-11-16T00:00:00.000Z",
            },
            { expectedRevision: slice.revision, expectedPlanId: slice.attrs.planId },
        );
        await syncEpicChildPlanDeviations(input.cwd, "managed-epic/slice");
        await recordIntegrationNotes(input.cwd, "managed-epic", "managed-epic/slice", [
            { check: "Verify the integrated family.", where: "assembled Epic" },
        ]);
        const projected = await checkoutPlanDocuments.open(input.cwd).load("managed-epic");
        if (
            !projected?.markdown.includes("Updated requirement") ||
            !projected.markdown.includes("Verify the integrated family.")
        )
            throw new Error("Epic projections did not reach its canonical owner.");
        const review = { round: 1, ledger: { sequence: 0, items: [] }, checkedCommit: retainedAttempt.baseCommit };
        const savedReview = await observeManagedStore(() =>
            checkoutPlanUpdates.saveEpicIntegrationReview(input.cwd, "managed-epic", review, {
                expectedRevision: projected.revision,
            }),
        );
        equal(savedReview.commands.filter((kind) => kind === "save-epic-review").length, 1);
        deepEqual(savedReview.result.epicIntegrationReview, review);
        equal(savedReview.result.status, projected.attrs.status);
        const reviewedEpic = await checkoutPlanDocuments.open(input.cwd).load("managed-epic");
        deepEqual(reviewedEpic?.attrs.epicIntegrationReview, review);
        await rejects(
            checkoutPlanUpdates.saveEpicIntegrationReview(
                input.cwd,
                "managed-epic",
                { ...review, round: 2 },
                {
                    expectedRevision: projected.revision,
                },
            ),
            (error: Error) => error instanceof ProjectStoreRequestRefusedError && error.status === 409,
        );
        deepEqual(
            (await checkoutPlanDocuments.open(input.cwd).load("managed-epic"))?.attrs.epicIntegrationReview,
            review,
        );
        const { operatePlanFile } = await import("../../plan-store/index.ts");
        const fileEdited = await operatePlanFile(input.cwd, {
            path: projected.path,
            mode: "edit",
            oldText: "Deliver the family.",
            newText: "Deliver and inspect the family.",
        });
        if (
            !fileEdited ||
            !(await operatePlanFile(input.cwd, { path: projected.path, mode: "read" }))?.content?.includes(
                "Deliver and inspect the family.",
            )
        )
            throw new Error("Managed file edit did not reach its owner.");
        let rejectedCheckoutEdit = false;
        try {
            await operatePlanFile(input.cwd, {
                path: seedPath(input.cwd, "docs/plans/managed-epic.md"),
                mode: "write",
                content: "# Wrong owner",
            });
        } catch {
            rejectedCheckoutEdit = true;
        }
        if (!rejectedCheckoutEdit) throw new Error("Managed file tool wrote a checkout Plan.");
        const artifactStore = openPlanStoreForCheckout(input.cwd)!;
        const { artifacts } = artifactStore;
        const epicId = plans.identity.parse(projected.attrs.planId)!;
        const childId = plans.identity.parse(slice.attrs.planId)!;
        const initialEpicRevision = (await artifactStore.read(epicId)).revision;
        const firstReport = "# Integrated family report\n";
        const recordedReport = await artifacts.save(epicId, "integration-report.md", firstReport, initialEpicRevision);
        const report = await artifacts.read(epicId, "integration-report.md");
        if (
            report?.relativePath !== `plans/${epicId}/integration-report.md` ||
            report.body !== "# Integrated family report\n" ||
            (await readPlanResource(input.cwd, { planId: epicId, planName: "managed-epic" }, "integration-report.md"))
                .body !== report.body
        )
            throw new Error("Epic artifact lost canonical ownership.");
        const updatedReport = "# Integrated family report\n\nNew review findings.\n";
        const updatedArtifact = await artifacts.save(epicId, "integration-report.md", updatedReport, report.revision);
        let staleArtifactRejected = false;
        try {
            await artifacts.save(epicId, "integration-report.md", "# Stale report\n", report.revision);
        } catch (error) {
            staleArtifactRejected = error instanceof StalePlanWriteError;
        }
        let identicalStaleSaveRejected = false;
        try {
            await artifacts.save(epicId, "integration-report.md", firstReport, initialEpicRevision);
        } catch (error) {
            identicalStaleSaveRejected = error instanceof StalePlanWriteError;
        }
        if (
            !staleArtifactRejected ||
            !identicalStaleSaveRejected ||
            recordedReport.revision !== report.revision ||
            updatedArtifact.revision === report.revision ||
            (await artifacts.read(epicId, "integration-report.md"))?.body !== updatedReport
        )
            throw new Error("Managed Epic artifact accepted a stale save.");
        const qa = {
            childHeading: "Slice",
            checklistMarkdown: "Manual verification steps for managed-epic/slice\n- [ ] Inspect the integrated slice.",
        };
        let missingAttemptRejected = false;
        try {
            await artifacts.appendManualQaSection(epicId, childId, qa);
        } catch {
            missingAttemptRejected = true;
        }
        if (!missingAttemptRejected) throw new Error("Generated QA accepted a missing attempt.");
        await recordPlanEvent({
            cwd: input.cwd,
            planName: "managed-epic/slice",
            event: "review_approved",
            currentStatus: "draft",
        });
        await recordPlanEvent({
            cwd: input.cwd,
            planName: "managed-epic/slice",
            event: "readiness_passed",
            currentStatus: "approved",
        });
        await checkoutPlanAccess.withWorkflow(input.cwd, "managed-epic/slice", () =>
            reservePlanExecution("managed-epic/slice", { targetBranch: "epic/managed" }),
        );
        const competingQa = await Promise.all([
            artifacts.appendManualQaSection(epicId, childId, qa),
            artifacts.appendManualQaSection(epicId, childId, qa),
        ]);
        if (
            competingQa.filter(({ status }) => status === "recorded").length !== 1 ||
            competingQa.filter(({ status }) => status === "already_present").length !== 1 ||
            !(await artifacts.findManualQaSection(epicId, childId)).exists ||
            (await artifacts.appendManualQaSection(epicId, childId, qa)).status !== "already_present"
        )
            throw new Error("Generated QA did not retain its exact family attempt.");
        const { openPlanSharing, sharePlanForReview, pullPlanForRevision, pushPlanRevision } =
            await import("../../plan-store/index.ts");
        const { unsharePlan } = await import("../../cmd/plans/unshare.ts");
        const shared = await sharePlanForReview({
            cwd: input.cwd,
            target: "managed-epic/slice",
            planServer: input.collaborationUrl,
            projectSecrets: true,
        });
        if (
            !shared.reviewerUrl ||
            (await checkoutPlanDocuments.open(input.cwd).load("managed-epic/slice"))?.attrs.collaborationSpaceId !==
                shared.spaceId
        )
            throw new Error("Managed collaboration did not retain canonical ownership.");
        const collaborationOptions = { cwd: input.cwd, target: "managed-epic/slice", projectSecrets: true };
        const sharing = openPlanSharing({
            projectId: inspectedIdentity.identity.projectId,
        });
        const publicPull = await sharing.pull(childId);
        if (
            publicPull.planId !== childId ||
            publicPull.planName !== collaborationOptions.target ||
            publicPull.spaceId !== shared.spaceId ||
            publicPull.revision !== 1 ||
            publicPull.action !== "up-to-date"
        )
            throw new Error("Public pull did not read the bound managed Project and Plan.");
        const pulled = await pullPlanForRevision(collaborationOptions);
        if (pulled.spaceId !== shared.spaceId || pulled.revision !== 1 || pulled.action !== "up-to-date")
            throw new Error("Managed pull did not read the owner collaboration state.");
        let rejectedDuplicate = false;
        try {
            await pushPlanRevision(collaborationOptions);
        } catch (error) {
            if (!(error instanceof ProjectStorePreconditionError)) throw error;
            rejectedDuplicate = true;
        }
        if (!rejectedDuplicate || (await pullPlanForRevision(collaborationOptions)).revision !== 1)
            throw new Error("Managed push changed an unchanged shared revision.");
        // An external laptop editor changes real canonical bytes; the execution checkout remains uninvolved.
        await seedFile(
            seedPath(
                input.resources.personalOwner!.identity,
                ".wld/projects",
                inspectedIdentity.identity.projectId,
                "plans/managed-epic/slice/context.md",
            ),
            "# Slice\n\nLaptop-authored revision.\n",
        );
        const pushed = await pushPlanRevision(collaborationOptions);
        if (pushed.revision !== 2 || (await pullPlanForRevision(collaborationOptions)).revision !== 2)
            throw new Error("Managed push did not publish the owner's actual edited bytes.");
        const {
            parseCollaborationUrl,
            CollaborationClient,
            SYSTEM_COLLABORATION_FETCH,
            importContentKey,
            encryptJsonPayload,
            buildCollaborationUrl,
            openPlanServerConnection,
            MAINTAINER_SCOPE,
        } = await import("@runwield/plans/plan-server");
        const remoteMaintainer = parseCollaborationUrl(shared.maintainerUrl);
        const remoteEditor = new CollaborationClient({
            serverUrl: remoteMaintainer.serverUrl,
            bearerCapability: remoteMaintainer.bearerCapability,
            fetch: SYSTEM_COLLABORATION_FETCH,
        });
        const remoteBody = "# Slice\n\nAccepted remote revision.\n";
        const payloadCiphertext = await encryptJsonPayload(
            {
                planId: shared.planId,
                title: "Slice",
                metadata: { ...pulled.attrs, planId: shared.planId },
                body: remoteBody,
            },
            await importContentKey(remoteMaintainer.contentKey),
        );
        await remoteEditor.appendRevision(shared.spaceId, { expectedRevision: 3, payloadCiphertext });
        const nextPull = await sharing.pull(childId);
        if (
            nextPull.planId !== childId ||
            nextPull.action !== "updated" ||
            nextPull.revision !== 3 ||
            (await checkoutPlanDocuments.open(input.cwd).load("managed-epic/slice"))?.body !== remoteBody
        )
            throw new Error("A completed earlier pull concealed new remote feedback.");
        const externalPlanId = plans.identity.parse(crypto.randomUUID())!;
        const externalBody = "# Imported Plan\n\nPrepared outside the managed Project.\n";
        const connection = openPlanServerConnection(input.collaborationUrl);
        const prepared = await connection.prepareSharedSpace({
            planId: externalPlanId,
            title: "Imported Plan",
            metadata: { classification: "PLANNED_CHANGE", status: "draft" },
            body: externalBody,
        });
        const external = await connection.replaySharedSpace(prepared.createPayload, crypto.randomUUID());
        const maintainerLink = buildCollaborationUrl({
            serverUrl: input.collaborationUrl,
            spaceId: external.spaceId,
            contentKey: prepared.contentKey,
            bearerCapability: prepared.maintainerCapability,
            role: MAINTAINER_SCOPE,
        });
        const linkPull = await sharing.pullFromLink(maintainerLink, { preferredName: "external-review" });
        const linkPlan = await checkoutPlanDocuments.open(input.cwd).load("external-review");
        const repeatedImport = await sharing.pullFromLink(maintainerLink);
        if (
            linkPull.planId !== externalPlanId ||
            linkPull.action !== "created" ||
            linkPull.revision !== 1 ||
            linkPlan?.body !== externalBody ||
            linkPlan.attrs.collaborationSpaceId !== external.spaceId ||
            repeatedImport.planId !== externalPlanId ||
            repeatedImport.planName !== linkPull.planName ||
            repeatedImport.action !== "up-to-date"
        )
            throw new Error("Public link pull did not import and refresh the same managed Project Plan.");
        await unsharePlan({ cwd: input.cwd, target: externalPlanId, force: true });
        const originalPrompt = globalThis.prompt;
        let declined = false;
        try {
            globalThis.prompt = () => "no";
            try {
                await unsharePlan(collaborationOptions);
            } catch (error) {
                declined = error instanceof Error && error.message.includes("cancelled");
            }
            if (
                !declined ||
                !(await checkoutPlanDocuments.open(input.cwd).load("managed-epic/slice"))?.attrs.collaborationSpaceId
            )
                throw new Error("Declining managed unshare changed shared ownership.");
        } finally {
            globalThis.prompt = originalPrompt;
        }
        let unshared: Awaited<ReturnType<typeof unsharePlan>>;
        try {
            globalThis.prompt = () => "yes";
            unshared = await unsharePlan(collaborationOptions);
        } finally {
            globalThis.prompt = originalPrompt;
        }
        if (
            !unshared.localMetadataCleared ||
            !unshared.deletedSecretCount ||
            (await checkoutPlanDocuments.open(input.cwd).load("managed-epic/slice"))?.attrs.collaborationSpaceId
        )
            throw new Error("Managed unshare did not clear owner metadata and secrets.");
        const reopenedShare = await openPlanSharing({
            projectId: inspectedIdentity.identity.projectId,
        }).share(childId, { serverUrl: input.collaborationUrl });
        if (
            !reopenedShare.links?.reviewerUrl ||
            reopenedShare.planId !== childId ||
            (await checkoutPlanDocuments.open(input.cwd).load("managed-epic/slice"))?.attrs.collaborationSpaceId !==
                reopenedShare.spaceId
        )
            throw new Error("The Plan sharing opener did not bind the managed Project's Plan owner.");
        await unsharePlan({ cwd: input.cwd, target: childId, force: true });
        await authorCheckoutPlan(input.cwd, {
            planName: "recovery",
            contextMarkdown: "# Recover review\n",
            definition: { classification: "PLANNED_CHANGE", workKind: "FEATURE", targetBranch: "main" },
        });
        await recordPlanEvent({
            cwd: input.cwd,
            planName: "recovery",
            event: "review_approved",
            currentStatus: "draft",
        });
        await recordPlanEvent({
            cwd: input.cwd,
            planName: "recovery",
            event: "readiness_passed",
            currentStatus: "approved",
        });
        const recoveryAttempt = await checkoutPlanAccess.withWorkflow(input.cwd, "recovery", () =>
            reservePlanExecution("recovery", { targetBranch: "main" }),
        );
        const recoveryWorkflow = await openCheckoutWorkflow({
            cwd: input.cwd,
            planName: "recovery",
            projectId: inspectedIdentity.identity.projectId,
        });
        const recoveryExecution = (await recoveryWorkflow.startOrResume({ executionCheckout: input.cwd })).state;
        const { reconcilePlanExecutionBinding, resetPlanExecutionMetadata, restoreNonGitPlanExecution } =
            await import("../../plan-store/index.ts");
        if ((await reconcilePlanExecutionBinding(input.cwd, "recovery", recoveryAttempt)).legacyExecutionMode)
            throw new Error("Managed execution repair lost its Git mode.");
        const recreateSource = await checkoutPlanDocuments.open(input.cwd).load("recovery");
        if (!recreateSource) throw new Error("Recreation source is unavailable.");
        const recoveryPlanId = plans.identity.parse(recreateSource.attrs.planId);
        if (!recoveryPlanId) throw new Error("The recovery Plan is missing its identity.");
        const executionCheckout =
            recoveryExecution.executionCwd && projects.checkout.inspect(recoveryExecution.executionCwd);
        if (!executionCheckout || executionCheckout.kind !== "existing")
            throw new Error("The execution worktree is missing its Project identity.");
        await assertManagedBatchActivity(
            openHostProjectWorkflows(inspectedIdentity.identity.projectId, { admitted: executionCheckout.identity }),
            recoveryPlanId,
            childId,
            recoveryAttempt,
            input.cwd,
        );
        let nonGitRefused = false;
        try {
            await restoreNonGitPlanExecution(input.cwd, "recovery", recreateSource.revision);
        } catch {
            nonGitRefused = true;
        }
        if (!nonGitRefused) throw new Error("A Git attempt was changed to non-Git execution.");
        const { recreateManagedFixturePlan } = await import("./managed-recreate-fixture.ts");

        const { findById } = await import("@runwield/project-runtime/test-fixtures");
        const original = await findById(input.cwd, recoveryAttempt);
        if (!original) throw new Error("Original recreation attempt is unavailable.");
        const recreated = await recreateManagedFixturePlan(input.cwd, "recovery", "confirm");
        const nextAttempt = (
            await checkoutPlanAccess.withWorkflow(input.cwd, "recovery", () =>
                checkoutPlanAccess.captureExecutionContext("recovery"),
            )
        )?.packageAttemptId;
        const next = nextAttempt && (await findById(input.cwd, nextAttempt));
        if (
            recreated.confirmations !== 1 ||
            recreated.executions !== 1 ||
            !next ||
            next.id === recoveryAttempt ||
            next.path === original.path ||
            (await findById(input.cwd, recoveryAttempt))?.status !== "abandoned" ||
            (await checkoutPlanDocuments.open(input.cwd).load("recovery"))?.attrs.status !== "ready_for_work"
        )
            throw new Error(`Managed recreation failed: ${JSON.stringify(recreated)}`);
        await recoveryWorkflow.startOrResume({ executionCheckout: input.cwd });
        const recoveryBefore = await checkoutPlanDocuments.open(input.cwd).load("recovery");
        if (!recoveryBefore) throw new Error("Recovery Plan is unavailable.");
        const { reopenPlanReview, detachPlanExecution } = await import("../../plan-store/index.ts");
        let rejectedWrongAttempt = false;
        try {
            await reopenPlanReview(
                input.cwd,
                "recovery",
                crypto.randomUUID(),
                recoveryBefore.attrs.status,
                recoveryBefore.revision,
            );
        } catch {
            rejectedWrongAttempt = true;
        }
        if (
            !rejectedWrongAttempt ||
            (await checkoutPlanDocuments.open(input.cwd).load("recovery"))?.revision !== recoveryBefore.revision
        )
            throw new Error("Review reopening accepted another execution attempt.");
        await reopenPlanReview(input.cwd, "recovery", next.id, recoveryBefore.attrs.status, recoveryBefore.revision);
        const recoveredReview = await checkoutPlanDocuments.open(input.cwd).load("recovery");
        if (
            recoveredReview?.attrs.status !== "draft" ||
            (
                await checkoutPlanAccess.withWorkflow(input.cwd, "recovery", () =>
                    checkoutPlanAccess.captureExecutionContext("recovery"),
                )
            )?.packageAttemptId !== next.id
        )
            throw new Error("Review reopening lost the recreated execution.");
        let refusedActiveDetach = false;
        try {
            await detachPlanExecution(input.cwd, "recovery", recoveredReview.attrs.planId);
        } catch {
            refusedActiveDetach = true;
        }
        if (!refusedActiveDetach) throw new Error("Owner released an execution without abandonment evidence.");
        const { updateEntry } = await import("@runwield/project-runtime/test-fixtures");
        await updateEntry(input.cwd, next.id, { status: "abandoned" });
        await detachPlanExecution(input.cwd, "recovery", recoveredReview.attrs.planId);
        await recordPlanEvent({
            cwd: input.cwd,
            planName: "recovery",
            event: "review_approved",
            currentStatus: "draft",
        });
        await recordPlanEvent({
            cwd: input.cwd,
            planName: "recovery",
            event: "readiness_passed",
            currentStatus: "approved",
        });
        let replacement = await checkoutPlanAccess.withWorkflow(input.cwd, "recovery", () =>
            reservePlanExecution("recovery", { targetBranch: "main" }),
        );
        if (replacement === next.id) throw new Error("Proven abandonment did not release the recreated attempt.");
        await recoveryWorkflow.startOrResume({ executionCheckout: input.cwd });
        await updateEntry(input.cwd, replacement, { status: "abandoned" });
        const beforeReset = await checkoutPlanDocuments.open(input.cwd).load("recovery");
        await resetPlanExecutionMetadata(input.cwd, "recovery", "stop", beforeReset!.revision);
        if ((await checkoutPlanDocuments.open(input.cwd).load("recovery"))?.attrs.status !== "ready_for_work")
            throw new Error("Managed reset did not retain its recovery lifecycle.");
        const resetAttempt = replacement;
        replacement = await checkoutPlanAccess.withWorkflow(input.cwd, "recovery", () =>
            reservePlanExecution("recovery", { targetBranch: "main" }),
        );
        if (replacement === resetAttempt) throw new Error("Managed reset retained the abandoned reservation.");
        await recoveryWorkflow.startOrResume({ executionCheckout: input.cwd });
        await recordPlanEvent({
            cwd: input.cwd,
            planName: "recovery",
            event: "manual_user_verified",
            currentStatus: "in_progress",
            details: { userVerificationNote: "Fixture owner accepted this work." },
        });
        const userAccepted = await checkoutPlanDocuments.open(input.cwd).load("recovery");
        if (!userAccepted || userAccepted.attrs.status !== "user_verified" || userAccepted.attrs.verifiedAt)
            throw new Error("User verification fabricated Git publication confidence.");
        const { retainUserVerifiedPlan } = await import("../../plan-store/index.ts");
        await retainUserVerifiedPlan(input.cwd, "recovery", userAccepted.revision, replacement);
        if ((await checkoutPlanDocuments.open(input.cwd).load("recovery"))?.attrs.status !== "user_verified")
            throw new Error("User verification recovery lost its accepted status.");
        const {
            importPlans,
            importedPlanCopyChoice,
            readPlanSessionArtifact,
            collectArchivedPlanUnits,
            discoverPlanDocumentRoot,
            ensurePlanIdentity,
        } = await import("../../plan-store/index.ts");
        const externalImport = seedPath(input.cwd, "import-source.md");
        await seedFile(externalImport, "# Explicit external proposal\n\nPreserve source bytes.\n");
        const imported = await importPlans(input.cwd, externalImport);
        const importedAgain = await importPlans(input.cwd, externalImport);
        if (
            imported.planIds.length !== 1 ||
            importedAgain.planIds[0] !== imported.planIds[0] ||
            (await (await import("node:fs/promises")).readFile(externalImport, "utf8")) !==
                "# Explicit external proposal\n\nPreserve source bytes.\n"
        )
            throw new Error("Managed explicit import changed source bytes or identity.");
        const importedPlan = await checkoutPlanDocuments.open(input.cwd).load(imported.planIds[0]);
        if (
            !importedPlan ||
            !importedPlan.path.startsWith(input.resources.globalRoot) ||
            importedPlan.attrs.status !== "draft"
        )
            throw new Error("Explicit import did not produce an independent canonical draft.");
        if ((await ensurePlanIdentity(input.cwd, imported.planIds[0])).planId !== imported.planIds[0])
            throw new Error("Managed identity lookup fell back to the checkout.");
        if (
            (await discoverPlanDocumentRoot(input.cwd, importedPlan.path)).path !== input.cwd ||
            (await collectArchivedPlanUnits(input.cwd)).length
        )
            throw new Error("Managed discovery exposed checkout history as canonical state.");
        const artifact = await readPlanSessionArtifact(
            input.cwd,
            "docs/plans/managed-epic/integration-report.md",
            "epic-artifact",
        );
        if (!artifact.markdown.includes("Integrated family report"))
            throw new Error("Session artifact registration lost its personal owner.");
        if (!(await importedPlanCopyChoice(input.cwd, "docs/plans")))
            throw new Error("Managed import did not request its repository copy choice.");
        await importedPlanCopyChoice(input.cwd, "docs/plans", input.copyDocuments);
        if (await importedPlanCopyChoice(input.cwd, "docs/plans"))
            throw new Error("Managed repository copy choice was not retained.");
        const { archivePlansByStatus } = await import("../testing/plan-query-fixture.ts");
        const bulk = await archivePlansByStatus(input.cwd, "draft", { force: true });
        if (
            bulk.failed.length ||
            !["import-source", "managed-epic"].every((name) => bulk.archived.some((entry) => entry.name === name))
        )
            throw new Error(`Managed bulk archive lost its owner: ${JSON.stringify(bulk)}`);
        await restoreSavedPlan(input.cwd, imported.planIds[0]);
        const { runPlansDoctor } = await import("../../plan-store/index.ts");
        const diagnosis = await runPlansDoctor(input.cwd, false);
        if (
            diagnosis.issues.some((issue) =>
                ["package_integrity_error", "registry_plan_identity_mismatch", "registry_dangling_plan_id"].includes(
                    issue.kind,
                ),
            )
        )
            throw new Error(`Managed doctor misrouted Plan identity: ${JSON.stringify(diagnosis)}`);
        const replacementImport = await importPlans(input.cwd, "docs/plans/abandoned-original.md");
        if (!replacementImport.planIds.includes(abandonedPlanId))
            throw new Error("Explicit import changed the abandoned Plan identity.");
        await checkoutPlanAccess.withWorkflow(input.cwd, "abandoned-original", async () => {
            await recordPlanEvent({
                cwd: input.cwd,
                planName: "abandoned-original",
                event: "review_reopened",
            });
            for (const [event, currentStatus] of [
                ["review_approved", "draft"],
                ["readiness_passed", "approved"],
            ] as const)
                await recordPlanEvent({ cwd: input.cwd, planName: "abandoned-original", event, currentStatus });
            const replacement = await reservePlanExecution("abandoned-original", { targetBranch: "main" });
            if (replacement === seededAttempts.abandoned.id)
                throw new Error("Explicitly imported Plan reused its abandoned attempt.");
            const stillReserved = await reservePlanExecution("abandoned-original", {
                targetBranch: "main",
                suggestedAttemptId: crypto.randomUUID(),
            });
            if (stillReserved !== replacement) throw new Error("A live replacement reservation was replaced.");
        });
        let originalResumeRejected = false;
        let originalResumed = false;
        const abandonedHistoricalAccess: import("@runwield/plans/checkout-access").PlanAccess = JSON.parse(
            JSON.stringify({ identity: inspectedIdentity.identity, planId: abandonedPlanId, expectedRevision: 1 }),
        );
        try {
            await checkoutPlanAccess.resumeAttempt(
                input.cwd,
                abandonedHistoricalAccess,
                seededAttempts.abandoned.id,
                () => {
                    originalResumed = true;
                    return Promise.resolve();
                },
                "abandoned-original",
            );
        } catch {
            originalResumeRejected = true;
        }
        if (!originalResumeRejected || originalResumed)
            throw new Error("Replacement allowed the abandoned original to resume.");
        let completedSource = "docs/plans/retained.md";
        if (input.remoteTarget) {
            await fixtureGit(input.cwd, ["fetch", "origin", "main"]);
            await seedDirectory(seedPath(input.cwd, "published-import"));
            completedSource = seedPath(input.cwd, "published-import", "retained.md");
            const publishedSource = await (
                await import("@runwield/resources/process")
            ).captureForegroundProcess("git", {
                cwd: input.cwd,
                args: ["show", "origin/main:docs/plans/retained.md"],
            });
            if (!publishedSource.success) throw new Error("Published import source is unavailable.");
            await seedFile(completedSource, publishedSource.stdout);
        }
        if (input.recordParent) await importPlans(input.cwd, "docs/plans/retained-parent.md");
        const completedImport = await importPlans(input.cwd, completedSource);
        if (!completedImport.planIds.includes(retainedPlanId))
            throw new Error("Explicit import changed the published Plan identity.");
        await checkoutPlanAccess.withWorkflow(input.cwd, "retained", async () => {
            await recordPlanEvent({ cwd: input.cwd, planName: "retained", event: "review_reopened" });
            for (const [event, currentStatus] of [
                ["review_approved", "draft"],
                ["readiness_passed", "approved"],
            ] as const)
                await recordPlanEvent({ cwd: input.cwd, planName: "retained", event, currentStatus });
            const replacement = await reservePlanExecution("retained", { targetBranch: "main" });
            if (replacement === retainedAttempt.id)
                throw new Error("Explicitly imported Plan reused its published attempt.");
        });
        const invalidResumes: string[] = [];
        for (const [planName, savedAccess, oldAttemptId] of [
            ["abandoned-original", savedAbandonedAccess, seededAttempts.abandoned.id],
            ["retained", savedRetainedAccess, retainedAttempt.id],
        ] as const) {
            const beforeResume = await checkoutPlanDocuments.open(input.cwd).load(planName);
            let rejected = false;
            let resumed = false;
            try {
                await checkoutPlanAccess.resumeAttempt(
                    input.cwd,
                    savedAccess,
                    oldAttemptId,
                    () => {
                        resumed = true;
                        return Promise.resolve();
                    },
                    planName,
                );
            } catch {
                rejected = true;
            }
            if (
                !rejected ||
                resumed ||
                (await checkoutPlanDocuments.open(input.cwd).load(planName))?.revision !== beforeResume?.revision
            )
                invalidResumes.push(planName);
        }
        if (invalidResumes.length)
            throw new Error(`Saved managed continuation entered replacement attempts: ${invalidResumes.join(", ")}`);
        const { resolveProjectRuntimeLayout } = await import("@runwield/project-runtime/layout");
        const finalResult = {
            advancedCandidate,
            retainedRecordId,
            retainedPlanId,
            retainedAttemptId: retainedAttempt.id,
            retainedExecutionCwd: retainedAttempt.path,
            planId: plan.attrs.planId,
            attemptId,
            recordId: (await checkoutPlanDocuments.open(input.cwd).load("renamed-public-tool"))?.attrs.workRecord
                ?.recordId,
            executionCwd: execution.executionCwd,
            registryPath: resolveProjectRuntimeLayout(input.cwd).primary.worktreeRegistryPath,
            legacyRuntime: getRunWieldRuntimeDir(input.cwd),
            plans: await checkoutPlanDocuments.open(input.cwd).list(),
        };
        clear();
        let closedRejected = false;
        try {
            await checkoutPlanDocuments.open(input.cwd).list();
        } catch {
            closedRejected = true;
        }
        if (!closedRejected) throw new Error("Closed owner connection fell back to local data.");
        let historyUnavailable = false;
        try {
            await historyStore.list(historyPlanId);
        } catch {
            historyUnavailable = true;
        }
        if (!historyUnavailable) throw new Error("Disconnected history read selected the execution account.");
        const reconnected = await (
            await import("@runwield/resources/process")
        ).captureForegroundProcess(process.execPath, {
            cwd: input.cwd,
            args: [new URL("./managed-store-reconnect-client.ts", import.meta.url).pathname],
            stdinText:
                JSON.stringify({ ...input, planId: imported.planIds[0], expectedPath: importedPlan.path }) + "\n",
        });
        if (!reconnected.success)
            throw new Error(`Managed reconnect failed: ${new TextDecoder().decode(reconnected.stderr)}`);
        console.log(JSON.stringify(finalResult));
    } finally {
        clear();
    }
}
await executeManagedFixture();

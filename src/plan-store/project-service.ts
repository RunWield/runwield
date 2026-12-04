import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { prepareSequenceReview, snapshotSequenceReview } from "@runwield/plans/retained-plan-review";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { readOwnerDeliverySources } from "@runwield/plans/published-sources";
import { readRetainedManagedExecution } from "@runwield/plans/managed-retained-execution-files";
import { inspectLocalHomeStore, readLocalHomeStore } from "@runwield/plans/local-plan-owner";
import { currentPackageProject, currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import {
    HISTORY_PAGE_CHARS,
    isProjectStoreLifecycleMutation,
    type HistoryCursor,
    type PlanPushReplayAssertion,
    type PlanShareReplayAssertion,
    type ProjectStoreBinding,
    type ProjectStoreCollaborationCommand,
    type ProjectStoreCommand,
    type ProjectStoreDocument,
    type ProjectStoreLegacyUnshareResult,
    type ProjectStoreReply,
    type ProjectStoreReviewDecision,
    type ProjectStoreSequenceDecision,
    type StoreTextPage,
} from "@runwield/plans/project-store-wire";
import { PlanPushServerMismatchError, ProjectStorePreconditionError } from "@runwield/plans/store-errors";
import { adoptManagedExecutionReplacement, withManagedExecutionRecovery } from "@runwield/plans/managed-store-host";
import { assertSharedPlanWriteAllowed } from "@runwield/plans/collaboration-lock";
import { openShareAttemptJournal } from "@runwield/plans/share-attempt-journal";
import { PlanNotFoundError, StalePlanWriteError, type PlanAuthoringInput } from "@runwield/plans/store";
import { projects, type HomeProjectOwner } from "@runwield/projects";
import { plans } from "@runwield/plans";
import { isEpicArtifactName, normalizePlanServerUrl } from "@runwield/plans/format";
import type { PlanWorktreeExpectation } from "@runwield/plans/lifecycle";
import { readPlanActionWorktreeEvidence } from "@runwield/project-runtime/retained-registry";
import { openPlanStoreForCheckout, requirePlanId } from "./project-plans.ts";
import { authorCheckoutPlan, projectPlanAuthoring } from "@runwield/plans/project-plan-authoring";
import { projectPlanFiles } from "@runwield/plans/project-plan-files";
import { PlanPackageError } from "@runwield/plans/file-snapshots";
import { catalogPlanLifecycle } from "@runwield/plans/catalog-lifecycle";
import { archiveProjectCatalogPlan } from "./archiving.ts";
import { readPlanRecordingContext } from "./recording.ts";
import type { ManagedProjectStoreLaunch } from "../shared/remote/project-store-launch.ts";
import { confirmManagedPublication } from "./retained-proof.ts";

import {
    getGlobalSecretStoreLocation,
    getProjectSecretStoreLocation,
    resolveCompatibleSecretRecord,
} from "../shared/collaboration/secrets.ts";
import {
    createCollaborationClient,
    SharedSpaceGoneError,
    SYSTEM_COLLABORATION_FETCH,
    normalizeSharedSpaceMetadata,
} from "@runwield/plans/plan-server";
import {
    packageController,
    reservePlanExecution,
    readFrozenPlanExecutionDocuments,
    withPackageExecutionHost,
    type PlanExecutionHost,
} from "./workflows.ts";

import { planPublicationRecovery } from "@runwield/plans/publication-recovery";
import {
    inspectPreparedPackageRecord,
    reservePreparedPackageRecord,
    settlePreparedRecord,
} from "@runwield/plans/prepared-work-record";
import { generatePreparedPackageRecord } from "../shared/work-records/package-recording.ts";
import { findWorkRecordById } from "@runwield/plans/work-record-store";
import { workRecordFiles } from "@runwield/plans/work-record-files";
import { requestWorkspaceSearchRefresh } from "@runwield/resources/workspace-search-refresh";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT } from "@runwield/plans/work-record-mnemoteca";
import { settlePackageInPlace } from "./publication.ts";
import {
    listPlanPackages,
    readPlanPackageInput,
    readPlanPackagePublication,
    withPlanPackageCatalogDiscovery,
    withPlanPackageCatalogRead,
    type LoadedPlanPackage,
} from "@runwield/plans/package-storage";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { packageWorkflowLocks, selectedPackage } from "@runwield/plans/lifecycle-metadata";
import { recoverOwnerReviewAnswer } from "@runwield/plans/transition-journal";
import { projectPlanDocuments } from "@runwield/plans/project-plan-documents";
import { readPlanDocuments, savePlanProse } from "./documents.ts";
import { checkoutPlanUpdates } from "@runwield/plans/checkout-plan-updates";
import { recordProjectPlanEvent, recordManagedExecutionCheckpoint } from "./events.ts";
import {
    readCommittedReviewAnswer,
    individualReviewDocumentRevision,
    inspectOperationReceipt,
    planReviewAnswerDigest,
    operationDigest,
    operationHash,
    planOperationReceiptDirectory,
    readChildAuthoringResult,
    readPlanReviewOperationResult,
    readSequenceOperationResult,
    readSequenceReviewOperationResult,
    retainSequenceOperationResult,
    runReceiptedOperation,
    sequenceReviewDocumentRevision,
    type ReviewAnswerReceipt,
} from "@runwield/plans/operation-receipts";

interface ExecuteProjectStoreOptions {
    retainReviewAnswer?: boolean;
    shareAssertion?: PlanShareReplayAssertion;
    pushAssertion?: PlanPushReplayAssertion;
}

function reviewAnswerReceipt(
    binding: ProjectStoreBinding,
    command: ProjectStoreReviewDecision | ProjectStoreSequenceDecision,
): ReviewAnswerReceipt | undefined {
    if (command.kind === "sequence-decision") {
        const parent = command.documents[0];
        if (parent?.planId !== command.planId || parent.revision !== command.expectedRevision) return undefined;
    }
    const documentRevision =
        command.kind === "sequence-decision"
            ? sequenceReviewDocumentRevision(command.documents)
            : (command.reviewDocumentRevision ??
              individualReviewDocumentRevision(
                  command.expectedRevision,
                  command.controllerRevision ?? undefined,
                  command.sourceWorktree,
              ));
    return {
        binding,
        reference: {
            documentRevision,
            decisionDigest: planReviewAnswerDigest(command.decision),
            operationId: command.operationId,
            planId: command.planId,
        },
    };
}

function pageStoreText(serialized: string, cursor: HistoryCursor): StoreTextPage {
    const snapshot = operationHash(serialized);
    if ((cursor.offset && snapshot !== cursor.snapshot) || cursor.offset >= serialized.length)
        throw new Error("Project store data changed during inspection.");
    const text = serialized.slice(cursor.offset, cursor.offset + HISTORY_PAGE_CHARS);
    return { text, snapshot, complete: cursor.offset + text.length === serialized.length };
}

/** Prepared owner service. Only trusted local registration supplies the Project location. */
export class PreparedProjectStore {
    readonly binding: ProjectStoreBinding;
    private readonly cwd: string;
    private readonly homeOwner?: HomeProjectOwner;
    constructor(
        registration: string | HomeProjectOwner,
        private readonly execution?: PlanExecutionHost,
        private readonly launch?: ManagedProjectStoreLaunch,
        private readonly signal?: AbortSignal,
    ) {
        this.cwd = typeof registration === "string" ? registration : projects.home.storeLocation(registration);
        this.homeOwner = typeof registration === "string" ? undefined : registration;
        if (this.homeOwner) projects.home.assertStoreIdentity(this.homeOwner);
        const owner = this.homeOwner
            ? { kind: "local" as const, identity: this.homeOwner }
            : inspectLocalHomeStore(this.cwd);
        if (owner.kind !== "local") throw new Error("Project store registration requires an existing local owner.");
        if (
            execution &&
            (execution.projectId !== owner.identity.projectId ||
                execution.repositoryId !== owner.identity.repositoryId ||
                execution.personalOwner.kind !== "managed-remote" ||
                execution.personalOwner.identity !== owner.identity.personalOwner.identity ||
                !execution.repositoryRoot.startsWith("/") ||
                !execution.checkoutRoot.startsWith("/") ||
                !execution.checkoutId)
        )
            throw new Error("Execution host does not match the registered personal owner.");
        this.binding = Object.freeze({
            projectId: owner.identity.projectId,
            repositoryId: owner.identity.repositoryId,
            ownerId: operationHash(owner.identity.personalOwner.identity),
        });
    }
    private owner() {
        const owner = this.homeOwner
            ? (projects.home.assertStoreIdentity(this.homeOwner), { kind: "local" as const, identity: this.homeOwner })
            : inspectLocalHomeStore(this.cwd);
        if (
            owner.kind !== "local" ||
            owner.identity.projectId !== this.binding.projectId ||
            owner.identity.repositoryId !== this.binding.repositoryId ||
            operationHash(owner.identity.personalOwner.identity) !== this.binding.ownerId
        )
            throw new Error("Project store authority changed.");
        return owner.identity;
    }
    private async reviewWorktree(plan: LoadedPlanPackage): Promise<PlanWorktreeExpectation> {
        const { name, planId, workflow } = plan.metadata;
        const readEntry = async () => {
            if (!this.homeOwner) {
                const evidence = await readPlanActionWorktreeEvidence(this.cwd, planId);
                if (evidence.kind === "ok") return evidence.live;
                throw new ProjectStorePreconditionError(evidence.message);
            }
            const attempt = workflow?.attempt;
            if (!attempt) return null;
            if (!this.launch) throw new ProjectStorePreconditionError("Review execution evidence is unavailable.");
            const { proveManagedExecutionRecovery } = await import("../shared/remote/project-store-launch.ts");
            const { entry } = await proveManagedExecutionRecovery(
                this.launch,
                {
                    projectId: this.homeOwner.projectId,
                    repositoryId: this.homeOwner.repositoryId,
                    personalOwner: this.homeOwner.personalOwner.identity,
                    planId,
                    planName: name,
                    attemptId: attempt.attemptId,
                    purpose: "active",
                },
                this.signal,
            );
            return entry;
        };
        const entry = await readEntry();
        if (!entry) return { kind: "none" };
        if (entry.planId !== planId || !entry.baseBranch || !entry.baseRef || !entry.baseCommit)
            throw new ProjectStorePreconditionError("Review worktree base evidence is unavailable.");
        return {
            kind: "attempt",
            id: entry.id,
            planId: entry.planId,
            status: entry.status,
            branch: entry.branch,
            baseBranch: entry.baseBranch,
            baseRef: entry.baseRef,
            baseCommit: entry.baseCommit,
        };
    }
    async author(input: PlanAuthoringInput): Promise<ProjectStoreDocument> {
        const author = async () => {
            await authorCheckoutPlan(this.cwd, input);
            return await checkoutPlanAccess.withWorkflow(this.cwd, input.planName, async () => {
                const plan = await selectedPackage(input.planName);
                const document = await readPlanDocuments(plan.metadata.planId);
                return {
                    planId: document.planId,
                    resource: document.resource,
                    revision: document.revision,
                    body: document.body,
                    writable: document.writable,
                };
            });
        };
        return this.homeOwner ? await projects.home.withOwner(this.homeOwner, author) : await author();
    }
    async execute(command: ProjectStoreCommand, options?: ExecuteProjectStoreOptions): Promise<ProjectStoreReply> {
        const execute = () => this.executeAdmitted(command, options);
        const run = () => (this.homeOwner ? projects.home.withOwner(this.homeOwner, execute) : execute());
        return this.execution ? await withPackageExecutionHost(this.execution, run) : await run();
    }
    private async executeAdmitted(
        command: ProjectStoreCommand,
        options?: ExecuteProjectStoreOptions,
    ): Promise<ProjectStoreReply> {
        const { retainReviewAnswer, shareAssertion, pushAssertion } = options ?? {};
        const owner = this.owner();
        const directory = planOperationReceiptDirectory(owner);
        if (command.kind === "check-review-source") {
            const reviewSourceMatches = await withPlanPackageCatalogRead(owner, async () => {
                const target = { planId: command.planId };
                const plans = projectPlanFiles.forOwner(owner);
                try {
                    const plan = await plans.select(target, target);
                    await plans.assertManagedReviewSource(
                        target,
                        target,
                        {
                            revision: command.expectedRevision,
                            status: command.sourceStatus,
                            markdown: command.sourceMarkdown,
                            controllerRevision: command.controllerRevision,
                            input: command.input,
                            sourceWorktree: command.sourceWorktree,
                            currentWorktree: await this.reviewWorktree(plan),
                        },
                        "exact",
                    );
                    return true;
                } catch (error) {
                    if (error instanceof ProjectStorePreconditionError) return false;
                    throw error;
                }
            });
            return { binding: this.binding, result: { reviewSourceMatches } };
        }
        if (command.kind === "lookup-review-decision" || command.kind === "resume-review-decision") {
            const { planId, reviewOperationId, documentRevision, decisionDigest } = command;
            const reference = { planId, operationId: reviewOperationId, documentRevision, decisionDigest };
            const resume = command.kind === "resume-review-decision";
            const answer = resume
                ? await recoverOwnerReviewAnswer(owner, this.binding, reference)
                : await withPlanPackageCatalogRead(owner, () =>
                      Promise.resolve(readCommittedReviewAnswer(directory, this.binding, reference)),
                  );
            return {
                binding: this.binding,
                result: {
                    reviewCommitted: answer !== undefined,
                    ...(resume && answer && { answer: { ...answer, reference } }),
                },
            };
        }
        const result = await readLocalHomeStore(
            this.cwd,
            async () => {
                const identity = currentPackageProject();
                if (command.kind === "inspect-owner") {
                    const catalog = await listPlanPackages(owner, true);
                    return {
                        ownerDiagnostics: catalog.issues.map((issue) => ({
                            kind: "package_integrity_error",
                            message: issue.message,
                        })),
                    };
                }
                if (command.kind === "repair-owner")
                    return await withPlanPackageCatalogDiscovery(owner, () =>
                        runReceiptedOperation(
                            directory,
                            command.operationId,
                            operationDigest(JSON.stringify({ binding: this.binding, command })),
                            owner.projectId,
                            async () => {
                                await (await import("@runwield/plans/package-storage")).recoverPlanPackages(owner);
                                return {
                                    revision: operationDigest(JSON.stringify(await listPlanPackages(owner, true))),
                                };
                            },
                            true,
                        ),
                    );
                if (command.kind === "read-import-result")
                    return {
                        importResult: await (
                            await import("@runwield/plans/package-storage")
                        ).readManagedPlanImportResult(owner, command.operationId),
                    };
                if (command.kind === "import-plans") {
                    if (!this.homeOwner || !this.launch)
                        throw new Error("Managed import requires its trusted execution launcher.");
                    return await withPlanPackageCatalogDiscovery(owner, () =>
                        runReceiptedOperation(
                            directory,
                            command.operationId,
                            operationDigest(JSON.stringify({ binding: this.binding, command })),
                            owner.projectId,
                            async () => {
                                const imported = await (
                                    await import("./import-packages.ts")
                                ).importManagedPlanPackages(
                                    owner,
                                    command.selection,
                                    {
                                        launch: this.launch!,
                                        operationId: command.operationId,
                                        signal: this.signal,
                                    },
                                    command.includeArchived ? { includeArchived: true } : {},
                                );
                                if ("message" in imported) throw new Error(imported.message);
                                return { revision: operationDigest(JSON.stringify(imported)) };
                            },
                            true,
                        ),
                    );
                }
                if (command.kind === "settle-prune-copies")
                    return {
                        pruneResult: await (
                            await import("./retention.ts")
                        ).settlePruneCopies(this.cwd, command.target, command.token),
                    };
                if (command.kind === "preview-retention" || command.kind === "confirm-retention") {
                    const retention = await import("./retention.ts");
                    const context = async () => {
                        if (!this.homeOwner) return await retention.readExecutionRetention(this.cwd);
                        if (!this.launch) throw new Error("Managed prune needs its bound execution repository.");
                        return await (
                            await import("../shared/remote/project-store-launch.ts")
                        ).readManagedRetentionContext(this.launch, this.binding, this.signal);
                    };
                    if (command.kind === "preview-retention")
                        return {
                            retentionPage: pageStoreText(
                                JSON.stringify(await retention.localRetentionPreview(this.cwd, context)),
                                command,
                            ),
                        };
                    return {
                        pruneResult: await retention.localConfirmRetention(
                            this.cwd,
                            command.target,
                            command.token,
                            context,
                        ),
                    };
                }
                const checkoutDocuments = checkoutPlanDocuments.open(this.cwd);
                if (command.kind === "list-plan-documents") return { plans: await checkoutDocuments.listSaved() };
                if (command.kind === "read-workflow-attempts") {
                    const { readOwnerWorkflowAttempts } = await import("@runwield/plans/workflow-observations");
                    return { workflowAttempts: await readOwnerWorkflowAttempts(owner, command.planIds) };
                }
                if (command.kind === "list-plans") return { plans: await checkoutDocuments.list() };
                if (command.kind === "resolve-plan") return { plan: await checkoutDocuments.saved(command.reference) };
                if (
                    command.kind === "read-retained-family-controller" ||
                    command.kind === "checkpoint-retained-family-controller"
                ) {
                    if (!this.homeOwner || !this.launch)
                        throw new Error("Retained family requires its trusted personal owner.");
                    const family = await import("./retained-family.ts");
                    if (command.kind === "read-retained-family-controller")
                        return {
                            familyController: await family.readManagedFamilyController(
                                this.homeOwner,
                                this.launch,
                                command,
                                this.signal,
                            ),
                        };
                    return await family.checkpointManagedFamilyController(
                        this.homeOwner,
                        this.launch,
                        command,
                        this.signal,
                    );
                }
                if (command.kind === "unshare-preview")
                    return {
                        unsharePreview: await (
                            await import("./collaboration/unshare.ts")
                        ).previewOwnedPlanUnshare(this.cwd, command.options, command.options.planId),
                    };
                if (command.kind === "recover-legacy-unshare")
                    return await withPlanPackageCatalogDiscovery(owner, async () => {
                        const receipts = await import("@runwield/plans/collaboration-operation-receipts");
                        const { operationId, options, planId: requestedPlanId, reference } = command;
                        const original = {
                            kind: "collaboration",
                            operationId,
                            intent: { action: "unshare", options },
                        } as const satisfies ProjectStoreCollaborationCommand;
                        const digest = operationDigest(JSON.stringify({ binding: this.binding, command: original }));
                        const retirement = operationDigest(JSON.stringify({ retiredLegacyUnshare: digest }));
                        const originalReceipt = inspectOperationReceipt(
                            directory,
                            operationId,
                            owner.projectId,
                            digest,
                        );
                        const uncertain = { legacyUnshare: { status: "uncertain" } } as const;
                        const retired = { legacyUnshare: { status: "retired" } } as const;
                        const retained = receipts.inspectCollaborationOperationResult(directory, operationId);
                        const mutation = receipts.inspectCollaborationMutation(directory, operationId);
                        const evidence = retained ?? mutation?.result;
                        if (evidence) {
                            if (evidence.action !== "unshare") throw new Error("Collaboration action changed.");
                            const value = evidence.value;
                            const planId = plans.identity.parse(value.planId);
                            if (!planId || ![planId, value.planName].includes(options.target))
                                throw new Error("Retained unshare belongs to a different Plan.");
                            if (
                                options.planServer !== undefined &&
                                normalizePlanServerUrl(options.planServer) !== value.serverUrl
                            )
                                throw new Error("Retained unshare belongs to a different Plan Server.");
                            const matches =
                                requestedPlanId !== undefined
                                    ? requestedPlanId === planId
                                    : [options.target, planId, value.planName].includes(reference);
                            if (!matches) return uncertain;
                            if (originalReceipt.status === "completed") {
                                const result = receipts.readCollaborationOperationResult(
                                    directory,
                                    operationId,
                                    owner.projectId,
                                    digest,
                                );
                                if (result.action !== "unshare") throw new Error("Collaboration action changed.");
                                return {
                                    legacyUnshare: { status: "completed", value: result.value },
                                } satisfies ProjectStoreLegacyUnshareResult;
                            }
                            if (originalReceipt.status !== "pending") return uncertain;
                            const outcome = await runReceiptedOperation(
                                directory,
                                operationId,
                                digest,
                                owner.projectId,
                                async () => {
                                    if (!retained) {
                                        const recovered = await (
                                            await import("./collaboration/operation-state.ts")
                                        ).recoverCollaborationMutation(
                                            this.cwd,
                                            directory,
                                            operationId,
                                            original.intent,
                                            planId,
                                        );
                                        if (recovered?.action !== "unshare")
                                            throw new Error("Unshare recovery evidence is unavailable.");
                                    }
                                    return { revision: operationDigest(JSON.stringify(evidence)) };
                                },
                                true,
                            );
                            if (outcome.status !== "completed") return uncertain;
                            return {
                                legacyUnshare: { status: "completed", value },
                            } satisfies ProjectStoreLegacyUnshareResult;
                        }
                        const retireIfUnstarted = reference !== undefined && reference === options.target;
                        if (!retireIfUnstarted) return uncertain;
                        if (originalReceipt.status === "completed")
                            return originalReceipt.revision === retirement ? retired : uncertain;
                        if (receipts.collaborationNetworkEffectStarted(directory, operationId)) return uncertain;
                        // Retire stale approval under the catalog lock even when registration preceded the interruption.
                        const outcome = await runReceiptedOperation(
                            directory,
                            operationId,
                            digest,
                            owner.projectId,
                            () => Promise.resolve({ revision: retirement }),
                            true,
                        );
                        if (outcome.status !== "completed" || outcome.revision !== retirement)
                            throw new Error("Legacy unshare retirement is unavailable.");
                        return retired;
                    });
                if (command.kind === "read-collaboration-result") {
                    const receipts = await import("@runwield/plans/collaboration-operation-receipts");
                    const collaborationResult = receipts.readCollaborationOperationResult(
                        directory,
                        command.operationId,
                        owner.projectId,
                    );
                    if (collaborationResult.action === "push")
                        await (
                            await import("./collaboration/operation-state.ts")
                        ).assertRetainedPushResult(
                            collaborationResult.value,
                            undefined,
                            receipts.inspectCollaborationMutation(directory, command.operationId),
                        );
                    return { collaborationResult };
                }
                if (command.kind === "inspect-push-identity") {
                    const receipts = await import("@runwield/plans/collaboration-operation-receipts");
                    const retained = receipts.inspectCollaborationOperationResult(directory, command.operationId);
                    const mutation = receipts.inspectCollaborationMutation(directory, command.operationId);
                    const accepted = retained ?? mutation?.result;
                    const planId =
                        accepted?.action === "push"
                            ? await (
                                  await import("./collaboration/operation-state.ts")
                              ).assertRetainedPushResult(accepted.value, undefined, mutation)
                            : null;
                    return {
                        pushPlanId: planId,
                        pushEffectStarted: receipts.collaborationNetworkEffectStarted(directory, command.operationId),
                    };
                }
                if (command.kind === "inspect-share-identity") {
                    const receipts = await import("@runwield/plans/collaboration-operation-receipts");
                    const result = receipts.inspectCollaborationOperationResult(directory, command.operationId);
                    const mutation = receipts.inspectCollaborationMutation(directory, command.operationId);
                    const planId =
                        result?.action === "share" || result?.action === "share-gone"
                            ? result.value.planId
                            : mutation?.action === "share"
                              ? mutation.planId
                              : undefined;
                    return {
                        sharePlanId: plans.identity.parse(planId) ?? null,
                        shareEffectStarted: receipts.collaborationNetworkEffectStarted(directory, command.operationId),
                    };
                }
                if (command.kind === "collaboration")
                    return await withPlanPackageCatalogDiscovery(owner, async () => {
                        const receipts = await import("@runwield/plans/collaboration-operation-receipts");
                        if (shareAssertion) {
                            // The receipt runner returns completed operations without entering recovery.
                            const completed = receipts.inspectCollaborationOperationResult(
                                directory,
                                command.operationId,
                            );
                            if (completed?.action === "share") {
                                const { assertOwnedPlanShareResult } = await import("./collaboration/sharing.ts");
                                assertOwnedPlanShareResult(
                                    completed.value,
                                    shareAssertion.planId,
                                    shareAssertion.serverUrl,
                                );
                            }
                        }
                        const expectedPlanId = command.planId ?? pushAssertion?.planId ?? shareAssertion?.planId;
                        const pushUsesCurrentWire = command.planId !== undefined || pushAssertion !== undefined;
                        if (command.intent.action === "push") {
                            // A completed operation bypasses the recovery callback.
                            const completed = receipts.inspectCollaborationOperationResult(
                                directory,
                                command.operationId,
                            );
                            if (completed) {
                                if (completed.action !== "push") throw new Error("Collaboration action changed.");
                                await (
                                    await import("./collaboration/operation-state.ts")
                                ).assertRetainedPushResult(
                                    completed.value,
                                    expectedPlanId ?? command.intent.options.planId,
                                    receipts.inspectCollaborationMutation(directory, command.operationId),
                                    command.intent.options.planServer,
                                );
                                if (
                                    pushAssertion?.serverUrl !== undefined &&
                                    normalizePlanServerUrl(pushAssertion.serverUrl) !== completed.value.serverUrl
                                )
                                    throw new PlanPushServerMismatchError();
                            }
                        }
                        const outcome = await runReceiptedOperation(
                            directory,
                            command.operationId,
                            operationDigest(JSON.stringify({ binding: this.binding, command })),
                            owner.projectId,
                            async (recovering) => {
                                if (recovering) {
                                    const retained = receipts.inspectCollaborationOperationResult(
                                        directory,
                                        command.operationId,
                                    );
                                    if (retained) {
                                        if (
                                            command.intent.action === "unshare" &&
                                            expectedPlanId !== undefined &&
                                            (retained.action !== "unshare" || retained.value.planId !== expectedPlanId)
                                        )
                                            throw new Error("The Plan owner returned a different unshare.");
                                        if (command.intent.action === "pull") {
                                            if (retained.action !== "pull")
                                                throw new Error("Collaboration action changed.");
                                            const { assertOwnedPlanPullResult } =
                                                await import("./collaboration/pull.ts");
                                            assertOwnedPlanPullResult(
                                                command.intent.options,
                                                retained.value,
                                                command.planId,
                                            );
                                        }
                                        if (command.intent.action === "share") {
                                            if (retained.action !== "share" && retained.action !== "share-gone")
                                                throw new Error("Collaboration action changed.");
                                            const { planId } = retained.value;
                                            if (!plans.identity.isValid(planId))
                                                throw new Error("Plan sharing requires a durable Plan ID.");
                                            const expected =
                                                command.planId ??
                                                command.intent.options.planId ??
                                                shareAssertion?.planId;
                                            if (expected !== undefined && expected !== planId)
                                                throw new Error("The Plan owner returned a different Plan.");
                                            if (retained.action === "share") {
                                                const { assertOwnedPlanShareResult } =
                                                    await import("./collaboration/sharing.ts");
                                                assertOwnedPlanShareResult(
                                                    retained.value,
                                                    planId,
                                                    shareAssertion?.serverUrl ??
                                                        (command.intent.options.planId === undefined
                                                            ? undefined
                                                            : command.intent.options.planServer),
                                                );
                                            }
                                            const receipt =
                                                retained.action === "share-gone"
                                                    ? { requestId: retained.requestId }
                                                    : {
                                                          serverUrl: retained.value.serverUrl,
                                                          spaceId: retained.value.spaceId,
                                                      };
                                            await openShareAttemptJournal(owner).settle(planId, receipt);
                                        }
                                        return { revision: operationDigest(JSON.stringify(retained)) };
                                    }
                                    if (command.intent.action === "push" && pushAssertion?.serverUrl !== undefined) {
                                        const mutation = receipts.inspectCollaborationMutation(
                                            directory,
                                            command.operationId,
                                        );
                                        if (
                                            mutation?.result.action === "push" &&
                                            normalizePlanServerUrl(pushAssertion.serverUrl) !==
                                                mutation.result.value.serverUrl
                                        )
                                            throw new PlanPushServerMismatchError();
                                    }
                                    const recovered = await (
                                        await import("./collaboration/operation-state.ts")
                                    ).recoverCollaborationMutation(
                                        this.cwd,
                                        directory,
                                        command.operationId,
                                        command.intent,
                                        expectedPlanId,
                                        shareAssertion?.serverUrl,
                                    );
                                    if (recovered) return { revision: operationDigest(JSON.stringify(recovered)) };
                                    // Current unshare rechecks the original approval before an atomic conditional delete.
                                    const guardedUnshare =
                                        command.intent.action === "unshare" && expectedPlanId !== undefined;
                                    if (
                                        !guardedUnshare &&
                                        receipts.collaborationNetworkEffectBlocksRetry(directory, command.operationId)
                                    )
                                        throw new Error(
                                            "Collaboration has an ambiguous external request; repeating it could create another remote effect.",
                                        );
                                }
                                const operations = await import("./collaboration/operations.ts");
                                const result = await operations
                                    .executeCollaborationIntent(
                                        this.cwd,
                                        command.intent,
                                        expectedPlanId,
                                        shareAssertion?.serverUrl,
                                        pushAssertion?.serverUrl,
                                    )
                                    .catch((error) => {
                                        if (error instanceof SharedSpaceGoneError) {
                                            const gone = receipts.inspectCollaborationOperationResult(
                                                directory,
                                                command.operationId,
                                            );
                                            if (gone?.action === "share-gone") return gone;
                                        }
                                        if (
                                            command.intent.action === "share" &&
                                            command.planId !== undefined &&
                                            !shareAssertion &&
                                            !receipts.collaborationNetworkEffectStarted(directory, command.operationId)
                                        )
                                            throw new ProjectStorePreconditionError(
                                                "Plan sharing was refused before publication.",
                                            );
                                        if (error instanceof PlanPushServerMismatchError) throw error;
                                        if (
                                            command.intent.action === "unshare" &&
                                            expectedPlanId !== undefined &&
                                            error instanceof PlanNotFoundError
                                        )
                                            throw new ProjectStorePreconditionError(
                                                "The approved Plan is no longer active.",
                                            );
                                        if (
                                            command.intent.action === "push" &&
                                            pushUsesCurrentWire &&
                                            !receipts.collaborationNetworkEffectStarted(directory, command.operationId)
                                        )
                                            throw new ProjectStorePreconditionError(
                                                "Plan push was refused before publication.",
                                            );
                                        throw error;
                                    });
                                receipts.retainCollaborationOperationResult(result);
                                return { revision: operationDigest(JSON.stringify(result)) };
                            },
                            true,
                        );
                        if (outcome.status !== "completed") return outcome;
                        const push = command.intent.action === "push" && pushUsesCurrentWire;
                        const unshare = command.intent.action === "unshare" && command.planId !== undefined;
                        if (!push && !unshare) return outcome;
                        const result = receipts.readCollaborationOperationResult(
                            directory,
                            command.operationId,
                            owner.projectId,
                        );
                        if (result.action !== command.intent.action) throw new Error("Collaboration action changed.");
                        const digest = operationDigest(JSON.stringify(result));
                        return push
                            ? { ...outcome, pushResultDigest: digest }
                            : { ...outcome, unshareResultDigest: digest };
                    });
                if (
                    command.kind === "create-plan" ||
                    command.kind === "revise-plan" ||
                    command.kind === "author-plan"
                ) {
                    const authoring = projectPlanAuthoring.forOwner(owner, this.cwd);
                    if (command.kind === "create-plan") return await authoring.createPlan(command);
                    if (command.kind === "revise-plan") return await authoring.revisePlan(command);
                    // Keep the historical command intact so its request digest and Plan ID still match.
                    return command.input.expectedRevision === undefined
                        ? await authoring.createPlan(command)
                        : await authoring.revisePlan(command);
                }
                if (command.kind === "read-authoring-result") {
                    const document = projectPlanAuthoring
                        .forOwner(owner, this.cwd)
                        .readResult(command.authoringOperationId, command.planId, command.revision);
                    return { authoringPage: document ? pageStoreText(JSON.stringify(document), command) : null };
                }
                if (command.kind === "read-sequence-result")
                    return command.projection === "review"
                        ? {
                              sequenceReview: readSequenceReviewOperationResult(
                                  directory,
                                  command.operationId,
                                  requirePlanId(command.planId),
                              ),
                          }
                        : {
                              sequenceResult: readSequenceOperationResult(
                                  directory,
                                  command.operationId,
                                  command.planId,
                              ),
                          };
                if (command.kind === "read-children-result")
                    return {
                        children: readChildAuthoringResult(directory, command.operationId, command.planId),
                    };
                if (command.kind === "settle-retained-record") {
                    if (!this.homeOwner || !this.launch)
                        throw new Error("Retained recording requires its trusted owner.");
                    return await withPlanPackageCatalogDiscovery(owner, () =>
                        runReceiptedOperation(
                            directory,
                            command.operationId,
                            operationDigest(JSON.stringify({ binding: this.binding, command })),
                            command.planId,
                            async () => {
                                const warning = await (
                                    await import("./retained-recording.ts")
                                ).settleRetainedRecord(
                                    this.homeOwner!,
                                    this.launch!,
                                    command.planId,
                                    command.attemptId,
                                    this.signal,
                                );
                                if (warning) throw new Error(warning);
                                return { revision: command.expectedRevision };
                            },
                        ),
                    );
                }
                if (command.kind === "read-retained-recording") {
                    if (!this.homeOwner || !this.launch)
                        throw new Error("Retained recording requires its trusted owner.");
                    return {
                        retainedRecording:
                            (await (
                                await import("./retained-recording.ts")
                            ).readRetainedRecordingContext(
                                this.homeOwner,
                                this.launch,
                                command.reference,
                                command.pendingPublication,
                                command.attemptId,
                                this.signal,
                            )) ?? null,
                    };
                }
                if (command.kind === "prepare-retained-record") {
                    if (!this.homeOwner || !this.launch)
                        throw new Error("Retained recording requires its trusted owner.");
                    return await withPlanPackageCatalogDiscovery(owner, () =>
                        runReceiptedOperation(
                            directory,
                            command.operationId,
                            operationDigest(JSON.stringify({ binding: this.binding, command })),
                            command.planId,
                            () =>
                                import("./retained-recording.ts").then(({ prepareRetainedRecord }) =>
                                    prepareRetainedRecord(
                                        this.homeOwner!,
                                        this.launch!,
                                        command.planId,
                                        command.attemptId,
                                        command.expectedRevision,
                                        command.pendingPublication,
                                        command.sections,
                                        this.signal,
                                    ),
                                ),
                        ),
                    );
                }
                if (command.kind === "settle-retained-abandonment") {
                    if (!this.homeOwner || !this.launch)
                        throw new Error("Retained abandonment requires its trusted owner.");
                    return await (
                        await import("./retained-managed-execution.ts")
                    ).settleRetainedManagedAbandonment(this.homeOwner, command, this.launch, this.signal);
                }
                if (command.kind === "settle-retained-cleanup") {
                    if (!this.homeOwner || !this.launch)
                        throw new Error("Retained cleanup requires its trusted owner and launcher.");
                    return await (
                        await import("./retained-managed-execution.ts")
                    ).settleRetainedManagedCleanup(this.homeOwner, command, this.launch, this.signal);
                }
                if (command.kind === "checkpoint-retained-execution") {
                    if (!this.homeOwner) throw new Error("Retained checkpoint requires its home owner.");
                    const { checkpointRetainedManagedExecution } = await import("./retained-managed-execution.ts");
                    return await checkpointRetainedManagedExecution(this.homeOwner, command, this.launch, this.signal);
                }
                if (command.kind === "read-retained-execution") {
                    if (!this.homeOwner) throw new Error("Retained remote execution requires its home owner.");
                    return {
                        retainedExecution:
                            (await readRetainedManagedExecution(
                                this.homeOwner,
                                command.reference,
                                command.attemptId || undefined,
                            )) ?? null,
                    };
                }
                if (command.kind === "list-history" || command.kind === "show-history") {
                    const { localPlanHistory } = await import("@runwield/plans/local-history");
                    if (!identity) throw new Error("Plan history requires an admitted Plan.");
                    const history = localPlanHistory.forOwner(identity, this.cwd);
                    // Existing clients can still send a name. Bound callers send only a durable ID.
                    const planId = command.planId ?? (await history.resolve(command.reference));
                    if (!plans.identity.isValid(planId)) throw new Error("Invalid Plan identity.");
                    const serialized = JSON.stringify(
                        command.kind === "list-history"
                            ? await history.list(planId)
                            : await history.read(planId, command.version),
                    );
                    return { historyPage: pageStoreText(serialized, command) };
                }
                if (command.kind === "restore-history") {
                    const { planId } = command;
                    if (!plans.identity.isValid(planId)) throw new Error("Invalid Plan identity.");
                    return await withPlanPackageCatalogDiscovery(owner, () =>
                        runReceiptedOperation(
                            directory,
                            command.operationId,
                            operationDigest(JSON.stringify({ binding: this.binding, command })),
                            command.planId,
                            async () => {
                                const { localPlanHistory } = await import("@runwield/plans/local-history");
                                if (!identity) throw new Error("Plan history requires an admitted Plan.");
                                const revision = await localPlanHistory
                                    .forOwner(identity, this.cwd)
                                    .restore(planId, command.version, command.expectedRevision);
                                return { revision };
                            },
                        ),
                    );
                }
                if (command.kind === "archive-catalog") return { archives: await checkoutDocuments.archives() };
                if (command.kind === "read-archive")
                    return { archived: await checkoutDocuments.archived(command.reference) };
                if (command.kind === "plan-resource-catalog")
                    return { resourceCatalog: await checkoutDocuments.catalog() };
                if (command.kind === "create-project-work-record")
                    return await withPlanPackageCatalogDiscovery(owner, async () => {
                        const records = workRecordFiles.forOwner(owner).workRecords;
                        const operation = {
                            operationId: command.operationId,
                            digest: operationDigest(JSON.stringify({ binding: this.binding, command })),
                        };
                        const receipt = await runReceiptedOperation(
                            directory,
                            operation.operationId,
                            operation.digest,
                            owner.projectId,
                            async () => {
                                const { attrs, markdown, relativePath } = await records.createOperationRecord(
                                    command.input,
                                    operation,
                                );
                                await requestWorkspaceSearchRefresh(this.cwd);
                                return {
                                    recordId: attrs.recordId,
                                    revision: operationDigest(JSON.stringify({ markdown, relativePath })),
                                };
                            },
                        );
                        const record = await records.readOperationRecord(operation);
                        if (!record || receipt.status !== "completed")
                            throw new Error("Completed Work Record creation evidence is unavailable.");
                        const createdRecord = { markdown: record.markdown, relativePath: record.relativePath };
                        if (
                            receipt.recordId !== record.attrs.recordId ||
                            receipt.revision !== operationDigest(JSON.stringify(createdRecord))
                        )
                            throw new Error("Completed Work Record creation evidence changed.");
                        return { operationId: operation.operationId, createdRecord };
                    });
                if (command.kind === "record-catalog")
                    return { recordResources: await workRecordFiles.forOwner(owner).list({ createDir: false }) };
                if (command.kind === "record-query")
                    return {
                        recordSearch: await workRecordIndex.search(this.cwd, command.query, {
                            limit: command.limit,
                            accessMode: command.accessMode,
                            mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                        }),
                    };
                if (command.kind === "review-decision")
                    return await withPlanPackageCatalogDiscovery(owner, async () => {
                        const receipt = await runReceiptedOperation(
                            directory,
                            command.operationId,
                            operationDigest(JSON.stringify({ binding: this.binding, command })),
                            command.planId,
                            async () => {
                                const target = { planId: command.planId };
                                const name = (await selectedPackage(target)).metadata.name;
                                const { applySharedPlanReviewDecision } = await import("./review.ts");
                                const reviewed = await checkoutPlanAccess.withWorkflow(this.cwd, name, () =>
                                    packageWorkflowLocks([target], async () => {
                                        const plan = await selectedPackage(target);
                                        const currentWorktree = await this.reviewWorktree(plan);
                                        await projectPlanFiles
                                            .forOwner(owner)
                                            .assertManagedReviewSource(target, currentPackageSelection()!, {
                                                revision: command.expectedRevision,
                                                status: command.sourceStatus,
                                                markdown: command.sourceMarkdown,
                                                controllerRevision: command.controllerRevision,
                                                input: command.input,
                                                sourceWorktree: command.sourceWorktree,
                                                currentWorktree,
                                            });
                                        const document = await checkoutDocuments.load(name);
                                        if (!document)
                                            throw new ProjectStorePreconditionError("Reviewed Plan is unavailable.");
                                        return await applySharedPlanReviewDecision({
                                            cwd: this.cwd,
                                            planName: name,
                                            planPath: document.path,
                                            planWithFrontMatter: command.sourceMarkdown,
                                            planRevision: command.expectedRevision,
                                            reviewDocumentRevision: command.reviewDocumentRevision,
                                            // The locked owner proof above authenticates the captured generation.
                                            originalAttrs: document.attrs,
                                            packageInput: command.input,
                                            decision: command.decision,
                                            trustedClassification: command.classification,
                                            trustedWorkKind: command.workKind ?? undefined,
                                        });
                                    }),
                                );
                                if (reviewed.recoveryRequired) throw new Error(reviewed.recoveryRequired.message);
                                if (reviewed.cancellationReason || !reviewed.revision)
                                    throw new ProjectStorePreconditionError(
                                        reviewed.feedback || "Review requires refreshed evidence.",
                                    );
                                return { revision: reviewed.revision };
                            },
                            false,
                            retainReviewAnswer ? reviewAnswerReceipt(this.binding, command) : undefined,
                        );
                        const reviewResult = readPlanReviewOperationResult(
                            directory,
                            command.operationId,
                            command.planId,
                        );
                        return { ...receipt, ...(reviewResult && { reviewResult }) };
                    });
                if (isProjectStoreLifecycleMutation(command)) {
                    const planId = requirePlanId(command.planId);
                    return await withPlanPackageCatalogDiscovery(owner, async () => {
                        this.owner();
                        return await runReceiptedOperation(
                            directory,
                            command.operationId,
                            operationDigest(JSON.stringify({ binding: this.binding, command })),
                            planId,
                            async () => {
                                if (command.kind === "archive-plan")
                                    return await archiveProjectCatalogPlan(owner, planId, {
                                        expectedRevision: command.expectedRevision,
                                        reason: command.reason,
                                        force: command.force,
                                        now: command.now || undefined,
                                    });
                                if (command.kind === "restore-plan")
                                    return await catalogPlanLifecycle.restore(owner, planId, {
                                        expectedRevision: command.expectedRevision,
                                    });
                                const plan = await projectPlanFiles.forOwner(owner).select({ planId }, undefined, true);
                                if (plan.metadata.archive && !plan.metadata.archive.restoredAt)
                                    throw new PlanNotFoundError(planId);
                                return await packageWorkflowLocks([{ planId }], async () => {
                                    const planName = plan.metadata.name;
                                    if (command.kind === "execution-checkpoint") {
                                        if (command.checkpoint.event === "validation_passed") {
                                            if (!this.launch)
                                                throw new Error("Non-Git validation requires its execution launcher.");
                                            await (
                                                await import("../shared/remote/project-store-launch.ts")
                                            ).proveManagedNonGitExecution(
                                                this.launch,
                                                {
                                                    projectId: owner.projectId,
                                                    repositoryId: owner.repositoryId,
                                                    personalOwner: owner.personalOwner.identity,
                                                },
                                                this.signal,
                                            );
                                        }
                                        return await checkoutPlanAccess.withWorkflow(
                                            this.cwd,
                                            planName,
                                            () =>
                                                recordManagedExecutionCheckpoint(
                                                    this.cwd,
                                                    planName,
                                                    planId,
                                                    command.attemptId,
                                                    command.expectedRevision,
                                                    command.checkpoint,
                                                    this.launch,
                                                    this.signal,
                                                ),
                                            planId,
                                        );
                                    }
                                    const request = {
                                        cwd: this.cwd,
                                        planName,
                                        expectedPlanId: planId,
                                        expectedRevision: command.expectedRevision,
                                    };
                                    if (command.kind === "record-event")
                                        return await recordProjectPlanEvent({ ...request, event: command.event });
                                    const { isManagedLifecycleDecision, managedLifecycleDetails } =
                                        await import("./events.ts");
                                    if (!isManagedLifecycleDecision(command.decision.event))
                                        throw new Error("Unsupported managed lifecycle decision.");
                                    return await recordProjectPlanEvent({
                                        ...request,
                                        event: command.decision.event,
                                        details: managedLifecycleDetails(command.decision.details),
                                    });
                                });
                            },
                            false,
                            "lifecycle-commit",
                        );
                    });
                }
                if (command.kind === "prepare-sequence" || command.kind === "sequence-decision")
                    return await withPlanPackageCatalogDiscovery(owner, () =>
                        runReceiptedOperation(
                            directory,
                            command.operationId,
                            operationDigest(JSON.stringify({ binding: this.binding, command })),
                            command.planId,
                            async (recovering) => {
                                if (recovering && command.kind === "sequence-decision") {
                                    const { recoverAcceptedSequenceReview } =
                                        await import("@runwield/plans/transition-journal");
                                    const result = await recoverAcceptedSequenceReview(owner);
                                    if (result) return { revision: result.revision };
                                }
                                const plan = await selectedPackage({ planId: command.planId });
                                const planName = plan.metadata.name;
                                const members = await checkoutDocuments.children(planName);
                                return await packageWorkflowLocks(
                                    [planName, ...members.map((member) => member.name)],
                                    async () => {
                                        if (command.kind === "prepare-sequence") {
                                            if (
                                                (await readPlanDocuments(command.planId)).revision !==
                                                command.expectedRevision
                                            )
                                                throw new Error("Sequence changed before preparation.");
                                            await checkoutPlanAccess.withWorkflow(this.cwd, planName, () =>
                                                prepareSequenceReview(this.cwd, planName, command.inputs ?? undefined),
                                            );
                                            return { revision: (await readPlanDocuments(command.planId)).revision };
                                        }
                                        const documents = await Promise.all(
                                            command.documents.map(async (document) => {
                                                const current = await checkoutDocuments.load(document.planName);
                                                if (!current || current.attrs.planId !== document.planId)
                                                    throw new Error("Sequence member identity changed.");
                                                return { ...document, planPath: current.path };
                                            }),
                                        );
                                        const { commitPackageSequenceReview } =
                                            await import("@runwield/plans/sequence-review");
                                        const { review: result, commit } = await checkoutPlanAccess.withWorkflow(
                                            this.cwd,
                                            planName,
                                            () =>
                                                commitPackageSequenceReview({
                                                    cwd: this.cwd,
                                                    documents,
                                                    decision: command.decision,
                                                    toolCallId: command.operationId,
                                                }),
                                        );
                                        if (commit) {
                                            const { recordSequenceReviewTransitionOutcome } =
                                                await import("./transitions.ts");
                                            await recordSequenceReviewTransitionOutcome(this.cwd, planName, commit);
                                        }
                                        if (
                                            inspectOperationReceipt(directory, command.operationId, command.planId)
                                                .status !== "completed"
                                        )
                                            retainSequenceOperationResult(result);
                                        return {
                                            revision:
                                                result.revision ?? (await readPlanDocuments(command.planId)).revision,
                                        };
                                    },
                                );
                            },
                            true,
                            retainReviewAnswer && command.kind === "sequence-decision"
                                ? reviewAnswerReceipt(this.binding, command)
                                : undefined,
                        ),
                    );
                if (command.kind === "plan-resource") {
                    try {
                        await selectedPackage({ planId: command.planId });
                    } catch (error) {
                        if (error instanceof PlanPackageError && error.kind === "missing")
                            throw new PlanNotFoundError(command.planId);
                        throw error;
                    }
                    return { planResource: await checkoutDocuments.evidenceById(command.planId) };
                }
                const plan = await selectedPackage({ planId: command.planId });
                if (command.kind === "review-presentation") {
                    const { readPlanReviewPresentation } = await import("./resources.ts");
                    const presentation = await readPlanReviewPresentation(command.planId);
                    if (!presentation) throw new Error("Review presentation is unavailable.");
                    return { presentation };
                }
                if (command.kind === "capture-review") {
                    const target = { planId: command.planId };
                    const reviewInput = await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                        packageWorkflowLocks([target], async () =>
                            projectPlanFiles
                                .forOwner(owner)
                                .captureManagedReviewInput(target, currentPackageSelection()!, {
                                    revision: command.expectedRevision,
                                    worktree: await this.reviewWorktree(await selectedPackage(target)),
                                }),
                        ),
                    );
                    return {
                        reviewInput: {
                            ...reviewInput,
                            reviewDocumentsRevision: await projectPlanFiles
                                .forOwner(owner)
                                .reviewInputDocumentsRevision(reviewInput),
                        },
                    };
                }
                if (command.kind === "check-publication-owner") {
                    if (command.claim.planId !== command.planId || command.claim.planName !== plan.metadata.name)
                        throw new Error("Publication Plan mismatch.");
                    await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                        checkoutPlanPublication.assertOwner(command.claim),
                    );
                    return { plan: await checkoutDocuments.load(plan.metadata.name) };
                }
                if (command.kind === "read-publication-reference") {
                    return {
                        publicationReference:
                            (await checkoutPlanPublication.readReference(this.cwd, command.planName, command.planId)) ??
                            null,
                    };
                }
                if (command.kind === "read-publication") {
                    if (command.reference.planId !== command.planId) throw new Error("Publication Plan mismatch.");
                    return { manifest: await readPlanPackagePublication(owner, command.reference) };
                }
                if (command.kind === "read-documents")
                    return { documentView: await readPlanDocuments(command.planId, command.resource) };
                if (command.kind === "read-execution") {
                    const attempt = plan.metadata.workflow?.attempt;
                    return {
                        execution: attempt
                            ? {
                                  attemptId: attempt.attemptId,
                                  input: attempt.input,
                                  executionMode: attempt.executionMode,
                              }
                            : null,
                    };
                }
                if (command.kind === "read-execution-documents") {
                    const documents = await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                        readFrozenPlanExecutionDocuments(plan.metadata.name, command.input),
                    );
                    if (!documents) throw new Error("Reserved execution input is unavailable.");
                    return { documents };
                }
                if (command.kind === "read-collaboration") {
                    const controller = await packageController(plan);
                    const spaceId = controller.collaborationSpaceId;
                    const serverUrl = controller.collaborationServerUrl;
                    if (!spaceId || !serverUrl) throw new Error("Plan is not shared.");
                    const secret = await resolveCompatibleSecretRecord(
                        [
                            await getProjectSecretStoreLocation(this.cwd),
                            getGlobalSecretStoreLocation(owner.executionAccountHome),
                        ],
                        command.planId,
                        spaceId,
                    );
                    const capability = secret?.record.maintainerCapability || secret?.record.reviewerCapability;
                    if (!capability) throw new Error("Shared Plan credentials are unavailable.");
                    const client = createCollaborationClient({
                        serverUrl,
                        bearerCapability: capability,
                        fetch: SYSTEM_COLLABORATION_FETCH,
                    });
                    const wire = await client.getSharedSpace(spaceId);
                    const response = normalizeSharedSpaceMetadata(
                        wire && typeof wire === "object" && "space" in wire ? wire.space : wire,
                    );
                    if (response.planId !== command.planId || response.spaceId !== spaceId)
                        throw new Error("Shared Plan identity changed.");
                    return { planId: command.planId, spaceId, latestRevision: response.latestRevision };
                }
                if (command.kind === "verify-recording-delivery") {
                    if (!this.homeOwner || !this.launch || command.reference.planId !== command.planId)
                        throw new Error("Recording proof requires its trusted owner.");
                    const retained = await readPlanPackagePublication(owner, command.reference);
                    if (!retained.validatedCommit && !retained.targetBranch) {
                        await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                            planPublicationRecovery.verifyRecordingDelivery(this.cwd, command.reference),
                        );
                        return { manifest: retained };
                    }
                    const { proof, manifest } = await confirmManagedPublication(
                        this.homeOwner,
                        this.launch,
                        command.reference,
                        this.signal,
                    );
                    await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                        planPublicationRecovery.withConfirmedDelivery(proof, () =>
                            planPublicationRecovery.verifyRecordingDelivery(this.cwd, command.reference),
                        ),
                    );
                    return { manifest };
                }
                if (command.kind === "read-recording-context") {
                    return {
                        recording:
                            (await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                                readPlanRecordingContext(
                                    this.cwd,
                                    plan.metadata.name,
                                    command.automatic,
                                    command.pendingPublication,
                                ),
                            )) ?? null,
                    };
                }
                if (command.kind === "read-delivery-sources") {
                    if (command.reference.planId !== command.planId) throw new Error("Recording source Plan changed.");
                    return {
                        sources: await readOwnerDeliverySources(owner, command.reference, command.confirmed),
                    };
                }
                if (command.kind === "read-record") {
                    const record = await workRecordFiles.forOwner(owner).workRecords.read(command.recordId);
                    return { records: record ? [{ recordId: record.attrs.recordId, markdown: record.markdown }] : [] };
                }
                if (command.kind === "search-records") {
                    return {
                        records: await workRecordIndex.searchEvidence(this.cwd, command.query, {
                            limit: command.limit,
                            mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                        }),
                    };
                }
                if (command.kind === "read-frozen") {
                    const manifest = await readPlanPackagePublication(owner, {
                        kind: "package",
                        projectId: owner.projectId,
                        repositoryId: owner.repositoryId,
                        personalOwner: owner.personalOwner.identity,
                        planId: command.planId,
                        attemptId: command.attemptId,
                        inputId: command.snapshotId,
                        digest: command.snapshotDigest,
                    });
                    const member = manifest.members.find((entry) => entry.metadata.planId === command.planId);
                    if (!member) throw new Error("Frozen Plan is unavailable.");
                    const input = await readPlanPackageInput(owner, member.input);
                    const document = input.documents.find((entry) => entry.name === command.resource);
                    if (!document) throw new Error("Frozen resource is unavailable.");
                    return {
                        planId: command.planId,
                        resource: command.resource,
                        revision: document.hash,
                        body: new TextDecoder().decode(document.bytes),
                        writable: false,
                    };
                }
                if (command.kind === "read") {
                    const document = await readPlanDocuments(command.planId, command.resource);
                    return {
                        planId: document.planId,
                        resource: document.resource,
                        revision: document.revision,
                        body: document.body,
                        writable: document.writable,
                    };
                }
                if (command.kind === "append-epic-qa")
                    return await packageWorkflowLocks(
                        [{ planId: command.planId }, { planId: command.childPlanId }],
                        () =>
                            runReceiptedOperation(
                                directory,
                                command.operationId,
                                operationDigest(JSON.stringify({ binding: this.binding, command })),
                                command.planId,
                                async (recovering) => {
                                    const child = await selectedPackage({ planId: command.childPlanId });
                                    if (child.metadata.parentPlanId !== command.planId)
                                        throw new Error("Epic family changed before QA preparation.");
                                    const artifacts = openPlanStoreForCheckout(this.cwd)!.artifacts;
                                    const epicId = plans.identity.parse(command.planId)!;
                                    const childId = plans.identity.parse(command.childPlanId)!;
                                    if (
                                        recovering &&
                                        child.metadata.workflow?.generatedArtifact?.operationId === command.operationId
                                    ) {
                                        await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                                            import("@runwield/plans/artifact-files").then(
                                                ({ recoverGeneratedManualQaArtifact }) =>
                                                    recoverGeneratedManualQaArtifact({ planId: childId }),
                                            ),
                                        );
                                        return {
                                            revision: (await readPlanDocuments(command.planId)).revision,
                                            qaStatus: "recorded",
                                        };
                                    }
                                    const parentRevision = (await readPlanDocuments(command.planId)).revision;
                                    if ((await artifacts.findManualQaSection(epicId, childId)).exists)
                                        return { revision: parentRevision, qaStatus: "already_present" };
                                    const childRevision = (await readPlanDocuments(command.childPlanId)).revision;
                                    if (parentRevision !== command.expectedRevision)
                                        throw new StalePlanWriteError(command.expectedRevision, parentRevision);
                                    if (childRevision !== command.childRevision || !child.metadata.workflow?.attempt)
                                        throw new StalePlanWriteError(command.childRevision, childRevision);
                                    const result = await checkoutPlanAccess.withWorkflow(
                                        this.cwd,
                                        plan.metadata.name,
                                        () =>
                                            artifacts.appendManualQaSection(epicId, childId, {
                                                childHeading: command.childHeading,
                                                checklistMarkdown: command.checklistMarkdown,
                                            }),
                                    );
                                    return {
                                        revision: (await readPlanDocuments(command.planId)).revision,
                                        qaStatus: result.status,
                                    };
                                },
                                true,
                            ),
                    );
                if (command.kind === "epic-projection")
                    return await packageWorkflowLocks(
                        [{ planId: command.planId }, { planId: command.childPlanId }],
                        () =>
                            runReceiptedOperation(
                                directory,
                                command.operationId,
                                operationDigest(JSON.stringify({ binding: this.binding, command })),
                                command.planId,
                                async () => {
                                    const child = await readPlanDocuments(command.childPlanId);
                                    if (
                                        child.revision !== command.childRevision ||
                                        (await readPlanDocuments(command.planId)).revision !== command.expectedRevision
                                    )
                                        throw new Error("Epic family changed before projection.");
                                    const childPlan = await selectedPackage({ planId: command.childPlanId });
                                    if (childPlan.metadata.parentPlanId !== command.planId)
                                        throw new Error("Projection names another Epic family.");
                                    const { syncEpicChildPlanDeviations, recordIntegrationNotes } =
                                        await import("./epic-context.ts");
                                    await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                                        command.projection === "deviations"
                                            ? syncEpicChildPlanDeviations(this.cwd, childPlan.metadata.name)
                                            : recordIntegrationNotes(
                                                  this.cwd,
                                                  plan.metadata.name,
                                                  childPlan.metadata.name,
                                                  command.notes,
                                              ),
                                    );
                                    return { revision: (await readPlanDocuments(command.planId)).revision };
                                },
                            ),
                    );
                if (command.kind === "sequence-snapshot")
                    return {
                        sequenceDocuments: await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                            snapshotSequenceReview(this.cwd, plan.metadata.name),
                        ),
                    };
                if (command.kind === "author-children")
                    return await withPlanPackageCatalogDiscovery(owner, () =>
                        runReceiptedOperation(
                            directory,
                            command.operationId,
                            operationDigest(JSON.stringify({ binding: this.binding, command })),
                            command.planId,
                            async () => {
                                if ((await readPlanDocuments(command.planId)).revision !== command.expectedRevision)
                                    throw new Error("Parent Plan changed before child authoring.");
                                await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                                    import("./children.ts").then(({ authorPackageChildren }) =>
                                        authorPackageChildren(
                                            this.cwd,
                                            plan.metadata.name,
                                            command.children,
                                            command.options,
                                            command.finalize,
                                        ),
                                    ),
                                );
                                return { revision: (await readPlanDocuments(command.planId)).revision };
                            },
                        ),
                    );
                const mutationPlans = [{ planId: command.planId }];
                if (command.kind === "edit-documents")
                    mutationPlans.push(...command.edits.map(({ planId }) => ({ planId })));
                if ((command.kind === "reserve-recording" || command.kind === "prepare-record") && command.reference)
                    mutationPlans.push({ planId: command.reference.planId });
                return await packageWorkflowLocks(mutationPlans, async () => {
                    this.owner();
                    if (command.kind === "reconcile")
                        return inspectOperationReceipt(directory, command.operationId, command.planId);
                    const digest = operationDigest(JSON.stringify({ binding: this.binding, command }));
                    if (command.kind === "recover-execution" && command.action === "recreate") {
                        const {
                            planId,
                            operationId,
                            expectedRevision,
                            attemptId: originalAttemptId,
                            replacementAttemptId,
                        } = command;
                        const homeOwner = this.homeOwner;
                        const launch = this.launch;
                        const execution = this.execution;
                        if (!homeOwner || !launch || !execution)
                            throw new Error("Execution recovery requires the admitted execution host.");
                        if (!originalAttemptId || !replacementAttemptId || originalAttemptId === replacementAttemptId)
                            throw new Error("Recreation requires a distinct replacement for the reserved Git attempt.");
                        const current = await selectedPackage({ planId });
                        const name = current.metadata.name;
                        const apply = () =>
                            runReceiptedOperation(directory, operationId, digest, planId, async () => {
                                this.signal?.throwIfAborted();
                                return {
                                    revision: await adoptManagedExecutionReplacement(homeOwner, {
                                        planId,
                                        originalAttemptId,
                                        replacementAttemptId,
                                        operationId,
                                        expectedRevision,
                                    }),
                                };
                            });
                        if (inspectOperationReceipt(directory, operationId, planId).status === "completed")
                            return await apply();
                        const { proveManagedExecutionRecovery } =
                            await import("../shared/remote/project-store-launch.ts");
                        return await checkoutPlanAccess.withWorkflow(
                            this.cwd,
                            name,
                            () =>
                                withManagedExecutionRecovery(
                                    homeOwner,
                                    execution,
                                    {
                                        planId,
                                        expectedPlanName: name,
                                        expectedRevision: command.controllerRevision ?? current.metadata.revision,
                                        attemptId: originalAttemptId,
                                        action: "recreate",
                                        recreate: { operationId, replacementAttemptId, expectedRevision },
                                    },
                                    (request) => proveManagedExecutionRecovery(launch, request, this.signal),
                                    apply,
                                ),
                            planId,
                        );
                    }
                    return await runReceiptedOperation(
                        directory,
                        command.operationId,
                        digest,
                        command.planId,
                        async (recovering) => {
                            if (command.kind === "record-deviation") {
                                await checkoutPlanUpdates.recordDeviation(
                                    this.cwd,
                                    plan.metadata.name,
                                    command.proposal,
                                    { expectedRevision: command.expectedRevision, expectedPlanId: command.planId },
                                );
                            } else if (command.kind === "rename-plan") {
                                if ((await readPlanDocuments(command.planId)).revision !== command.expectedRevision)
                                    throw new Error("Plan revision changed.");

                                if (plan.metadata.archive && !plan.metadata.archive.restoredAt) {
                                    const { renamePlanPackage } = await import("@runwield/plans/package-storage");
                                    assertSharedPlanWriteAllowed(
                                        (await checkoutDocuments.evidenceById(command.planId)).attrs,
                                    );
                                    await renamePlanPackage(
                                        owner,
                                        command.planId,
                                        plan.metadata.revision,
                                        command.name,
                                    );
                                } else
                                    await checkoutPlanAccess.withWorkflow(
                                        this.cwd,
                                        plan.metadata.name,
                                        async () =>
                                            await (
                                                await import("./names.ts")
                                            ).renamePlan(
                                                this.cwd,
                                                command.planId,
                                                command.name,
                                                command.expectedRevision,
                                            ),
                                        command.planId,
                                    );
                            } else if (command.kind === "recover-execution") {
                                const homeOwner = this.homeOwner;
                                const launch = this.launch;
                                if (!homeOwner || !launch)
                                    throw new Error("Execution recovery requires its trusted launcher.");
                                const { action } = command;
                                const binding = plan.metadata.workflow?.attempt;
                                if ((binding?.attemptId ?? null) !== command.attemptId)
                                    throw new Error("Recovery names another reserved attempt.");
                                const recover = async () => {
                                    const current = await checkoutDocuments.load(plan.metadata.name);
                                    if (
                                        !current ||
                                        current.revision !== command.expectedRevision ||
                                        (command.controllerRevision !== null &&
                                            current.controllerRevision !== command.controllerRevision)
                                    )
                                        throw new Error("Recovery source changed.");
                                    const apply = async () => {
                                        const recovery = await import("./recovery.ts");
                                        if (command.action === "stop" || command.action === "clear")
                                            await recovery.resetPlanExecutionMetadata(
                                                this.cwd,
                                                plan.metadata.name,
                                                command.action,
                                                current.revision,
                                            );
                                        else if (command.action === "detach")
                                            await recovery.detachPlanExecution(
                                                this.cwd,
                                                plan.metadata.name,
                                                command.planId,
                                                current.controllerRevision,
                                            );
                                        else if (command.action === "clear-recovery")
                                            await recovery.clearPlanRecoveryAfterCleanup(
                                                this.cwd,
                                                plan.metadata.name,
                                                command.planId,
                                            );
                                        else if (command.action === "user-verified")
                                            await recovery.retainUserVerifiedPlan(
                                                this.cwd,
                                                plan.metadata.name,
                                                current.revision,
                                                command.attemptId ?? undefined,
                                            );
                                        else if (command.action === "refresh" && command.attemptId)
                                            await recovery.refreshPlanExecutionReference(
                                                this.cwd,
                                                plan.metadata.name,
                                                command.attemptId,
                                                current.revision,
                                            );
                                        else
                                            throw new Error("Recovery action requires its original execution attempt.");
                                    };
                                    if (action === "non-git") {
                                        if (binding && binding.executionMode !== "non_git_in_place")
                                            throw new Error("Non-Git recovery cannot replace a reserved Git attempt.");
                                        await (
                                            await import("../shared/remote/project-store-launch.ts")
                                        ).proveManagedNonGitExecution(
                                            launch,
                                            {
                                                projectId: owner.projectId,
                                                repositoryId: owner.repositoryId,
                                                personalOwner: owner.personalOwner.identity,
                                            },
                                            this.signal,
                                        );
                                        await (
                                            await import("./execution-recovery.ts")
                                        ).restoreNonGitPlanExecution(this.cwd, plan.metadata.name, current.revision);
                                        return;
                                    }
                                    if (!binding) {
                                        await apply();
                                        return;
                                    }
                                    const execution = this.execution;
                                    if (!execution)
                                        throw new Error("Execution recovery requires the admitted execution host.");
                                    const { proveManagedExecutionRecovery } =
                                        await import("../shared/remote/project-store-launch.ts");
                                    await withManagedExecutionRecovery(
                                        homeOwner,
                                        execution,
                                        {
                                            planId: command.planId,
                                            expectedPlanName: plan.metadata.name,
                                            expectedRevision: plan.metadata.revision,
                                            attemptId: binding.attemptId,
                                            action,
                                        },
                                        (request) => proveManagedExecutionRecovery(launch, request, this.signal),
                                        async () => {
                                            this.signal?.throwIfAborted();
                                            await apply();
                                        },
                                    );
                                };
                                await checkoutPlanAccess.withWorkflow(
                                    this.cwd,
                                    plan.metadata.name,
                                    recover,
                                    command.planId,
                                );
                            } else if (command.kind === "reopen-review") {
                                if (plan.metadata.workflow?.attempt?.attemptId !== command.attemptId)
                                    throw new Error("Review recovery belongs to another execution attempt.");
                                await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, async () => {
                                    const current = await checkoutDocuments.load(plan.metadata.name);
                                    if (!current || current.revision !== command.expectedRevision)
                                        throw new Error("Review recovery Plan changed.");
                                    await (
                                        await import("./recovery.ts")
                                    ).reopenPlanReview(
                                        this.cwd,
                                        plan.metadata.name,
                                        command.attemptId,
                                        current.attrs.status,
                                        current.revision,
                                    );
                                });
                            } else if (command.kind === "record-human-review" || command.kind === "save-epic-review") {
                                if ((await readPlanDocuments(command.planId)).revision !== command.expectedRevision)
                                    throw new Error("Plan review revision changed.");
                                await checkoutPlanAccess.withWorkflow(
                                    this.cwd,
                                    plan.metadata.name,
                                    async () => {
                                        if (command.kind === "record-human-review") {
                                            const { recordPlanHumanReview } = await import("./transitions.ts");
                                            await recordPlanHumanReview(this.cwd, plan.metadata.name, command.metadata);
                                        } else {
                                            await checkoutPlanUpdates.saveEpicIntegrationReview(
                                                this.cwd,
                                                plan.metadata.name,
                                                command.review,
                                                {
                                                    expectedRevision: command.expectedRevision,
                                                    expectedPlanId: command.planId,
                                                },
                                            );
                                        }
                                    },
                                    command.planId,
                                );
                            } else if (command.kind === "save-epic-artifact") {
                                const resource = command.resource;
                                if (!isEpicArtifactName(resource)) throw new Error("Unsupported Epic artifact.");
                                const saved = await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                                    openPlanStoreForCheckout(this.cwd)!.artifacts.save(
                                        plans.identity.parse(command.planId)!,
                                        resource,
                                        command.body,
                                        command.expectedRevision,
                                    ),
                                );
                                return { revision: saved.revision };
                            } else if (command.kind === "edit-documents") {
                                await projectPlanDocuments.forOwner(owner).savePlanDocumentBatch(command.edits);
                            } else if (command.kind === "save-document") {
                                const saved = await projectPlanDocuments
                                    .forOwner(owner)
                                    .savePlanDocument(
                                        command.planId,
                                        command.resource,
                                        command.expectedRevision,
                                        command.body,
                                    );
                                return { revision: saved.revision };
                            } else if (command.kind === "save-prose") {
                                await savePlanProse(
                                    this.cwd,
                                    plan.metadata.name,
                                    command.body,
                                    command.expectedRevision,
                                );
                            } else if (command.kind === "save-definition") {
                                await checkoutPlanUpdates.saveDefinition(
                                    this.cwd,
                                    plan.metadata.name,
                                    command.changes,
                                    { expectedRevision: command.expectedRevision, expectedPlanId: command.planId },
                                );
                            } else if (command.kind === "reserve-recording" || command.kind === "prepare-record") {
                                const current = await selectedPackage({ planId: command.planId });
                                const delivery = command.reference
                                    ? await selectedPackage({ planId: command.reference.planId })
                                    : current;
                                const reference =
                                    delivery.metadata.workflow?.recordingPreparation ||
                                    delivery.metadata.workflow?.delivery?.source;
                                if (
                                    !reference ||
                                    reference.attemptId !== command.attemptId ||
                                    (command.reference &&
                                        (command.reference.inputId !== reference.inputId ||
                                            command.reference.digest !== reference.digest)) ||
                                    (await readPlanDocuments(command.planId)).revision !== command.expectedRevision
                                )
                                    throw new Error("Recording attempt or Plan revision changed.");
                                await readPlanPackagePublication(owner, command.reference || reference);
                                const sources = await readOwnerDeliverySources(
                                    owner,
                                    reference,
                                    Boolean(delivery.metadata.workflow?.delivery),
                                );
                                if (!sources.workRecordOwner || sources.workRecordOwner.planId !== command.planId)
                                    throw new Error("Recording requires its retained parent owner.");
                                const workRecordOwner = sources.workRecordOwner;
                                if (delivery.metadata.workflow?.delivery)
                                    checkoutWorkRecords.assertPublishedRetry(
                                        workRecordOwner,
                                        current.metadata.workflow?.workRecord,
                                    );
                                const checkpoint = (await packageController(delivery)).validationCheckpoint;
                                const deliveryCheckpoint =
                                    checkpoint?.attemptId === command.attemptId ? checkpoint : null;
                                const prepared = await reservePreparedPackageRecord(
                                    command.attemptId,
                                    deliveryCheckpoint?.hostRecorder,
                                );
                                if (command.kind === "reserve-recording")
                                    return { revision: command.expectedRevision, recordId: prepared.recordId };
                                const generate = async () => {
                                    const source = {
                                        ...workRecordOwner,
                                        deliveryCheckpoint,
                                        preparation: { attemptId: prepared.attemptId, recordId: prepared.recordId },
                                        pendingPublication: !delivery.metadata.workflow?.delivery,
                                    };
                                    const saved = await checkoutPlanAccess.withWorkflow(
                                        this.cwd,
                                        plan.metadata.name,
                                        () =>
                                            generatePreparedPackageRecord(this.cwd, source, command.attemptId, {
                                                mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                                                runRecorderStep: () => Promise.resolve(command.sections),
                                            }),
                                    );
                                    if (saved.status !== "generated" && saved.status !== "linked")
                                        throw new Error("Canonical Work Record remains pending.");
                                    return {
                                        revision: (await readPlanDocuments(command.planId)).revision,
                                        recordId: prepared.recordId,
                                    };
                                };
                                if (delivery.metadata.workflow?.delivery) {
                                    if (!this.homeOwner || !this.launch)
                                        throw new Error("Recording requires its trusted execution launcher.");
                                    if (delivery.metadata.workflow.delivery.mode === "non_git_in_place") {
                                        await planPublicationRecovery.verifyRecordingDelivery(this.cwd, reference);
                                        return await generate();
                                    }
                                    const { proof } = await confirmManagedPublication(
                                        this.homeOwner,
                                        this.launch,
                                        reference,
                                        this.signal,
                                    );
                                    return await planPublicationRecovery.withConfirmedDelivery(proof, generate);
                                }
                                return await generate();
                            } else if (command.kind === "save-record") {
                                const receipt = inspectOperationReceipt(directory, command.operationId, command.planId);
                                const retained = receipt.recordId
                                    ? await findWorkRecordById(this.cwd, receipt.recordId)
                                    : null;
                                const current = await selectedPackage({ planId: command.planId });
                                if (
                                    retained &&
                                    current.metadata.workflow?.workRecord?.recordId === retained.attrs.recordId
                                ) {
                                    if (!retained.attrs.provenance?.sourcePlans?.includes(command.planId))
                                        throw new Error("Retained Work Record has conflicting provenance.");
                                    await workRecordIndex.sync(this.cwd, retained, {
                                        mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                                    });
                                    return { revision: (await readPlanDocuments(command.planId)).revision };
                                }
                                const before = await readPlanDocuments(command.planId);
                                if (before.revision !== command.expectedRevision)
                                    throw new Error("Plan revision changed.");
                                const reference = plan.metadata.workflow?.delivery?.source;
                                if (!reference) throw new Error("Work Record requires retained delivery evidence.");
                                if (recovering && !(await inspectPreparedPackageRecord(reference.attemptId)))
                                    throw new Error("Recording intent is unavailable; operation remains pending.");
                                const sources = await readOwnerDeliverySources(owner, reference, true);
                                if (sources.workRecordOwner?.planId !== command.planId)
                                    throw new Error("Work Record belongs to a different recording owner.");
                                checkoutWorkRecords.assertPublishedRetry(
                                    sources.workRecordOwner,
                                    current.metadata.workflow?.workRecord,
                                );
                                const saved = await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                                    generatePreparedPackageRecord(
                                        this.cwd,
                                        sources.workRecordOwner!,
                                        reference.attemptId,
                                        {
                                            mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                                            runRecorderStep: () =>
                                                Promise.resolve({
                                                    title: command.title,
                                                    summary: command.summary,
                                                }),
                                        },
                                    ),
                                );
                                if (saved.status !== "generated" && saved.status !== "linked")
                                    throw new Error("Canonical Work Record was not persisted.");
                                if ("indexWarning" in saved && saved.indexWarning)
                                    throw new Error("Canonical record retained; index reconciliation remains pending.");
                                return {
                                    revision: (await readPlanDocuments(command.planId)).revision,
                                    recordId: "recordId" in saved ? saved.recordId : undefined,
                                };
                            } else if (command.kind === "reconcile-record-index") {
                                if ((await readPlanDocuments(command.planId)).revision !== command.expectedRevision)
                                    throw new Error("Plan revision changed.");
                                const record = await findWorkRecordById(this.cwd, command.recordId);
                                if (!record || !record.attrs.provenance?.sourcePlans?.includes(command.planId))
                                    throw new Error("Work Record does not belong to this Plan.");
                                await workRecordIndex.sync(this.cwd, record, {
                                    mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                                });
                            } else if (command.kind === "settle-in-place") {
                                if (!this.launch || !this.homeOwner)
                                    throw new Error("In-place completion requires its trusted execution launcher.");
                                const binding = plan.metadata.workflow?.attempt;
                                const delivery = plan.metadata.workflow?.delivery;
                                const settled =
                                    !binding &&
                                    delivery?.mode === "non_git_in_place" &&
                                    delivery.source.attemptId === command.attemptId;
                                if (
                                    !settled &&
                                    (await readPlanDocuments(command.planId)).revision !== command.expectedRevision
                                )
                                    throw new Error("Plan revision changed.");
                                if (
                                    !settled &&
                                    (binding?.attemptId !== command.attemptId ||
                                        binding.executionMode !== "non_git_in_place")
                                )
                                    throw new Error("In-place completion belongs to another execution attempt.");
                                await (
                                    await import("../shared/remote/project-store-launch.ts")
                                ).proveManagedNonGitExecution(
                                    this.launch,
                                    {
                                        projectId: owner.projectId,
                                        repositoryId: owner.repositoryId,
                                        personalOwner: owner.personalOwner.identity,
                                    },
                                    this.signal,
                                );
                                await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                                    settlePackageInPlace(
                                        this.cwd,
                                        plan.metadata.name,
                                        SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                                        command.planId,
                                        command.attemptId,
                                    ),
                                );
                            } else if (command.kind === "settle-publication") {
                                if (!this.launch || command.reference.planId !== command.planId)
                                    throw new Error("Publication settlement requires its trusted execution launcher.");
                                if (!this.homeOwner) throw new Error("Managed publication requires a personal owner.");
                                const retained = await readPlanPackagePublication(owner, command.reference);
                                if (!retained.validatedCommit && !retained.targetBranch) {
                                    await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, async () => {
                                        await planPublicationRecovery.verifyRecordingDelivery(
                                            this.cwd,
                                            command.reference,
                                        );
                                        const warning = await settlePreparedRecord(
                                            this.cwd,
                                            retained,
                                            SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                                        );
                                        if (warning) throw new Error(warning);
                                        await checkoutWorkRecords.retainPublishedSource(this.cwd, {
                                            phase: "publication_verified",
                                            packageInput: command.reference,
                                            planName: plan.metadata.name,
                                            planId: command.planId,
                                        });
                                    });
                                    return { revision: (await readPlanDocuments(command.planId)).revision };
                                }
                                const { proof, manifest } = await confirmManagedPublication(
                                    this.homeOwner,
                                    this.launch,
                                    command.reference,
                                    this.signal,
                                );
                                await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                                    planPublicationRecovery.withConfirmedDelivery(proof, async () => {
                                        await checkoutPlanPublication.settle(this.cwd, proof);
                                        await checkoutWorkRecords.retainPublishedSource(this.cwd, {
                                            ...proof,
                                            phase: "publication_verified",
                                        });
                                        const warning = await settlePreparedRecord(
                                            this.cwd,
                                            manifest,
                                            SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
                                            this.execution?.repositoryRoot,
                                        );
                                        if (warning) throw new Error(warning);
                                    }),
                                );
                            } else if (command.kind === "reserve-execution") {
                                if (this.homeOwner) {
                                    const retained = await readRetainedManagedExecution(this.homeOwner, command.planId);
                                    if (retained && !retained.cleanupComplete && !retained.abandonmentComplete)
                                        throw new Error(
                                            "The original retained execution must finish publication and cleanup or be deliberately abandoned before replacement.",
                                        );
                                }
                                if ((await readPlanDocuments(command.planId)).revision !== command.expectedRevision)
                                    throw new Error("Plan revision changed.");
                                const attemptId = await checkoutPlanAccess.withWorkflow(
                                    this.cwd,
                                    plan.metadata.name,
                                    () =>
                                        reservePlanExecution(plan.metadata.name, {
                                            ...command.reservation,
                                            expectedRevision: command.expectedRevision,
                                        }),
                                );
                                return { revision: (await readPlanDocuments(command.planId)).revision, attemptId };
                            } else if (command.kind === "freeze-publication-policy") {
                                if ((await readPlanDocuments(command.planId)).revision !== command.expectedRevision)
                                    throw new Error("Plan revision changed.");
                                await checkoutPlanAccess.withWorkflow(this.cwd, plan.metadata.name, () =>
                                    checkoutPlanPublication.freezePolicy(
                                        plan.metadata.name,
                                        command.attemptId,
                                        command.policy,
                                    ),
                                );
                            } else if (command.kind === "seal-publication") {
                                const before = await readPlanDocuments(command.planId);
                                if (before.revision !== command.expectedRevision)
                                    throw new Error("Plan revision changed.");
                                const { attempt, delivery } = plan.metadata.workflow ?? {};
                                // The Plan owner verifies the exact receipt after settlement clears the attempt.
                                const mode = attempt ? attempt.executionMode : delivery?.mode;
                                if (
                                    (!command.validatedCommit || !command.targetBranch) &&
                                    (command.validatedCommit !== "" ||
                                        command.targetBranch !== "" ||
                                        mode !== "non_git_in_place")
                                )
                                    throw new Error(
                                        "Publication requires Git evidence or its reserved non-Git execution.",
                                    );
                                const snapshot = await checkoutPlanAccess.withWorkflow(
                                    this.cwd,
                                    plan.metadata.name,
                                    () =>
                                        checkoutPlanPublication.seal(
                                            plan.metadata.name,
                                            command.attemptId,
                                            command.validatedCommit,
                                            command.targetBranch,
                                            command.preparation,
                                            this.homeOwner
                                                ? undefined
                                                : workflowExecutionPreferences.read(this.cwd).publication,
                                            command.publicationPolicy,
                                        ),
                                );
                                return {
                                    revision: (await readPlanDocuments(command.planId)).revision,
                                    snapshotId: snapshot.inputId,
                                    snapshotDigest: snapshot.digest,
                                    attemptId: snapshot.attemptId,
                                };
                            }
                            return { revision: (await readPlanDocuments(command.planId)).revision };
                        },
                        command.kind === "prepare-record" ||
                            command.kind === "save-record" ||
                            command.kind === "reserve-execution" ||
                            command.kind === "settle-in-place" ||
                            command.kind === "settle-publication",
                    );
                });
            },
            () => {
                throw new Error("Project store authority is unavailable.");
            },
        );
        return { binding: this.binding, result };
    }
}

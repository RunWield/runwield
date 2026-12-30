import { isUserVerifiedWithoutChanges, PlanStatuses } from "@runwield/plan-lifecycle";
import { isInPlaceDelivery } from "./work-record-recording.ts";
import { epicChildRecordingSkipReason, isEpicChild } from "./epic-child-policy.ts";
import { createHash, randomUUID } from "node:crypto";
import { agentRegistry } from "@runwield/agents";
import { workflowMetrics, type WorkflowOutcomeCapture } from "./metrics.ts";
import { openPlanStore, type Plan, type PlanWriter, type ValidationMeasurement } from "@runwield/plan-store";
import { captureReviewCandidate, diffTrees, projectGit, type ReviewSnapshot } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { executionGitWithSignal } from "./publication-receipt.ts";
import {
    assertHostValidationLive,
    hostResponseDigest,
    sameHostIdentity,
    ValidationHostRejected,
    ValidationHostShutdown,
    VALIDATION_OWNER_RESUME_REQUIRED,
    type ValidationHostRequest,
    type ValidationLocalCIOptions,
    type ValidationHostResume,
    type ValidationSessionPort,
    type ValidationStatusOptions,
    type ValidationRepairHandoff,
    type WorkflowValidationResult,
} from "./host-contract.ts";
import { applyRoundFindings, claimReviewFixes, openItems, renderOpenItems } from "./review-ledger.ts";
import {
    buildDeliveryReport,
    deliveryReportInput,
    latestMechanicalEvidence,
    type DeliveryEvidenceKind,
    type DeliveryReport,
    type DeliveryReportRecording,
} from "./delivery-report.ts";
import { logValidationFailure } from "./validation-state-errors.ts";
import { claimedScenarios, collectScenarioEvidence, findClaimedScenarioFiles } from "./scenario-evidence.ts";
import { getCodeReviewMode, getGuidedReviewMode } from "./review-settings.ts";
import {
    planTriage,
    completeValidationProgress,
    createValidationProgress,
    type ActiveExecutionWorkflow,
    type ValidationCheckResult,
} from "./state.ts";
import {
    canSkipVerificationCommand,
    expectedSealedSourceTree,
    pendingValidationRequest,
    readValidationCheckpoint,
    readValidationPlan,
    ValidationAttempt,
    type PublicationRepair,
    type ValidationAttemptCheckpoint,
    type ValidationPlanReference,
    type ValidationRepairTrigger,
} from "./validation-attempt.ts";
import type { ValidationRepairIdentity } from "./validation-checkpoint.ts";
import { workflowValidationCommand } from "./validation-command.ts";
import { emitProgress } from "./validation-feedback.ts";
import { buildHumanReviewFeedbackText, codeReviewPlanTitle, normalizeHumanReview } from "./validation-human-review.ts";
import { parseRecorderSections, recorderPrompt, writeDeliveryRecord } from "./validation-host-recorder.ts";
import { getCiFailureReason } from "./validation-mechanical.ts";
import {
    CI_REPAIR_CYCLES,
    extraValidationOperations,
    type ExtraValidationOperation,
    SEMANTIC_REVIEW_CYCLES,
} from "./validation-policy.ts";
import { buildValidationUserMessage } from "./validation-user-messages.ts";
import { buildSetupRepairPrompt, buildValidationRepairPrompt } from "./validation-repair-prompt.ts";
import { validationRecovery } from "./validation-recovery.ts";
import { reviewerPrompt, runSemanticReviewer, validateReviewerResponse } from "./validation-semantic.ts";
import type { CodeReviewConversationState, ValidationLoopPorts } from "./validation-types.ts";
import { ReviewInspection } from "./review-inspection.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { executionLocation } from "./workflow-source.ts";
import {
    completePlanPublicationRepair,
    finishPlanPublication,
    inspectPlanPublicationRepair,
    preparePlanPublicationRepair,
    publishValidatedPlan,
    PublicationSourceChanged,
} from "./publication.ts";
import {
    PublicationConflict,
    PublicationHookRejected,
    PublicationReintegrationRequired,
    PublicationRepairIncomplete,
    PublicationSetupRejected,
    PublicationSetupMovedHistory,
    preserveSupersededPublicationStage,
} from "./isolated-publication.ts";
import { hookFoldMatchesHead, HookRejected, type HookAdjustment } from "./hook-commit.ts";
import { workflowExecutionSetup } from "./execution-setup.ts";
import { executionGit } from "./execution-git.ts";
import { finalizePlanImplementation } from "./implementation-checkpoint.ts";
import { cleanDeliveredPlan } from "./delivered-cleanup.ts";
import { readRepositoryDefaultBranch } from "./plan-branch.ts";

type Runtime =
    | {
          kind: "core";
          session: Pick<ValidationSessionPort, "assertLive">;
          bindPorts(): ValidationLoopPorts;
      }
    | { kind: "host"; signal?: AbortSignal };

export interface RunValidationAttemptArgs extends ValidationPlanReference {
    runtime: Runtime;
    taskCompletionId?: string;
    taskCompletionReport?: string;
    hostResume?: ValidationHostResume;
    singleStep?: boolean;
}

type Location = Awaited<ReturnType<typeof executionLocation>> & { projectRoot: string };
type ValidationSource = Awaited<ReturnType<typeof readValidationPlan>>;
type Candidate =
    | ReviewSnapshot
    | (Pick<ReviewSnapshot, "diff" | "inherited"> & { tree?: undefined; head?: undefined; ancestor?: undefined });

const running = new Set<string>();

class CandidateChangedDuringDispatch extends Error {}

async function getLocation(source: ValidationSource, ref: ValidationPlanReference): Promise<Location> {
    const location = await executionLocation(source.project, source.plan);
    if (
        ref.expectedWorktreeId &&
        location.executionMode === "worktree" &&
        location.worktreeId !== ref.expectedWorktreeId
    )
        throw new Error("The saved worktree changed during validation.");
    return { ...location, projectRoot: source.project.root };
}

async function restoreValidationTarget(
    cwd: string,
    location: Location,
    assertCurrent: () => Promise<void>,
    signal?: AbortSignal,
) {
    if (location.executionMode !== "worktree") return;
    const { worktreeBaseBranch: branch, worktreeBaseRef: local } = location;
    const tracking = `refs/remotes/origin/${branch}`;
    const git = (...args: string[]) => executionGitWithSignal(cwd, signal, ...args);
    const refs = (await git("for-each-ref", "--format=%(refname)", "--", local, tracking)).split("\n");
    if (refs.includes(local) || !refs.includes(tracking)) return;

    // Only infer origin when no upstream is configured. A cached ref alone does not prove the branch still exists.
    const upstream = await captureForegroundProcess("git", {
        cwd,
        signal,
        args: ["config", "--get", `branch.${branch}.remote`],
    });
    if (upstream.success) return;
    if (upstream.code !== 1) throw new Error(`Cannot read the upstream configuration for ${branch}.`);
    try {
        await git("fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", "--", "origin", `${local}:${tracking}`);
        await git(
            "--no-replace-objects",
            "merge-base",
            "--is-ancestor",
            location.initialTargetCommit ?? location.worktreeBaseCommit,
            tracking,
        );
    } catch (cause) {
        signal?.throwIfAborted();
        throw new Error(
            `Review target is unavailable: ${local}. Restore the recorded target, then retry. ` +
                `RunWield could not fetch and verify origin/${branch}.`,
            { cause },
        );
    }
    await assertCurrent();
    await git("branch", "--track", "--", branch, tracking);
}

const publicationRepairLimit = 2;
const exhaustedRepairs =
    "Two publication repairs did not pass staging checks. The staging checkout is preserved for recovery.";

async function landedDefaultRef(projectRoot: string) {
    try {
        const branch = await readRepositoryDefaultBranch(projectRoot);
        const remote = `refs/remotes/origin/${branch}`;
        const local = `refs/heads/${branch}`;
        const refs = await captureForegroundProcess("git", {
            cwd: projectRoot,
            args: ["for-each-ref", "--format=%(refname)", "--", remote, local],
        });
        if (!refs.success || refs.stderr.byteLength) return undefined;
        const names = new TextDecoder().decode(refs.stdout).split("\n");
        return [remote, local].find((ref) => names.includes(ref));
    } catch {
        // A missing or unreadable default branch cannot prove an import.
        return undefined;
    }
}

async function gitCandidate(location: Exclude<Location, { executionMode: "non_git_in_place" }>) {
    const landedRef = await landedDefaultRef(location.projectRoot);
    return await captureReviewCandidate(location.executionCwd, {
        baseRef: location.worktreeBaseRef,
        initialTargetCommit: location.initialTargetCommit,
        head: { kind: "worktree" },
        ...(landedRef && { landedRef }),
    }).catch((cause: Error) => {
        throw new Error(
            `Cannot compare the saved worktree with target branch ${location.worktreeBaseBranch}: ${cause.message}`,
            { cause },
        );
    });
}

async function candidate(location: Location): Promise<Candidate> {
    return location.executionMode === "non_git_in_place" ? { diff: "", inherited: [] } : await gitCandidate(location);
}

type ReviewerRequest = Extract<ValidationHostRequest, { kind: "reviewer" }>;

async function reviewerInput(
    request: ReviewerRequest,
    location: Location,
    current: Candidate,
    plan: Plan,
    checkpoint: ValidationAttemptCheckpoint,
): Promise<ReviewerRequest> {
    const repairDiff =
        request.requiredScope === "repair" && checkpoint.reviewRepairTree && current.tree
            ? await diffTrees(location.executionCwd, checkpoint.reviewRepairTree, current.tree)
            : "";
    return {
        ...request,
        cwd: location.executionCwd,
        fullDiff: current.diff,
        repairDiff,
        inherited: current.inherited,
        prompt: reviewerPrompt(
            plan.body,
            request.requiredScope === "repair" ? repairDiff : current.diff,
            checkpoint.ledger,
            request.requiredScope,
            checkpoint.scenarioEvidence,
            current.inherited,
        ),
    };
}

function sameCandidate(a: Candidate, b: Pick<Candidate, "tree" | "head" | "ancestor">) {
    return a.tree === b.tree && a.head === b.head && a.ancestor === b.ancestor;
}

function delivered(plan: Plan) {
    return plan.state.publication.status === "published" || plan.state.publication.status === "in_place";
}

async function expandRequest(
    source: ValidationSource,
    ref: ValidationPlanReference,
    checkpoint: ValidationAttemptCheckpoint,
) {
    const request = pendingValidationRequest(source.project.root, checkpoint);
    if (!request) return undefined;
    if (request.kind === "recorder")
        return delivered(source.plan) ||
            isInPlaceDelivery(source.plan) ||
            isUserVerifiedWithoutChanges(source.plan.state)
            ? {
                  ...request,
                  cwd: source.project.root,
                  prompt: recorderPrompt(source.plan),
              }
            : undefined;
    const sealedTree = expectedSealedSourceTree(checkpoint);
    if (request.kind === "repair" && checkpoint.publicationRepair && sealedTree) {
        try {
            const stage = await inspectPlanPublicationRepair({
                ...source,
                evidence: checkpoint.publicationRepair.evidence,
                repairSetup: checkpoint.publicationRepair,
                expectedTree: sealedTree,
            });
            return { ...request, cwd: stage.cwd };
        } catch (error) {
            if (error instanceof PublicationSourceChanged) return undefined;
            throw error;
        }
    }
    const location = await getLocation(source, ref);
    if (request.kind === "repair") return { ...request, cwd: location.executionCwd };
    // The no-change decision must reach the supervisor even if files appeared while the owner was answering.
    if (
        request.kind === "decision" &&
        (request.identity.key === "validation-command" ||
            checkpoint.step === "no_changes" ||
            checkpoint.step === "no_changes_follow_up")
    )
        return request;
    const current = await candidate(location);
    if (!sameCandidate(current, checkpoint)) return undefined;
    if (request.kind === "reviewer") return await reviewerInput(request, location, current, source.plan, checkpoint);
    if (request.interaction.type !== "code_review") return request;
    return {
        ...request,
        interaction: {
            ...request.interaction,
            _meta: {
                ...request.interaction._meta,
                diffText: current.diff,
                sourceTrees: current.tree ? { ancestor: current.ancestor, tree: current.tree } : undefined,
                planContent: source.plan.body,
                planTitle: codeReviewPlanTitle(source.plan.body, source.plan.name),
                executionCwd: location.executionCwd,
            },
        },
    };
}

export async function readValidationHostRequest(
    ref: ValidationPlanReference,
): Promise<ValidationHostRequest | undefined> {
    const source = await readValidationPlan(ref);
    const checkpoint = readValidationCheckpoint(source.plan);
    return checkpoint ? await expandRequest(source, ref, checkpoint) : undefined;
}

function matchesResponse(request: ValidationHostRequest, resume: ValidationHostResume) {
    return (
        (request.kind === "repair" ? resume.kind === "task_completed" : request.kind === resume.kind) &&
        sameHostIdentity(request.identity, resume.identity)
    );
}

function supersededRequest(pending: ValidationHostRequest | undefined, response: ValidationHostResume) {
    return pending !== undefined && pending.kind !== "recorder" && matchesResponse(pending, response);
}

function assertResponse(request: ValidationHostRequest | undefined, resume: ValidationHostResume) {
    if (!request || !matchesResponse(request, resume)) throw new ValidationHostRejected();
}

type HostResponseReference = ValidationPlanReference & { writer: PlanWriter; hostResume: ValidationHostResume };

export function preflightValidationHostResponse(ref: HostResponseReference): Promise<void> {
    return preflightResponse(ref, "freshness");
}

export function preflightValidationHostSubmission(ref: HostResponseReference): Promise<void> {
    return preflightResponse(ref, "submission");
}

async function preflightResponse(ref: HostResponseReference, purpose: "freshness" | "submission") {
    const source = await readValidationPlan(ref);
    const checkpoint = readValidationCheckpoint(source.plan);
    const response = ref.hostResume;
    if (checkpoint?.response?.digest === (await hostResponseDigest(JSON.stringify(response)))) return;
    const request = checkpoint && (await expandRequest(source, ref, checkpoint));
    if (!request && purpose === "submission" && supersededRequest(checkpoint?.pending, response)) return;
    assertResponse(request, response);
    if (checkpoint && request?.kind === "reviewer" && response.kind === "reviewer")
        validateReviewerResponse(request, response, checkpoint.ledger);
    if (response.kind === "recorder") parseRecorderSections(response.sections);
    if (response.kind === "task_completed" && !response.report.trim())
        throw new ValidationHostRejected("Provide the completed repair report.");
}

export async function readValidationHostRepairDiff(
    ref: ValidationPlanReference & { identity: ValidationRepairIdentity },
) {
    const source = await readValidationPlan(ref);
    const checkpoint = readValidationCheckpoint(source.plan);
    const request = checkpoint?.pending;
    if (request?.kind !== "repair" || !sameHostIdentity(request.identity, ref.identity))
        throw new ValidationHostRejected();
    const sealedTree = checkpoint && expectedSealedSourceTree(checkpoint);
    if (checkpoint?.publicationRepair && sealedTree) {
        const { evidence } = checkpoint.publicationRepair;
        try {
            const stage = await inspectPlanPublicationRepair({
                ...source,
                evidence,
                expectedTree: sealedTree,
                repairSetup: checkpoint.publicationRepair,
            });
            return await executionGit(stage.cwd, "diff", "--no-ext-diff", "--no-textconv", evidence.targetHead, "--");
        } catch (error) {
            if (error instanceof PublicationSourceChanged) throw new ValidationHostRejected();
            throw error;
        }
    }
    return (await candidate(await getLocation(source, ref))).diff;
}

export async function runValidationAttempt(args: RunValidationAttemptArgs): Promise<WorkflowValidationResult> {
    const { runtime } = args;
    const signal = runtime.kind === "host" ? runtime.signal : undefined;
    const assertLive =
        runtime.kind === "core" ? () => runtime.session.assertLive() : () => assertHostValidationLive(signal);
    const resultBase = { planName: args.planName, projectRoot: args.projectRoot };
    let attempt: ValidationAttempt | undefined;
    const pause = (reason: string, code = "validation_paused"): WorkflowValidationResult => ({
        ...resultBase,
        kind: "paused",
        reason,
        recovery: validationRecovery.retryLater(code, reason),
        ...(args.taskCompletionId &&
            attempt?.checkpoint.lastSettledOperationId !== args.taskCompletionId && {
                retainTaskCompletionClaim: true as const,
            }),
    });
    assertLive();
    if (!args.writer) return pause("Load the Plan for work before running validation.", "plan_writer_required");
    const owner = args.writer;
    const key = owner.token;
    if (running.has(key)) return pause("Validation is already running for this Plan.", "validation_owner_active");
    running.add(key);
    try {
        const source = await readValidationPlan(args);
        if (source.plan.type === "epic")
            return pause(
                "Use Epic integration review and check delivery on the target branch.",
                "epic_integration_required",
            );
        attempt = new ValidationAttempt(source.project, source.plan, owner, assertLive);
        const ports = runtime.kind === "core" ? runtime.bindPorts() : undefined;
        return await runSteps(attempt, args, ports, signal, pause);
    } catch (error) {
        assertLive();
        if (error instanceof ValidationHostShutdown) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        return error instanceof ValidationHostRejected && !args.taskCompletionId
            ? { ...resultBase, kind: "failed", reason }
            : pause(reason);
    } finally {
        running.delete(key);
    }
}

async function emitVerifiedReport(
    session: ValidationSessionPort,
    message: string,
    reportMessageId: string,
    savedCi: ValidationCheckResult | undefined,
    deliveryReport?: DeliveryReport,
    warning?: string,
    failedRecordPlan?: string,
    completionMode?: WorkflowValidationResult["completionMode"],
): Promise<string | undefined> {
    const progress =
        session.getCurrentProgress() ??
        createValidationProgress({
            kind: "workflow",
            cycle: 1,
            maxCycles: SEMANTIC_REVIEW_CYCLES,
        });
    const emit = (text: string, report?: DeliveryReport) =>
        session.emitStatus(
            text,
            "success",
            {
                ...completeValidationProgress(
                    completionMode === "user_verified"
                        ? {
                              ...progress,
                              checks: {
                                  ci: "skipped",
                                  semanticReview: "skipped",
                                  humanReview: "skipped",
                                  merge: "skipped",
                              },
                          }
                        : {
                              ...progress,
                              checks: { ...progress.checks, ci: savedCi ?? progress.checks.ci, merge: "passed" },
                          },
                    true,
                    text,
                ),
                deliveryReport: report,
                completionMode,
                workRecordFailed: Boolean(failedRecordPlan) || report?.workRecordFailed === true,
                workRecordPlanName: failedRecordPlan ?? (report?.workRecordFailed ? report.planName : undefined),
            },
            report ? { messageId: reportMessageId } : undefined,
        );
    try {
        emit(warning ? `${message} ${warning}` : message, deliveryReport);
        return warning;
    } catch (error) {
        await logValidationFailure(
            error instanceof Error ? error : new Error(String(error)),
            "session_delivery_report",
        );
    }
    const unavailable = "Could not show the Delivery Report in this Session. Use wld plans report.";
    try {
        emit(`${message} ${unavailable}`);
    } catch (error) {
        await logValidationFailure(
            error instanceof Error ? error : new Error(String(error)),
            "session_delivery_report",
        );
    }
    return warning ?? unavailable;
}

async function runSteps(
    attempt: ValidationAttempt,
    args: RunValidationAttemptArgs,
    ports: ValidationLoopPorts | undefined,
    signal: AbortSignal | undefined,
    pause: (reason: string, code?: string) => WorkflowValidationResult,
): Promise<WorkflowValidationResult> {
    const { project, writer, executionId, approval } = attempt;
    const result = { planName: attempt.plan.name, projectRoot: project.root };
    const session = ports?.session;
    const publicationContext = {
        signal: signal ?? session?.operationStopSignal,
        setupInteraction: session?.setupInteraction,
    };
    const observe = (observation: Omit<WorkflowOutcomeCapture, "attemptId" | "planId" | "planName" | "session">) =>
        workflowMetrics.outcomes
            .capture(project.root, {
                ...observation,
                attemptId: executionId,
                planId: attempt.plan.id,
                planName: attempt.plan.name,
                session: session?.metricsSession,
            })
            .catch(() => {});
    const observePublication = async () => {
        if (attempt.plan.state.publication.status !== "published") return;
        await observe({
            event: "publication_confirmed",
            category: "recovery",
            operationId: executionId,
            outcome: "succeeded",
            planKind: "PLANNED_CHANGE",
        });
    };
    const reportingWorkflow = session?.getActiveWorkflow();
    const completionId = args.taskCompletionId;
    const repairCompletionId =
        completionId &&
        reportingWorkflow?.triageMeta.planId === attempt.plan.id &&
        reportingWorkflow.executionId === executionId &&
        reportingWorkflow.validationGeneration === attempt.checkpoint.generation &&
        reportingWorkflow.validationRepairGeneration &&
        reportingWorkflow.validationRepairGeneration ===
            (attempt.checkpoint.step === "publication_repair"
                ? attempt.checkpoint.publicationRepair?.generation
                : attempt.checkpoint.step === "repair"
                  ? attempt.checkpoint.repair?.generation
                  : undefined)
            ? completionId
            : undefined;
    const response = args.hostResume;
    let digest = response ? await hostResponseDigest(JSON.stringify(response)) : undefined;
    const priorResponse = attempt.checkpoint.response;
    if (digest && digest === priorResponse?.digest) {
        if (priorResponse.outcome) return { ...result, ...priorResponse.outcome };
        digest = undefined;
    }
    let location: Location | undefined;
    const codeReview: CodeReviewConversationState = { history: [] };
    const source = () => ({ project, plan: attempt.plan });
    const getExecution = async () => {
        if (location) return location;
        const saved = await getLocation(source(), args);
        await restoreValidationTarget(project.root, saved, () => attempt.assertCurrent(), signal);
        if (saved.executionMode === "worktree" && saved.missingPlanningBranch) {
            await attempt.assertCurrent();
            await projectGit.recoverWorktreeBranch(project, attempt.plan.id, saved.executionCwd, saved.worktreeBranch);
        }
        return (location = saved);
    };
    const report = (
        message: string,
        stage: "ci" | "semantic_review" | "human_review" | "merge",
        check: "ci" | "semanticReview" | "humanReview" | "merge",
        status: "running" | "passed" | "failed",
        options?: ValidationStatusOptions,
    ) => {
        if (!session) return;
        emitProgress(
            { session, triageMeta: planTriage(attempt.plan) },
            message,
            status === "failed" ? "error" : "info",
            {
                outcome: "running",
                stage,
                checks: { [check]: status },
            },
            options,
        );
    };

    const reportHookAdjustment = (adjustment?: HookAdjustment) => {
        if (adjustment)
            report(
                `${adjustment.site === "setup" ? "Worktree setup" : "Git hook"} adjusted: ${adjustment.files.join(", ")}.`,
                "merge",
                "merge",
                "running",
            );
    };

    const checkpoint = () => attempt.checkpoint;
    const evidence = (kind: DeliveryEvidenceKind, outcome: string, detail = "") => ({
        version: 1 as const,
        kind,
        outcome,
        detail,
        recordedAt: new Date().toISOString(),
    });
    const onPreservedFiles = async (path: string) => {
        await attempt.save({
            deliveryEvidence: [...checkpoint().deliveryEvidence, evidence("publication-preserved", "Preserved", path)],
        });
        report(buildValidationUserMessage({ kind: "publication_files_preserved", path }), "merge", "merge", "running");
    };
    function publicationSetupFailure(
        error: PublicationSetupRejected | PublicationSetupMovedHistory,
        previous?: PublicationRepair,
    ): PublicationRepair {
        const moved = error instanceof PublicationSetupMovedHistory;
        return {
            ...previous,
            evidence: error.evidence,
            generation: randomUUID(),
            setupPreMerge: error.preMerge,
            setupFailureKind: moved ? "moved_history" : "rejected",
            setupOutput: error.output,
            setupCommand: error.command,
            setupReason: moved ? error.reason : undefined,
            setupExitCode: moved ? undefined : error.exitCode,
            setupLocalCommand: error.localCommand,
            setupHistoryRebuilds: moved ? (previous?.setupHistoryRebuilds ?? 0) + 1 : previous?.setupHistoryRebuilds,
            setupPreservedPath: moved ? error.preservedPath : previous?.setupPreservedPath,
            retrySetupAfterRepair: undefined,
        };
    }

    const afterSemanticReview = (): Partial<ValidationAttemptCheckpoint> => {
        const mode = getCodeReviewMode(project.root);
        if (mode === "none") {
            return {
                step: "publish",
                codeReview: { decision: "not_required", recordedAt: new Date().toISOString() },
            };
        }
        return { step: mode === "ask" ? "offer" : "human" };
    };
    const isQuickFix = () => attempt.plan.settings.classification === "QUICK_FIX";
    const settled = (outcome?: Pick<WorkflowValidationResult, "kind" | "reason" | "recovery">) => {
        if (!digest) return {};
        const saved = { response: { digest, outcome } };
        digest = undefined;
        return saved;
    };
    async function stop(
        reason: string,
        kind: "paused" | "failed" = "paused",
        patch?: Partial<ValidationAttemptCheckpoint>,
    ) {
        await attempt.save({
            ...patch,
            pending: undefined,
            ...settled({ kind, reason }),
        });
        return { ...result, kind, reason };
    }
    function identity() {
        return { attemptId: executionId, generation: randomUUID() };
    }
    async function awaitHost(
        request: ValidationHostRequest,
        patch?: Partial<ValidationAttemptCheckpoint>,
    ): Promise<ValidationHostRequest> {
        if (!checkpoint().pending) await attempt.save({ ...patch, pending: request });
        const expanded = await expandRequest(source(), args, checkpoint());
        if (!expanded) throw new ValidationHostRejected("The candidate changed. Run validation again.");
        if (digest && response) assertResponse(expanded, response);
        return expanded;
    }
    function requestResult(request: ValidationHostRequest): WorkflowValidationResult {
        return { ...result, kind: "host_request", hostRequest: request };
    }
    async function markRepairFailed(reason: string) {
        if (attempt.plan.state.status === PlanStatuses.IN_PROGRESS) return;
        if (attempt.plan.state.status === PlanStatuses.REVIEWED)
            await attempt.advance({ type: "set_status", status: PlanStatuses.IMPLEMENTED });
        const prior = attempt.plan.state.validation;
        if (prior.status !== "failed" || prior.reason !== reason)
            await attempt.advance({
                type: "validation",
                outcome: { status: "failed", reason },
            });
    }

    async function repair(
        reason: string,
        trigger: ValidationRepairTrigger,
        patch?: Partial<ValidationAttemptCheckpoint>,
        reviewReply?: string,
        measurements: readonly ValidationMeasurement[] = [],
    ) {
        const cwd = (await getExecution()).executionCwd;
        const failure = trigger === "ci" ? checkpoint().ciFailure : undefined;
        const failureContext = failure
            ? [failure.runId && `Run ID: ${failure.runId}`, checkpoint().tree && `Candidate: ${checkpoint().tree}`]
                  .filter(Boolean)
                  .join("\n")
            : "";
        const prompt = buildValidationRepairPrompt({
            executionCwd: cwd,
            repairCwd: cwd,
            ...(trigger === "user_follow_up" && { source: "owner_follow_up" }),
            repairsNeeded: [reason, failureContext, reviewReply && `Earlier Code Review reply:\n${reviewReply}`]
                .filter(Boolean)
                .join("\n\n"),
        });
        const generation = randomUUID();
        await attempt.save(
            {
                ...patch,
                step: "repair",
                scenarioEvidence: undefined,
                tree: undefined,
                pending: undefined,
                repair: {
                    reason,
                    prompt,
                    generation,
                    trigger,
                    operationId: generation,
                    baselineTree: patch?.tree ?? checkpoint().tree,
                    sessionId: session?.runSavedRepairTurn ? session.segmentSessionId : undefined,
                },
                repairGeneration: generation,
                repairCompletedOperationId: undefined,
                ciFailure: undefined,
                ...settled(),
            },
            measurements,
        );
        if (trigger !== "user_follow_up") await markRepairFailed(reason);
    }

    async function saveReport(recording?: DeliveryReportRecording) {
        try {
            await attempt.assertCurrent();
            const { plans, workRecords } = openPlanStore(project);
            const epicChildSkipped =
                recording?.status === "skipped" && recording.reason === epicChildRecordingSkipReason;
            const records = !recording || epicChildSkipped ? await workRecords.list(true) : [];
            const existing = epicChildSkipped && records.find(({ planIds }) => planIds.includes(attempt.plan.id));
            const deliveryReport = buildDeliveryReport(
                deliveryReportInput(attempt.plan, checkpoint(), {
                    ...planTriage(attempt.plan),
                    codeReview: getCodeReviewMode(project.root),
                    guidedReview: getGuidedReviewMode(project.root),
                    workRecords: records,
                    recording: existing ? { status: "linked", recordId: existing.id } : recording,
                }),
            );
            attempt.plan = await plans.saveDeliveryReport(writer, JSON.stringify(deliveryReport));
            return deliveryReport;
        } catch (error) {
            await logValidationFailure(error instanceof Error ? error : new Error(String(error)), "delivery_report");
            return undefined;
        }
    }

    await attempt.assertCurrent();
    const noChangesConfirmed = isUserVerifiedWithoutChanges(attempt.plan.state);
    if (noChangesConfirmed && response?.kind === "decision") digest = undefined;
    if (
        (attempt.plan.state.status === PlanStatuses.VERIFIED && checkpoint().step !== "record") ||
        (noChangesConfirmed && !attempt.plan.validationCheckpoint)
    ) {
        return {
            ...result,
            kind: "verified",
            ...(noChangesConfirmed && { completionMode: "user_verified" as const }),
            workRecord: (await openPlanStore(project).workRecords.list(true)).find(
                ({ sourceKey }) => sourceKey === `plan:${attempt.plan.id}`,
            ),
        };
    }
    if (
        attempt.plan.state.status !== PlanStatuses.IMPLEMENTED &&
        attempt.plan.state.status !== PlanStatuses.REVIEWED &&
        attempt.plan.state.status !== PlanStatuses.VERIFIED &&
        !(attempt.plan.state.status === PlanStatuses.IN_PROGRESS && readValidationCheckpoint(attempt.plan)) &&
        !noChangesConfirmed
    )
        return pause(`Validation cannot run while the Plan is ${attempt.plan.state.status}.`);

    let supersededResponse = false;
    if (digest && response) {
        const pending = await expandRequest(source(), args, checkpoint());
        supersededResponse = !pending && supersededRequest(checkpoint().pending, response);
        if (!supersededResponse) assertResponse(pending, response);
    }
    if (noChangesConfirmed) {
        // A restart after User Verification continues recording without asking again or reopening the checkout.
        if (checkpoint().step === "no_changes") await attempt.save({ step: "record", pending: undefined });
    } else if (delivered(attempt.plan)) {
        if (checkpoint().step !== "record") {
            // An accepted deviation invalidates the previous checkpoint. The publication
            // receipt survives and finishPlanPublication checks it again before verifying.
            const accepted = attempt.plan.state.deviations.at(-1)?.acceptedHash === approval;
            if (checkpoint().step !== "publish" && !accepted)
                return pause("Review the published work before continuing.");
            await attempt.save({ step: "record" });
        }
    } else if (session) {
        const active = session.getActiveWorkflow();
        if (active?.triageMeta.planId && active.triageMeta.planId !== writer.id)
            return pause("Leave the active Plan before validating another Plan in this Session.");
        if (!checkpoint().publicationRepair?.commit) {
            const execution = await getExecution();
            const workflow: ActiveExecutionWorkflow = {
                ...(active || {}),
                ...execution,
                project,
                writer,
                executionId,
                planName: attempt.plan.name,
                projectRoot: project.root,
                triageMeta: planTriage(attempt.plan, active?.triageMeta),
                executionAgent: active?.executionAgent ?? "engineer",
                executionStarted: true,
                validationGeneration: attempt.checkpoint.generation,
                validationContinuation: true,
            };
            session.setActiveWorkflow(workflow);
        }
    }

    const reportedGeneration = reportingWorkflow?.validationRepairGeneration;
    if (
        completionId &&
        (checkpoint().lastSettledOperationId === completionId ||
            (reportedGeneration && checkpoint().repairCompletedOperationId === reportedGeneration))
    ) {
        const reason = "This task completion was already recorded. Load the Plan to continue validation.";
        return {
            ...result,
            kind: "paused",
            reason,
            recovery: {
                kind: "terminal",
                code: "task_completion_already_settled",
                action: "none",
                message: reason,
            },
        };
    }
    if (completionId && !repairCompletionId) {
        if (reportedGeneration) return pause("The reported repair does not match the current validation checkpoint.");
        await attempt.save({ lastSettledOperationId: completionId });
    }

    const ciRepairs = () => attempt.plan.validationCounts?.ciRepairs ?? 0;
    const aiReviews = () => {
        const counts = attempt.plan.validationCounts;
        return counts ? counts.fullReviews + counts.shortReviews : 0;
    };
    const spend = (operation: ExtraValidationOperation, operations = checkpoint().extraOperations) =>
        operations?.filter((remaining) => remaining !== operation);

    const checkpointAfterRepair = () =>
        attempt.plan.state.status === PlanStatuses.IN_PROGRESS
            ? {
                  step: "checkpoint" as const,
                  implementationCheckpoint: { report: checkpoint().implementationCheckpoint?.report },
              }
            : { step: "ci" as const, implementationCheckpoint: undefined };

    async function recheckChangedCandidate(completion?: { id: string; generation: string }) {
        const { publicationRepair, sealedSource, stagingMerge } = checkpoint();
        if (publicationRepair || sealedSource || stagingMerge) {
            const path = await preserveSupersededPublicationStage({
                project,
                planId: attempt.plan.id,
                signal: publicationContext.signal,
            });
            if (path) await onPreservedFiles(path);
        }
        if (attempt.plan.state.status === PlanStatuses.REVIEWED)
            await attempt.advance({ type: "set_status", status: PlanStatuses.IMPLEMENTED });
        await attempt.save({
            ...checkpointAfterRepair(),
            fullCheckTree: undefined,
            scenarioEvidence: undefined,
            pending: undefined,
            repair: undefined,
            repairGeneration: undefined,
            tree: undefined,
            afterHumanRepair: undefined,
            reviewRepairTree: undefined,
            codeReview: undefined,
            sealedSource: undefined,
            stagingMerge: undefined,
            publicationRepair: undefined,
            ciFailure: undefined,
            extraOperations: undefined,
            ...settled(),
            ...(completion && {
                lastSettledOperationId: completion.id,
                repairCompletedOperationId: completion.generation,
            }),
        });
        codeReview.conversation = undefined;
        codeReview.history.length = 0;
    }

    async function clearSessionRepair() {
        const active = session?.getActiveWorkflow();
        if (active?.validationRepairGeneration) {
            session?.setActiveWorkflow({ ...active, validationRepairGeneration: undefined });
            await session?.restoreExecutionAgentAfterRepair?.();
        }
    }

    async function markDispatched(
        repair: NonNullable<ValidationAttemptCheckpoint["repair"]>,
        pending?: Extract<ValidationHostRequest, { kind: "repair" }>,
    ) {
        const saved = checkpoint();
        const sessionDispatch = session?.runSavedRepairTurn && {
            sessionDispatchGeneration: repair.generation,
        };
        if (saved.repair?.dispatched || saved.pending?.kind === "repair") {
            if (sessionDispatch) await attempt.save({ repair: { ...repair, ...sessionDispatch } });
            else if (pending && !saved.pending) await attempt.save({ pending });
            return;
        }
        const { trigger, operationId } = repair;
        const followUp = trigger === "user_follow_up";
        const phase = trigger === "review" ? "semantic" : trigger === "human" ? "delivery" : "mechanical";
        await attempt.save(
            {
                repair: { ...repair, dispatched: true, ...sessionDispatch },
                pending,
                ...(!followUp && {
                    extraOperations:
                        trigger === "ci" && ciRepairs() >= CI_REPAIR_CYCLES
                            ? spend("ci_repair")
                            : saved.extraOperations,
                    deliveryEvidence: [
                        ...saved.deliveryEvidence,
                        evidence(
                            trigger === "ci" ? "ci-repair" : trigger === "review" ? "ai-repair" : "human-revision",
                            "Started",
                        ),
                    ],
                }),
            },
            trigger === "human" || followUp ? [] : [trigger === "ci" ? "ciRepairs" : "aiRepairs"],
        );
        if (session) {
            const failedCheck = trigger === "ci" ? "ci" : trigger === "review" ? "semanticReview" : "humanReview";
            emitProgress(
                { session, triageMeta: planTriage(attempt.plan) },
                followUp
                    ? "Engineer is working on the owner's follow-up."
                    : "Validation Repair Engineer is working on the saved failure.",
                "info",
                {
                    outcome: "running",
                    stage: "engineer_repair",
                    ...(!followUp && { checks: { [failedCheck]: "failed" } }),
                },
            );
        }
        if (trigger !== "human" && !followUp) {
            await observe({
                event: "validation_repair_started",
                category: "recovery",
                operationId,
                phase,
                outcome: "ongoing",
            });
        }
        await observe({
            event: "repair_round",
            category: "recovery",
            operationId,
            roundId: operationId,
            phase,
            outcome: "ongoing",
        });
    }

    if (supersededResponse) await recheckChangedCandidate();

    let retriedChangingCI = false;
    while (true) {
        await attempt.assertCurrent();
        const saved = checkpoint();
        const pendingRepair = saved.step === "repair" ? saved.repair : undefined;
        // A saved prompt can outlive a failed Plan write. Count it before accepting completion or rechecking the work.
        if (
            pendingRepair &&
            pendingRepair.sessionId === session?.segmentSessionId &&
            pendingRepair.sessionDispatchGeneration !== pendingRepair.generation &&
            session?.hasSavedRepairDispatch?.(pendingRepair.generation)
        ) {
            await markDispatched(pendingRepair);
            continue;
        }
        const noChangesDecision = saved.step === "no_changes" || saved.step === "no_changes_follow_up";
        const answeringNoChanges = noChangesDecision && digest && response?.kind === "decision";
        const current =
            saved.step === "checkpoint" ||
            saved.step === "record" ||
            saved.publicationRepair ||
            delivered(attempt.plan) ||
            answeringNoChanges
                ? undefined
                : await candidate(await getExecution());
        const repairInFlight = saved.repair?.dispatched || saved.pending?.kind === "repair";
        const sealed = saved.sealedSource;
        const expected = { ...saved };
        if (saved.step === "repair") expected.tree = saved.repair?.baselineTree;
        if (sealed) {
            expected.tree = sealed.fold?.tree ?? expectedSealedSourceTree(saved);
            expected.head = sealed.commit;
            if (
                sealed.fold &&
                current?.head &&
                current.tree === sealed.fold.tree &&
                (await hookFoldMatchesHead(
                    (await getExecution()).executionCwd,
                    sealed.fold,
                    current.head,
                    publicationContext.signal,
                ))
            )
                expected.head = current.head;
        }
        if (
            current &&
            (saved.step !== "ci" || saved.fullCheckTree !== undefined) &&
            !repairInFlight &&
            (noChangesDecision ? current.diff.trim() : !sameCandidate(current, expected))
        ) {
            await recheckChangedCandidate();
            continue;
        }

        switch (saved.step) {
            case "checkpoint": {
                const execution = await getExecution();
                let output = saved.implementationCheckpoint?.hookOutput;
                if (output === undefined) {
                    const completed = await finalizePlanImplementation({
                        executionContext: {
                            project,
                            writer,
                            executionId,
                            triageMeta: planTriage(attempt.plan),
                        },
                        executionReport: saved.implementationCheckpoint?.report ?? saved.lastRepairReport,
                        signal: publicationContext.signal,
                    });
                    attempt.plan = await openPlanStore(project).plans.checkWriter(writer);
                    attempt.checkpoint = readValidationCheckpoint(attempt.plan) ?? saved;
                    if (!completed.hookRejected) {
                        reportHookAdjustment(completed.adjustment);
                        await attempt.save({ step: "ci", implementationCheckpoint: undefined });
                        break;
                    }
                    output = completed.hookRejected.output;
                }
                const { tree, head, ancestor } = await candidate(execution);
                const reason = `Git commit hook rejected the implementation checkpoint.\n\nGit hook output:\n${output}`;
                if (ciRepairs() < CI_REPAIR_CYCLES || saved.extraOperations?.includes("ci_repair")) {
                    await repair(reason, "ci", { tree, head, ancestor });
                } else {
                    await attempt.save({
                        step: "ci_failed",
                        tree,
                        head,
                        ancestor,
                        ciFailure: { reason },
                    });
                }
                break;
            }
            case "ci": {
                if (attempt.plan.state.status === PlanStatuses.REVIEWED)
                    await attempt.advance({ type: "set_status", status: PlanStatuses.IMPLEMENTED });
                if (current?.tree && !current.diff.trim() && !isQuickFix()) {
                    await attempt.save({
                        step: "no_changes",
                        pending: undefined,
                        afterHumanRepair: undefined,
                        reviewRepairTree: undefined,
                        codeReview: undefined,
                        tree: current.tree,
                        head: current.head,
                        ancestor: current.ancestor,
                    });
                    break;
                }
                const { executionCwd: cwd, executionMode } = await getExecution();
                const mode = workflowExecutionPreferences.read(project.root).mechanicalValidation;
                const previousCheck = latestMechanicalEvidence(saved.deliveryEvidence);
                // Older checkpoints did not label coverage. A failed legacy CI entry was a full check,
                // even after starting its repair cleared ciFailure.
                const legacyFullFailure =
                    !previousCheck?.coverage &&
                    (previousCheck?.kind === "ci" ? previousCheck.outcome !== "Exit 0" : Boolean(saved.ciFailure));
                const quickFixNeedsFull = saved.quickFixRequiresFull || legacyFullFailure;
                const eligibleBase = isQuickFix()
                    ? quickFixNeedsFull
                        ? undefined
                        : current?.ancestor
                    : saved.fullCheckTree;
                const affectedSince =
                    mode === "auto" && executionMode !== "non_git_in_place" ? eligibleBase : undefined;
                const scenarioTests =
                    affectedSince && current?.head
                        ? await findClaimedScenarioFiles(
                              cwd,
                              current.head,
                              claimedScenarios(attempt.plan.body, attempt.plan.name),
                          ).catch(() => [])
                        : undefined;
                await attempt.assertCurrent();
                const waitingForCommand =
                    mode !== "off" &&
                    !ports &&
                    saved.pending?.kind === "decision" &&
                    saved.pending.identity.key === "validation-command";
                const checkOptions: ValidationLocalCIOptions = {
                    cwd,
                    affectedSince,
                    scenarioTests,
                    onCommandStart(_command, check) {
                        report(buildValidationUserMessage({ kind: "ci_running", check }), "ci", "ci", "running");
                    },
                };
                let checkedCandidate = current;
                const started = performance.now();
                const runId = randomUUID();
                const ci = waitingForCommand
                    ? { kind: "command_missing" as const }
                    : ports
                      ? await ports.localCI.run({
                            ...checkOptions,
                            async afterCommandSaved() {
                                await attempt.assertCurrent();
                                checkedCandidate = await candidate(await getExecution());
                            },
                        })
                      : await workflowValidationCommand.run({
                            ...checkOptions,
                            settingsPolicy: "exact-project",
                            signal,
                        });
                if (!waitingForCommand && ci.kind !== "skipped") {
                    await observe({
                        event: "validation_attempt",
                        category: "validation",
                        operationId: runId,
                        phase: "mechanical",
                        attempt: ciRepairs() + 1,
                        elapsedMs: Math.round(performance.now() - started),
                        outcome:
                            ci.kind === "completed"
                                ? ci.exitCode === 0 && !ci.timedOut
                                    ? "succeeded"
                                    : "failed"
                                : ci.kind === "canceled"
                                  ? "interrupted"
                                  : "incomplete",
                    });
                }
                if (ci.kind === "command_missing") {
                    const request = await awaitHost({
                        kind: "decision",
                        identity: {
                            ...identity(),
                            kind: "decision",
                            key: "validation-command",
                        },
                        interaction: {
                            type: "text",
                            prompt: "Enter the Project validation command.",
                        },
                    });
                    if (!digest || response?.kind !== "decision") return requestResult(request);
                    const value = response.answer.value?.trim();
                    if (response.answer.outcome !== "text" || !value) return stop("A validation command is required.");
                    await attempt.assertCurrent();
                    await workflowValidationCommand.save(cwd, value, "ordinary-project");
                    await attempt.save({ pending: undefined, ...settled() });
                    continue;
                }
                await attempt.assertCurrent();
                if (ci.kind === "skipped") {
                    const message = buildValidationUserMessage({ kind: "checks_skipped" });
                    const captured = await candidate(await getExecution());
                    const claimed = claimedScenarios(attempt.plan.body, attempt.plan.name);
                    await attempt.save({
                        step: saved.afterHumanRepair ? "human" : "review",
                        tree: captured.tree,
                        head: captured.head,
                        ancestor: captured.ancestor,
                        fullCheckTree: undefined,
                        quickFixRequiresFull: undefined,
                        ciFailure: undefined,
                        afterHumanRepair: undefined,
                        pending: undefined,
                        deliveryEvidence: [...saved.deliveryEvidence, evidence("ci-skip", "Skipped", message)],
                        scenarioEvidence: claimed.length
                            ? await collectScenarioEvidence({ cwd, commit: captured.head, claimed, suitePassed: false })
                            : undefined,
                        ...settled(),
                    });
                    if (session)
                        emitProgress({ session, triageMeta: planTriage(attempt.plan) }, message, "info", {
                            stage: "cycle",
                            outcome: "running",
                            checks: { ci: "skipped" },
                        });
                    break;
                }
                if (ci.kind === "canceled" || ci.kind === "operational_failure") {
                    if (ci.kind === "operational_failure" && saved.fullCheckTree) {
                        await attempt.save({ fullCheckTree: undefined });
                    }
                    await observe({
                        event: "operational_recovery",
                        category: "recovery",
                        operationId: randomUUID(),
                        phase: "mechanical",
                        outcome: "ongoing",
                    });
                    return stop(getCiFailureReason(ci));
                }
                const failed = ci.exitCode !== 0 || ci.timedOut;
                const reason = failed ? getCiFailureReason(ci) : undefined;
                // Record the completed run even if candidate or scenario evidence collection fails.
                const snapshot = await getExecution()
                    .then(candidate)
                    .then(async (captured) => {
                        const unchanged = checkedCandidate !== undefined && sameCandidate(captured, checkedCandidate);
                        const claimed =
                            unchanged && !failed ? claimedScenarios(attempt.plan.body, attempt.plan.name) : [];
                        const scenarioEvidence = claimed.length
                            ? await collectScenarioEvidence({
                                  cwd,
                                  commit: captured.head,
                                  claimed,
                                  suitePassed: ci.check.coverage === "full",
                                  resultsPath: workflowValidationCommand.resultsPath(cwd),
                                  runStartedAt: ci.runStartedAt,
                              })
                            : undefined;
                        return { kind: "captured" as const, unchanged, scenarioEvidence };
                    })
                    .catch((error: Error) => ({ kind: "failed" as const, error }));
                const unchanged = snapshot.kind === "captured" && snapshot.unchanged;
                await attempt.save(
                    {
                        step: !unchanged ? "ci" : failed ? "ci_failed" : saved.afterHumanRepair ? "human" : "review",
                        scenarioEvidence: snapshot.kind === "captured" ? snapshot.scenarioEvidence : undefined,
                        ciFailure: unchanged && reason ? { reason, logPath: ci.logPath, runId } : undefined,
                        fullCheckTree:
                            failed || !unchanged
                                ? undefined
                                : ci.check.coverage === "full"
                                  ? checkedCandidate?.tree
                                  : saved.fullCheckTree,
                        quickFixRequiresFull: isQuickFix() && failed && ci.check.coverage === "full" ? true : undefined,
                        extraOperations: unchanged ? saved.extraOperations : undefined,
                        afterHumanRepair: failed || !unchanged ? saved.afterHumanRepair : undefined,
                        tree: checkedCandidate?.tree,
                        head: checkedCandidate?.head,
                        ancestor: checkedCandidate?.ancestor,
                        pending: undefined,
                        deliveryEvidence: [
                            ...saved.deliveryEvidence,
                            {
                                ...evidence("ci", ci.timedOut ? "Timed out" : `Exit ${ci.exitCode}`, ci.logPath),
                                coverage: ci.check,
                            },
                        ],
                    },
                    ["ciRuns"],
                );
                await observe({
                    event: "verification_command_completed",
                    category: "validation",
                    operationId: runId,
                    outcome: ci.timedOut ? "timed_out" : failed ? "failed" : "succeeded",
                });
                if (snapshot.kind === "failed") throw snapshot.error;
                if (!unchanged) {
                    if (retriedChangingCI)
                        return pause(
                            "The execution worktree changed while the validation command ran. Run it again on the updated work.",
                        );
                    retriedChangingCI = true;
                    await recheckChangedCandidate();
                    continue;
                }
                if (reason) report(reason, "ci", "ci", "failed");
                else
                    report(
                        buildValidationUserMessage({ kind: "checks_passed", check: ci.check }),
                        "ci",
                        "ci",
                        "passed",
                    );
                break;
            }
            case "no_changes": {
                const completionReport = saved.lastRepairReport ?? attempt.plan.state.progress ?? "";
                const prompt = buildValidationUserMessage({ kind: "no_changes_prompt", report: completionReport });
                const request = await awaitHost({
                    kind: "decision",
                    identity: { ...identity(), kind: "decision", key: "no_changes" },
                    interaction: {
                        type: "select",
                        prompt,
                        options: [
                            { value: "verify", label: "Mark verified" },
                            { value: "engineer_follow_up", label: "Send follow-up to Engineer" },
                            { value: "stop", label: "Come back later" },
                        ],
                    },
                });
                if (request.kind !== "decision") throw new ValidationHostRejected();
                if (!session && (!digest || response?.kind !== "decision")) return requestResult(request);
                const answer = session
                    ? await session.requestInteraction(request.interaction)
                    : response?.kind === "decision"
                      ? response.answer
                      : undefined;
                const pending = "The Plan is waiting for the owner's confirmation. Continue validation to answer.";
                if (
                    answer?.outcome !== "selected" ||
                    answer.canceled ||
                    (answer.value !== "verify" && answer.value !== "engineer_follow_up")
                )
                    return pause(answer?.message || pending, VALIDATION_OWNER_RESUME_REQUIRED);
                const updated = await candidate(await getLocation(source(), args));
                if (updated.diff.trim()) {
                    await recheckChangedCandidate();
                    break;
                }
                if (answer.value === "engineer_follow_up") {
                    await attempt.save({ step: "no_changes_follow_up", pending: undefined, ...settled() });
                    break;
                }
                await attempt.advance({
                    type: "user_verify",
                    at: new Date().toISOString(),
                    note: buildValidationUserMessage({ kind: "no_changes_note", report: completionReport }),
                    withoutRepositoryChanges: true,
                });
                await attempt.save({ step: "record", pending: undefined, head: updated.head, ...settled() });
                continue;
            }
            case "ci_failed":
            case "semantic_limit":
            case "validation_follow_up":
            case "no_changes_follow_up": {
                const failure = saved.ciFailure;
                if (saved.step === "ci_failed") {
                    if (canSkipVerificationCommand(project.root, saved)) {
                        await attempt.save({ step: "ci", pending: undefined, extraOperations: spend("ci_repair") });
                        break;
                    }
                    if (!failure) return pause("The saved CI failure is unavailable.");
                    await markRepairFailed(failure.reason);
                    if (ciRepairs() < CI_REPAIR_CYCLES || saved.extraOperations?.includes("ci_repair")) {
                        await repair(failure.reason, "ci");
                        break;
                    }
                }
                const noChangesFollowUp = saved.step === "no_changes_follow_up";
                const followUp = noChangesFollowUp || saved.step === "validation_follow_up";
                const prompt = buildValidationUserMessage(
                    failure
                        ? {
                              kind: "ci_limit",
                              repairs: ciRepairs(),
                              checkpoint: attempt.plan.state.status === PlanStatuses.IN_PROGRESS,
                              check: latestMechanicalEvidence(saved.deliveryEvidence)?.coverage,
                          }
                        : {
                              kind: "semantic_limit",
                              planName: attempt.plan.name,
                              rounds: aiReviews(),
                              openCount: openItems(saved.ledger).length,
                          },
                );
                const request = await awaitHost({
                    kind: "decision",
                    identity: {
                        ...identity(),
                        kind: "decision",
                        key: followUp ? saved.step : failure ? "ci_limit" : "semantic_limit",
                    },
                    interaction: followUp
                        ? {
                              type: "text",
                              prompt: noChangesFollowUp
                                  ? "Tell the Engineer what to do next."
                                  : "Tell the Repair Engineer what to change.",
                              allowEmpty: true,
                          }
                        : {
                              type: "select",
                              prompt,
                              options: [
                                  { value: "continue", label: "Continue validation" },
                                  { value: "engineer_follow_up", label: "Send follow-up to Engineer" },
                                  ...(!failure ? [{ value: "code_review", label: "Open code review" }] : []),
                                  { value: "stop", label: "Come back later" },
                              ],
                          },
                });
                if (request.kind !== "decision") throw new ValidationHostRejected();
                if (!session && (!digest || response?.kind !== "decision")) return requestResult(request);
                const answer = session
                    ? await session.requestInteraction(request.interaction)
                    : response?.kind === "decision"
                      ? response.answer
                      : undefined;
                await attempt.assertCurrent();
                if (noChangesFollowUp && (answer?.outcome !== "text" || answer.canceled || !answer.value?.trim())) {
                    const reason = "No follow-up instructions were sent. Resume validation to return to the decision.";
                    const paused = pause(reason, VALIDATION_OWNER_RESUME_REQUIRED);
                    await attempt.save({
                        step: "no_changes",
                        pending: undefined,
                        ...settled({ kind: "paused", reason, recovery: paused.recovery }),
                    });
                    return paused;
                }
                const updated = await candidate(await getExecution());
                if (noChangesFollowUp && updated.diff.trim()) {
                    await recheckChangedCandidate();
                    break;
                }
                if (!noChangesFollowUp && !sameCandidate(updated, saved)) {
                    await recheckChangedCandidate();
                    break;
                }
                if (followUp) {
                    if (answer?.outcome !== "text" || answer.canceled || !answer.value?.trim())
                        return stop("No follow-up instructions were sent.", "paused", {
                            step: failure ? "ci_failed" : "semantic_limit",
                        });
                    const followUpText = `Engineer follow-up:\n${answer.value.trim()}`;
                    if (noChangesFollowUp) {
                        const completionReport = saved.lastRepairReport ?? attempt.plan.state.progress;
                        const instructions = [
                            followUpText,
                            completionReport && `Previous completion report:\n${completionReport}`,
                        ]
                            .filter(Boolean)
                            .join("\n\n");
                        await repair(instructions, "user_follow_up", {
                            tree: updated.tree,
                            head: updated.head,
                            ancestor: updated.ancestor,
                        });
                    } else {
                        const reason = failure?.reason ?? renderOpenItems(saved.ledger);
                        await repair(`${reason}\n\n${followUpText}`, failure ? "ci" : "review", {
                            extraOperations: undefined,
                        });
                    }
                    break;
                }
                if (answer?.outcome !== "selected" || answer.canceled) return pause(prompt);
                if (answer.value === "engineer_follow_up") {
                    await attempt.save({ step: "validation_follow_up", pending: undefined, ...settled() });
                    break;
                }
                if (answer.value === "continue") {
                    if (failure) {
                        await repair(failure.reason, "ci", { extraOperations: extraValidationOperations });
                    } else {
                        await attempt.save({
                            step: "review",
                            pending: undefined,
                            extraOperations: extraValidationOperations,
                            ...settled(),
                        });
                    }
                    break;
                }
                if (answer.value === "code_review" && !failure) {
                    await attempt.save({
                        step: "human",
                        pending: undefined,
                        deliveryEvidence: [
                            ...saved.deliveryEvidence,
                            evidence("ai-skip", "Human takeover", "The user chose to continue with Code Review."),
                        ],
                        ...settled(),
                    });
                    break;
                }
                return pause(prompt);
            }
            case "review": {
                const execution = await getExecution();
                // Attached hosts can inspect files in place. The native Reviewer needs a Git diff.
                if (
                    (session && saved.rounds === 0 && execution.executionMode === "non_git_in_place") ||
                    (isQuickFix() && !current?.diff.trim())
                ) {
                    await attempt.save({
                        ...afterSemanticReview(),
                        pending: undefined,
                        deliveryEvidence: [
                            ...saved.deliveryEvidence,
                            evidence("ai-skip", "Skipped", "No Git patch to review."),
                        ],
                        ...settled(),
                    });
                    report(
                        "AI review skipped because there is no Git patch to review.",
                        "semantic_review",
                        "semanticReview",
                        "passed",
                    );
                    break;
                }
                const extraReview = aiReviews() >= SEMANTIC_REVIEW_CYCLES;
                if (
                    extraReview &&
                    !saved.extraOperations?.includes("ai_review") &&
                    saved.pending?.kind !== "reviewer"
                ) {
                    await attempt.save({ step: "semantic_limit" });
                    break;
                }
                const round = saved.rounds + 1;
                const requiredScope =
                    round > 2 && saved.reviewRepairTree && current?.tree !== saved.reviewRepairTree ? "repair" : "full";
                const reviewMode = requiredScope === "repair" ? "verify" : "discovery";
                const stored: ReviewerRequest = {
                    kind: "reviewer",
                    identity: {
                        ...identity(),
                        semanticRound: round,
                        reviewMode,
                        correctionCount: 0,
                        diffHash: current?.tree
                            ? createHash("sha256")
                                  .update(
                                      [current.head, current.ancestor, current.tree, saved.reviewRepairTree].join(":"),
                                  )
                                  .digest("hex")
                            : approval,
                    },
                    prompt: "",
                    cwd: execution.executionCwd,
                    reviewMode,
                    requiredScope,
                    fullDiff: "",
                    repairDiff: "",
                    inherited: [],
                };
                const request = await awaitHost(
                    stored,
                    extraReview ? { extraOperations: spend("ai_review") } : undefined,
                );
                if (request.kind !== "reviewer") throw new ValidationHostRejected();
                if (!session && (!digest || response?.kind !== "reviewer")) return requestResult(request);
                report(
                    "Reviewing the implementation against the Plan.",
                    "semantic_review",
                    "semanticReview",
                    "running",
                );
                const outcome = session
                    ? await runSemanticReviewer(session, request, saved.ledger)
                    : response?.kind === "reviewer"
                      ? validateReviewerResponse(request, response, saved.ledger)
                      : undefined;
                await attempt.assertCurrent();
                if (!sameCandidate(await candidate(execution), saved)) {
                    await recheckChangedCandidate();
                    break;
                }
                if (!outcome)
                    return pause(
                        (response?.kind === "reviewer" && response.failure?.message) ||
                            "The Reviewer did not return a review verdict.",
                    );
                const { ledger, counts } = applyRoundFindings(saved.ledger, outcome.findings, round);
                const measurement = { id: request.identity.generation, round, scope: request.requiredScope, ...counts };
                const deliveryEvidence = [
                    ...saved.deliveryEvidence,
                    evidence("ai", outcome.approved ? "Approved" : "Findings"),
                ];
                if (!outcome.approved) {
                    const reason = renderOpenItems(ledger) || outcome.feedback || "Semantic review requested changes.";
                    await repair(
                        reason,
                        "review",
                        {
                            rounds: round,
                            ledger,
                            deliveryEvidence,
                        },
                        undefined,
                        [measurement],
                    );
                } else {
                    await attempt.save(
                        {
                            ...afterSemanticReview(),
                            pending: undefined,
                            deliveryEvidence,
                            ledger,
                            rounds: round,
                            ...settled(),
                        },
                        [measurement],
                    );
                    report("Semantic review passed.", "semantic_review", "semanticReview", "passed");
                }
                await observe({
                    event: "validation_review_accepted",
                    category: "validation",
                    operationId: measurement.id,
                    round,
                    outcome: outcome.outcome,
                    reviewScope: measurement.scope,
                    newIssueCount: counts.newIssues,
                    stillFailingCount: counts.stillFailing,
                    reopenedCount: counts.reopened,
                    advisoryCount: outcome.advisories.length,
                });
                break;
            }
            case "offer":
            case "human": {
                const offer = saved.step === "offer";
                const execution = await getExecution();
                if (attempt.plan.state.status === PlanStatuses.IMPLEMENTED)
                    await attempt.advance({ type: "set_status", status: PlanStatuses.REVIEWED });
                const pendingMessage = buildValidationUserMessage({
                    kind: "human_review_pending",
                    planName: attempt.plan.name,
                });
                if (session && !offer)
                    codeReview.conversation ??= {
                        id: randomUUID(),
                        agentLabel: "Engineer",
                        revision: 0,
                        events: [],
                    };
                const interaction = offer
                    ? {
                          type: "select" as const,
                          prompt: "Review the changes before publishing?",
                          options: [
                              { value: "open", label: "Open code review" },
                              { value: "skip", label: "Skip code review" },
                              { value: "close", label: "Come back later" },
                          ],
                          _meta: { presentation: "code_review_offer" as const },
                      }
                    : {
                          type: "code_review" as const,
                          prompt: "Review the implementation before publishing.",
                          _meta: {
                              planName: attempt.plan.name,
                              ...(execution.executionMode === "worktree" && {
                                  targetBranch: execution.worktreeBaseBranch,
                                  targetBaseRef: execution.worktreeBaseRef,
                                  initialTargetCommit: execution.initialTargetCommit,
                              }),
                          },
                      };
                const request = session
                    ? undefined
                    : await awaitHost({
                          kind: "decision",
                          identity: { ...identity(), kind: "decision", key: saved.step },
                          interaction,
                      });
                if (request && (!digest || response?.kind !== "decision")) return requestResult(request);
                report("Waiting for code review.", "human_review", "humanReview", "running", {
                    interactionPresentation: "code_review",
                });
                const answer = session
                    ? await session.requestInteraction({
                          ...interaction,
                          _meta: {
                              ...interaction._meta,
                              planContent: attempt.plan.body,
                              planTitle: codeReviewPlanTitle(attempt.plan.body, attempt.plan.name),
                              planAttrs: planTriage(attempt.plan),
                              diffText: current?.diff ?? "",
                              sourceTrees: current?.tree
                                  ? { ancestor: current.ancestor, tree: current.tree }
                                  : undefined,
                              executionCwd: execution.executionCwd,
                              ...(!offer && {
                                  reviewConversation: codeReview.conversation,
                                  ...(execution.executionMode === "worktree" && {
                                      readCodeReviewSnapshot: () => gitCandidate(execution),
                                  }),
                                  onSurfaceReady: ({ url }: { url: string }) =>
                                      report(
                                          buildValidationUserMessage({ kind: "human_review_wait", reviewUrl: url }),
                                          "human_review",
                                          "humanReview",
                                          "running",
                                          { interactionPresentation: "code_review" },
                                      ),
                              }),
                          },
                      })
                    : response?.kind === "decision"
                      ? response.answer
                      : undefined;
                await attempt.assertCurrent();
                if (!sameCandidate(await candidate(execution), saved)) {
                    await recheckChangedCandidate();
                    break;
                }
                if (!answer || answer.outcome === "unsupported") return stop(answer?.message || pendingMessage);
                if (offer) {
                    if (
                        answer.canceled ||
                        answer.outcome !== "selected" ||
                        (answer.value !== "open" && answer.value !== "skip")
                    )
                        return stop(pendingMessage);
                    await attempt.save({
                        step: answer.value === "open" ? "human" : "publish",
                        pending: undefined,
                        ...(answer.value === "skip" && {
                            codeReview: { decision: "skipped", recordedAt: new Date().toISOString() },
                        }),
                        ...settled(),
                    });
                    break;
                }
                const decision = normalizeHumanReview(answer);
                if (decision.canceled) {
                    if (!session) return stop(pendingMessage);
                    codeReview.conversation = undefined;
                    const prompt = "Code Review is still pending. Pick Retry to open it again, or come back later.";
                    report(prompt, "human_review", "humanReview", "running");
                    const retry = await session.requestInteraction({
                        type: "select",
                        prompt,
                        options: [
                            { value: "retry", label: "Retry" },
                            { value: "stop", label: "Come back later" },
                        ],
                    });
                    if (retry.outcome === "selected" && !retry.canceled && retry.value === "retry") break;
                    return stop(pendingMessage);
                }
                const hasFeedback = Boolean(
                    decision.feedback.trim() || decision.annotations.length || decision.images.length,
                );
                if (!decision.approved && !hasFeedback) return stop("Code review is waiting for approval or feedback.");
                const humanReviewRounds = (saved.humanReviewRounds ?? 0) + 1;
                const recordDecision = () =>
                    workflowMetrics.recording
                        .record(
                            {
                                event: "code_review_decision",
                                category: "validation",
                                details: {
                                    decision: decision.approved ? "approved" : "changes_requested",
                                    semanticRound: saved.rounds,
                                    ...(saved.rounds > 0 &&
                                        openItems(saved.ledger).length === 0 && { aiReviewOutcome: "approved" }),
                                    codeReviewRound: humanReviewRounds,
                                    hasFeedback,
                                    annotationCount: decision.annotations.length,
                                },
                            },
                            project.root,
                        )
                        .catch(() => {});
                if (decision.approved) {
                    const entry = evidence("human", "Approved");
                    await attempt.save({
                        step: "publish",
                        pending: undefined,
                        humanReviewRounds,
                        deliveryEvidence: [...saved.deliveryEvidence, entry],
                        codeReview: { decision: "approved", recordedAt: entry.recordedAt },
                        ...settled(),
                    });
                    await recordDecision();
                    report("Code review approved.", "human_review", "humanReview", "passed", {
                        interactionPresentation: "code_review",
                    });
                    break;
                }
                const feedback = buildHumanReviewFeedbackText(decision.feedback, decision.annotations);
                if (session && decision.conversationTurn && codeReview.conversation) {
                    const fullDiff = current?.diff ?? "";
                    const history = codeReview.history.map(({ role, text }) => `${role}: ${text}`).join("\n\n");
                    const outcome = await session.runIsolatedAgentSession({
                        kind: "feedback_engineer",
                        conversationTurn: true,
                        agentName: agentRegistry.ids.isolated.REVIEWER_FEEDBACK_ENGINEER,
                        userRequest: [
                            "Answer the user's Code Review message about this Plan. If the user asks for a code change, make it and call task_completed. A reply alone needs no completion tool.",
                            `## Plan\n${attempt.plan.body}`,
                            ...(history ? [`## Earlier Code Review messages\n${history}`] : []),
                            `## Current Code Review message\n${feedback}`,
                        ].join("\n\n"),
                        cwd: execution.executionCwd,
                        images: decision.images,
                        review: {
                            fullDiff,
                            repairDiff: "",
                            requiredScope: "full",
                            inspection: new ReviewInspection([]),
                        },
                    });
                    await attempt.assertCurrent();
                    const updated = await candidate(execution);
                    const reply = outcome.outcome === "completed" ? outcome.taskReport.report : outcome.failure.message;
                    codeReview.history.push({ role: "user", text: feedback });
                    if (reply.trim()) {
                        if (outcome.outcome === "completed") codeReview.history.push({ role: "agent", text: reply });
                        codeReview.conversation.events.push({
                            type: "assistant_text_delta",
                            messageId: randomUUID(),
                            agentName: "Engineer",
                            delta: reply,
                        });
                    }
                    if (execution.executionMode === "worktree" && updated.diff === fullDiff) {
                        if (!sameCandidate(updated, saved)) await recheckChangedCandidate();
                        break;
                    }
                    if (outcome.outcome === "completed" && outcome.taskReport.completed) {
                        await markRepairFailed(feedback);
                        await attempt.save({
                            step: "ci",
                            scenarioEvidence: undefined,
                            pending: undefined,
                            humanReviewRounds,
                            lastRepairReport: outcome.taskReport.report,
                            deliveryEvidence: [...saved.deliveryEvidence, evidence("human-revision", "Started")],
                            afterHumanRepair: true,
                            tree: updated.tree,
                            head: updated.head,
                            ancestor: updated.ancestor,
                        });
                        await recordDecision();
                        break;
                    }
                    await repair(
                        feedback,
                        "human",
                        { humanReviewRounds, tree: updated.tree, head: updated.head, ancestor: updated.ancestor },
                        reply.trim(),
                    );
                    await recordDecision();
                    if (session.runSavedRepairTurn) break;
                    return stop(
                        "The Engineer has not finished the Code Review changes. Continue validation to resume repair.",
                    );
                }
                await repair(feedback, "human", { humanReviewRounds });
                await recordDecision();
                break;
            }
            case "repair": {
                const execution = await getExecution();
                let repair = saved.repair;
                if (!repair) return stop("The saved repair instructions are missing.");
                if (session && repair.sessionId !== session.segmentSessionId) {
                    if (repair.sessionId && repair.trigger === "review")
                        return pause("Resume this repair from its original Session.");
                    // A new conversation must not accept reports from the previous Session's segment.
                    const generation = repair.sessionId ? randomUUID() : repair.generation;
                    repair = { ...repair, sessionId: session.segmentSessionId, generation };
                    await attempt.save({ repair, repairGeneration: generation });
                }
                if (repair.trigger !== "user_follow_up") await markRepairFailed(repair.reason);
                const phase =
                    repair.trigger === "review" ? "semantic" : repair.trigger === "human" ? "delivery" : "mechanical";
                const active = session?.getActiveWorkflow();
                const repairWorkflow = active && {
                    ...active,
                    validationRepairGeneration: repair.generation,
                };
                if (repairWorkflow) session?.setActiveWorkflow(repairWorkflow);

                let completed;
                const reportedCompletion =
                    repairCompletionId && repair.generation === reportingWorkflow?.validationRepairGeneration;
                let repairReport = reportedCompletion ? args.taskCompletionReport : undefined;
                const prepareDispatch = async () => {
                    if (!repairInFlight && !sameCandidate(await candidate(execution), expected)) {
                        await recheckChangedCandidate();
                        throw new CandidateChangedDuringDispatch();
                    }
                    await attempt.assertCurrent();
                };
                try {
                    if (!reportedCompletion && session) {
                        const request = {
                            userRequest: repair.prompt,
                            cwd: execution.executionCwd,
                            repairGeneration: repair.generation,
                        };
                        if (session.runSavedRepairTurn) {
                            completed = await session.runSavedRepairTurn({
                                ...request,
                                dispatched: repair.sessionDispatchGeneration === repair.generation,
                                prepareDispatch,
                                recordDispatch: () => markDispatched(repair),
                            });
                            if (!completed) {
                                const context = { cwd: request.cwd, repairGeneration: request.repairGeneration };
                                const handoff: ValidationRepairHandoff =
                                    repair.trigger === "review"
                                        ? { ...context, kind: "semantic_repair", diffText: current?.diff ?? "" }
                                        : { ...context, kind: "validation_repair", step: "repair" };
                                return {
                                    ...result,
                                    kind: "validation_repair_handoff",
                                    reason: repair.reason,
                                    validationRepairHandoff: handoff,
                                };
                            }
                        } else {
                            await prepareDispatch();
                            await markDispatched(repair);
                            completed = await session.runIndependentRepairTurn({
                                ...request,
                                kind: "validation",
                                agentName: agentRegistry.ids.isolated.REVIEWER_FEEDBACK_ENGINEER,
                            });
                        }
                        if (!completed.completed)
                            return pause(completed.blockerText || "The repair did not report completion.");
                        repairReport = completed.report;
                    } else if (!reportedCompletion) {
                        const request: Extract<ValidationHostRequest, { kind: "repair" }> = {
                            ...(saved.pending?.kind === "repair"
                                ? saved.pending
                                : {
                                      kind: "repair",
                                      identity: { ...identity(), repairGeneration: repair.generation },
                                      role: "reviewer-feedback-engineer",
                                      repairGeneration: repair.generation,
                                      prompt: repair.prompt,
                                  }),
                            cwd: execution.executionCwd,
                        };
                        await prepareDispatch();
                        await markDispatched(repair, request);
                        if (!digest || response?.kind !== "task_completed") return requestResult(request);
                        if (!response.report.trim())
                            throw new ValidationHostRejected("Provide the completed repair report.");
                        repairReport = response.report;
                    }
                } catch (error) {
                    if (!(error instanceof CandidateChangedDuringDispatch)) throw error;
                    await clearSessionRepair();
                    break;
                }
                try {
                    const repaired = saved.fullCheckTree ? await candidate(execution) : undefined;
                    await attempt.save({
                        ...checkpointAfterRepair(),
                        ...(repaired && { tree: repaired.tree, head: repaired.head, ancestor: repaired.ancestor }),
                        pending: undefined,
                        repair: undefined,
                        repairGeneration: undefined,
                        repairCompletedOperationId: repair.generation,
                        ...(reportedCompletion && {
                            lastSettledOperationId: repairCompletionId,
                        }),
                        ...(repairReport && { lastRepairReport: repairReport }),
                        ledger: claimReviewFixes(saved.ledger),
                        reviewRepairTree: repair.trigger === "review" ? repair.baselineTree : saved.reviewRepairTree,
                        afterHumanRepair: repair.trigger === "human" || saved.afterHumanRepair,
                        ...settled(),
                    });
                } catch (error) {
                    completed?.completionClaim?.release();
                    throw error;
                }
                completed?.completionClaim?.settle();
                await observe({
                    event: "repair_round_finished",
                    category: "recovery",
                    operationId: repair.operationId,
                    roundId: repair.operationId,
                    phase,
                    outcome: "succeeded",
                });
                if (active)
                    session?.setActiveWorkflow({
                        ...active,
                        validationRepairGeneration: undefined,
                    });
                await session?.restoreExecutionAgentAfterRepair?.();
                break;
            }
            case "publication_repair": {
                let repair = saved.publicationRepair;
                const sealedTree = expectedSealedSourceTree(saved);
                if (!repair || !sealedTree) return stop("The saved publication repair evidence is missing.");
                const unresolved = repair.unresolvedCompletions ?? 0;
                const inputs = {
                    ...source(),
                    evidence: repair.evidence,
                    expectedTree: sealedTree,
                    repairSetup: repair,
                    ...publicationContext,
                    onPreservedFiles,
                };
                const reportedCompletion =
                    repairCompletionId &&
                    repair.generation === reportingWorkflow?.validationRepairGeneration &&
                    (!session || !repair.sessionId || repair.sessionId === session.segmentSessionId);
                let stage;
                const retrySetup = async (
                    error: PublicationSetupRejected | PublicationSetupMovedHistory,
                    completed = false,
                ) => {
                    const next = publicationSetupFailure(error, repair);
                    next.unresolvedCompletions =
                        unresolved + (completed && error instanceof PublicationSetupRejected ? 1 : 0);
                    if (error instanceof PublicationSetupMovedHistory) await onPreservedFiles(error.preservedPath);
                    const patch = {
                        publicationRepair: next,
                        pending: undefined,
                        ...(completed && reportedCompletion && { lastSettledOperationId: repairCompletionId }),
                    };
                    if (error instanceof PublicationSetupMovedHistory && (next.setupHistoryRebuilds ?? 0) > 1)
                        return await stop(
                            buildValidationUserMessage({
                                kind: "setup_history_moved_again",
                                path: error.preservedPath,
                            }),
                            "paused",
                            patch,
                        );
                    if (next.unresolvedCompletions >= publicationRepairLimit)
                        return await stop(exhaustedRepairs, "paused", patch);
                    await attempt.save({ ...patch, ...settled() });
                };
                try {
                    if ((repair.setupHistoryRebuilds ?? 0) > 1 && repair.setupPreservedPath)
                        return pause(
                            buildValidationUserMessage({
                                kind: "setup_history_moved_again",
                                path: repair.setupPreservedPath,
                            }),
                        );
                    if (unresolved >= publicationRepairLimit) {
                        await inspectPlanPublicationRepair(inputs);
                        return pause(exhaustedRepairs);
                    }
                    const currentRepair = repair;
                    stage = await preparePlanPublicationRepair(
                        {
                            ...inputs,
                            fold: repair.fold,
                            sealingRepairReport: Boolean(
                                reportedCompletion || (digest && response?.kind === "task_completed"),
                            ),
                            beforeFold: (fold, foldSetupAdjustment) =>
                                attempt.save({ publicationRepair: { ...currentRepair, fold, foldSetupAdjustment } }),
                        },
                        () => attempt.assertCurrent(),
                    );
                } catch (error) {
                    if (error instanceof PublicationSourceChanged) {
                        await recheckChangedCandidate(
                            repairCompletionId ? { id: repairCompletionId, generation: repair.generation } : undefined,
                        );
                        await clearSessionRepair();
                        break;
                    }
                    if (error instanceof PublicationSetupRejected || error instanceof PublicationSetupMovedHistory) {
                        const paused = await retrySetup(error);
                        if (paused) return paused;
                        break;
                    }
                    if (!(error instanceof HookRejected)) throw error;
                    await attempt.save({ publicationRepair: { ...repair, hookOutput: error.output } });
                    break;
                }
                if (stage.overlay || stage.reintegrationCommit || repair.fold?.site === "repair_reintegration") {
                    repair = {
                        ...repair,
                        evidence: stage.overlay ? { ...repair.evidence, setupOverlay: stage.overlay } : repair.evidence,
                        commit: stage.reintegrationCommit,
                        fold: undefined,
                        foldSetupAdjustment: undefined,
                        hookAdjustments: [
                            ...(repair.hookAdjustments ?? []),
                            ...[stage.setupAdjustment, stage.adjustment].filter(
                                (adjustment) => adjustment !== undefined,
                            ),
                        ],
                    };
                    await attempt.save({ publicationRepair: repair });
                    reportHookAdjustment(stage.setupAdjustment);
                    reportHookAdjustment(stage.adjustment);
                }
                const sealCanResume =
                    repair.setupOutput === undefined &&
                    !stage.merging &&
                    Boolean(repair.fold || (repair.hookOutput === undefined && repair.evidence.previousRepairCommit));
                if (session && repair.sessionId !== session.segmentSessionId) {
                    const generation = repair.sessionId ? randomUUID() : repair.generation;
                    repair = { ...repair, sessionId: session.segmentSessionId, generation };
                    await attempt.save({ publicationRepair: repair });
                }
                const execution = await getExecution();
                if (repair.setupOutput !== undefined && !repair.retrySetupAfterRepair) {
                    repair = {
                        ...repair,
                        setupLocalCommand: workflowExecutionSetup.readLocalCommand(stage.cwd),
                        retrySetupAfterRepair: true,
                    };
                    await attempt.save({ publicationRepair: repair });
                }
                const prompt =
                    repair.setupOutput !== undefined
                        ? buildSetupRepairPrompt({
                              executionCwd: execution.executionCwd,
                              repairCwd: stage.cwd,
                              worktreeBaseBranch: repair.evidence.landingBranch,
                              command: repair.setupCommand ?? "",
                              output: repair.setupOutput,
                              reason: repair.setupReason,
                              exitCode: repair.setupExitCode,
                              preservedPath: repair.setupPreservedPath,
                              staging: true,
                          })
                        : buildValidationRepairPrompt({
                              executionCwd: execution.executionCwd,
                              repairCwd: stage.cwd,
                              repairsNeeded:
                                  repair.hookOutput !== undefined
                                      ? `Fix what the Git commit hook rejected.\n\nGit hook output:\n${repair.hookOutput || "(The hook did not produce output.)"}`
                                      : unresolved
                                        ? "The previous merge resolution did not pass staging checks. Finish and stage the remaining resolutions."
                                        : "Resolve the Git merge conflicts between the reviewed implementation and the landing branch.",
                              worktreeBaseBranch: repair.evidence.landingBranch,
                              authorityNote:
                                  "Work only in the publication checkout. Preserve the existing merge parents and leave the original execution checkout and landing branch unchanged.",
                              completionInstruction:
                                  repair.hookOutput !== undefined
                                      ? "Stage the fix, verify your changes, then call task_completed. RunWield will retry the commit."
                                      : "Stage every resolution or commit the merge with its existing parents. Verify your changes, then call task_completed. RunWield will verify and publish the merge.",
                          });
                const active = session?.getActiveWorkflow();
                if (active)
                    session?.setActiveWorkflow({
                        ...active,
                        validationRepairGeneration: repair.generation,
                    });
                // The saved repair segment carries the generation from the handoff.
                if (active?.validationRepairGeneration !== repair.generation)
                    report(
                        repair.setupOutput !== undefined
                            ? "Repairing worktree setup in the saved staging checkout."
                            : repair.hookOutput !== undefined
                              ? "Retrying the rejected publication commit in the saved staging checkout."
                              : "Repairing publication conflicts in the saved staging checkout.",
                        "merge",
                        "merge",
                        "running",
                    );
                await observe({
                    event: "repair_round",
                    category: "recovery",
                    phase: "delivery",
                    outcome: "ongoing",
                    operationId: repair.generation,
                    roundId: repair.generation,
                });
                let completed;
                let repairReport = reportedCompletion ? args.taskCompletionReport : undefined;
                if (!reportedCompletion && !sealCanResume && session) {
                    const request = { userRequest: prompt, cwd: stage.cwd, repairGeneration: repair.generation };
                    if (session.runSavedRepairTurn) {
                        completed = await session.runSavedRepairTurn({
                            ...request,
                            prepareDispatch: () => attempt.assertCurrent(),
                        });
                        if (!completed)
                            return {
                                ...result,
                                kind: "validation_repair_handoff",
                                validationRepairHandoff: {
                                    kind: "validation_repair",
                                    step: "publication_repair",
                                    cwd: stage.cwd,
                                    repairGeneration: repair.generation,
                                },
                            };
                    } else {
                        completed = await session.runIndependentRepairTurn({
                            ...request,
                            kind: "publication",
                            agentName: agentRegistry.ids.isolated.REVIEWER_FEEDBACK_ENGINEER,
                        });
                    }
                    if (!completed.completed)
                        return pause(completed.blockerText || "The publication repair is still open.");
                    repairReport = completed.report;
                } else if (!reportedCompletion && !sealCanResume) {
                    const request = await awaitHost({
                        kind: "repair",
                        identity: { ...identity(), repairGeneration: repair.generation },
                        role: "reviewer-feedback-engineer",
                        repairGeneration: repair.generation,
                        cwd: stage.cwd,
                        prompt,
                    });
                    if (!digest || response?.kind !== "task_completed") return requestResult(request);
                    if (!response.report.trim())
                        throw new ValidationHostRejected("Provide the completed repair report.");
                    repairReport = response.report;
                }
                try {
                    const currentRepair = repair;
                    const sealed = await completePlanPublicationRepair(
                        { ...inputs, repairSetup: repair },
                        () => attempt.assertCurrent(),
                        repair.fold,
                        (fold, foldSetupAdjustment) =>
                            attempt.save({ publicationRepair: { ...currentRepair, fold, foldSetupAdjustment } }),
                    );
                    if ("conflictsRemain" in sealed && sealed.conflictsRemain) {
                        await attempt.save({
                            pending: undefined,
                            publicationRepair: {
                                ...repair,
                                evidence: sealed.evidence,
                                setupPreMerge: undefined,
                                setupOutput: undefined,
                                retrySetupAfterRepair: undefined,
                                hookOutput: undefined,
                                generation: randomUUID(),
                            },
                            ...(reportedCompletion && { lastSettledOperationId: repairCompletionId }),
                            ...settled(),
                        });
                        completed?.completionClaim?.settle();
                        await clearSessionRepair();
                        break;
                    }
                    const setupReady = "setupReady" in sealed;
                    const setupAdjustment = "setupAdjustment" in sealed ? sealed.setupAdjustment : undefined;
                    const adjustment = "adjustment" in sealed ? sealed.adjustment : undefined;
                    await attempt.save({
                        step: "publish",
                        pending: undefined,
                        ...(setupReady && {
                            stagingMerge: {
                                targetHead: repair.evidence.targetHead,
                                sourceCommit: repair.evidence.sourceCommit,
                                setupAdjustment,
                            },
                        }),
                        publicationRepair: {
                            ...repair,
                            commit: setupReady ? undefined : sealed.commit,
                            fold: undefined,
                            foldSetupAdjustment: undefined,
                            hookOutput: undefined,
                            setupOutput: undefined,
                            retrySetupAfterRepair: undefined,
                            hookAdjustments: setupReady
                                ? repair.hookAdjustments
                                : [
                                      ...(repair.hookAdjustments ?? []),
                                      ...[setupAdjustment, adjustment].filter((entry) => entry !== undefined),
                                  ],
                        },
                        repairCompletedOperationId: repair.generation,
                        ...(reportedCompletion && { lastSettledOperationId: repairCompletionId }),
                        ...(repairReport && { lastRepairReport: repairReport }),
                        ...settled(),
                    });
                    if (!setupReady) reportHookAdjustment(setupAdjustment);
                    reportHookAdjustment(adjustment);
                } catch (error) {
                    try {
                        if (error instanceof PublicationSourceChanged) {
                            await recheckChangedCandidate(
                                reportedCompletion
                                    ? { id: repairCompletionId, generation: repair.generation }
                                    : undefined,
                            );
                            completed?.completionClaim?.settle();
                            await clearSessionRepair();
                            break;
                        }
                        if (
                            error instanceof PublicationSetupRejected ||
                            error instanceof PublicationSetupMovedHistory
                        ) {
                            const paused = await retrySetup(error, true);
                            completed?.completionClaim?.settle();
                            await clearSessionRepair();
                            if (paused) return paused;
                            break;
                        }
                        if (!(error instanceof PublicationRepairIncomplete || error instanceof HookRejected))
                            throw error;
                        const hookRejected = error instanceof HookRejected;
                        const recoveredSetup = hookRejected && repair.setupOutput !== undefined;
                        const unresolvedCompletions = recoveredSetup ? 0 : unresolved + 1;
                        const patch = {
                            publicationRepair: {
                                ...repair,
                                unresolvedCompletions,
                                hookOutput: hookRejected ? error.output : undefined,
                                ...(recoveredSetup && {
                                    setupOutput: undefined,
                                    retrySetupAfterRepair: undefined,
                                }),
                                generation: randomUUID(),
                            },
                            ...(reportedCompletion && { lastSettledOperationId: repairCompletionId }),
                        };
                        const stopped =
                            unresolvedCompletions >= publicationRepairLimit
                                ? await stop(exhaustedRepairs, "paused", patch)
                                : undefined;
                        if (!stopped) await attempt.save({ ...patch, pending: undefined, ...settled() });
                        completed?.completionClaim?.settle();
                        await clearSessionRepair();
                        if (stopped) return stopped;
                        break;
                    } catch (failure) {
                        completed?.completionClaim?.release();
                        throw failure;
                    }
                }
                completed?.completionClaim?.settle();
                await observe({
                    event: "repair_round_finished",
                    category: "recovery",
                    phase: "delivery",
                    outcome: "succeeded",
                    operationId: repair.generation,
                    roundId: repair.generation,
                });
                if (active)
                    session?.setActiveWorkflow({
                        ...active,
                        validationRepairGeneration: undefined,
                    });
                await session?.restoreExecutionAgentAfterRepair?.();
                break;
            }
            case "publish": {
                const pendingReintegration = saved.publicationRepair;
                if (
                    pendingReintegration?.setupPreMerge &&
                    pendingReintegration.evidence.previousRepairCommit &&
                    !pendingReintegration.commit
                ) {
                    // Setup is ready. Reopen the saved reintegration with its original first parent.
                    await attempt.save({
                        step: "publication_repair",
                        stagingMerge: undefined,
                        publicationRepair: { ...pendingReintegration, setupPreMerge: undefined },
                    });
                    break;
                }
                if (attempt.plan.state.status === PlanStatuses.IMPLEMENTED)
                    await attempt.advance({ type: "set_status", status: PlanStatuses.REVIEWED });
                if (attempt.plan.state.validation.status !== "passed")
                    await attempt.advance({
                        type: "validation",
                        outcome: { status: "passed" },
                    });
                if (saved.autoRecord === undefined)
                    await attempt.save({
                        autoRecord:
                            workflowExecutionPreferences.read(project.root).publication.autoGenerateRecords &&
                            !(await isEpicChild(attempt.plan, openPlanStore(project).plans)),
                    });
                if (!session && isInPlaceDelivery(attempt.plan)) {
                    await attempt.save({ step: "record", pending: undefined });
                    break;
                }
                report("Publishing the validated implementation.", "merge", "merge", "running");
                session?.releaseActiveAgent();
                await attempt.assertCurrent();
                try {
                    const repair = saved.publicationRepair;
                    attempt.plan = await publishValidatedPlan(project, writer, executionId, approval, {
                        ...publicationContext,
                        expectedTree: saved.tree,
                        expectedHead: saved.head,
                        sealedSource: saved.sealedSource,
                        stagingMerge: saved.stagingMerge,
                        async onPreservedFiles(path) {
                            await onPreservedFiles(path);
                            return attempt.plan;
                        },
                        async onSourceSealed(sealedSource) {
                            await attempt.save({ sealedSource });
                            reportHookAdjustment(sealedSource.adjustment);
                            return attempt.plan;
                        },
                        async onStagingMerge(stagingMerge) {
                            await attempt.save({ stagingMerge });
                            if (stagingMerge.commit) reportHookAdjustment(stagingMerge.setupAdjustment);
                            reportHookAdjustment(stagingMerge.adjustment);
                            return attempt.plan;
                        },
                        repair: repair?.commit
                            ? {
                                  evidence: repair.evidence,
                                  commit: repair.commit,
                                  hookAdjustments: repair.hookAdjustments,
                              }
                            : undefined,
                    });
                } catch (error) {
                    if (error instanceof PublicationSourceChanged) {
                        await recheckChangedCandidate();
                        break;
                    }
                    if (error instanceof HookRejected && !(error instanceof PublicationHookRejected)) {
                        const { tree, head, ancestor } = await candidate(await getExecution());
                        const patch = {
                            tree,
                            head,
                            ancestor,
                            sealedSource: undefined,
                            stagingMerge: undefined,
                            codeReview: undefined,
                            afterHumanRepair: undefined,
                            reviewRepairTree: undefined,
                            scenarioEvidence: undefined,
                            fullCheckTree: undefined,
                        };
                        if (ciRepairs() < CI_REPAIR_CYCLES || saved.extraOperations?.includes("ci_repair")) {
                            await repair(error.message, "ci", patch);
                        } else {
                            await attempt.save({
                                ...patch,
                                step: "ci_failed",
                                pending: undefined,
                                ciFailure: { reason: error.message, runId: randomUUID(), sourceSealRejected: true },
                            });
                        }
                        break;
                    }
                    if (error instanceof PublicationSetupRejected || error instanceof PublicationSetupMovedHistory) {
                        if (error instanceof PublicationSetupMovedHistory) await onPreservedFiles(error.preservedPath);
                        const next = publicationSetupFailure(error, saved.publicationRepair);
                        const patch = {
                            step: "publication_repair" as const,
                            pending: undefined,
                            stagingMerge: undefined,
                            publicationRepair: next,
                        };
                        if (error instanceof PublicationSetupMovedHistory && (next.setupHistoryRebuilds ?? 0) > 1)
                            return await stop(
                                buildValidationUserMessage({
                                    kind: "setup_history_moved_again",
                                    path: error.preservedPath,
                                }),
                                "paused",
                                patch,
                            );
                        await attempt.save(patch);
                        break;
                    }
                    if (error instanceof PublicationConflict) {
                        await attempt.advance({
                            type: "publication",
                            outcome: { status: "failed", reason: error.message },
                        });
                    } else if (!(
                        error instanceof PublicationReintegrationRequired || error instanceof PublicationHookRejected
                    ))
                        throw error;
                    await attempt.save({
                        step: "publication_repair",
                        pending: undefined,
                        stagingMerge: undefined,
                        publicationRepair: {
                            evidence: error.evidence,
                            hookOutput: error instanceof PublicationHookRejected ? error.output : undefined,
                            generation: randomUUID(),
                            setupHistoryRebuilds: saved.publicationRepair?.setupHistoryRebuilds,
                            hookAdjustments:
                                error instanceof PublicationReintegrationRequired
                                    ? saved.publicationRepair?.hookAdjustments
                                    : undefined,
                        },
                    });
                    break;
                }
                await attempt.save({
                    step: "record",
                    pending: undefined,
                    publicationRepair: undefined,
                    sealedSource: undefined,
                    stagingMerge: undefined,
                });
                break;
            }
            case "record": {
                const inPlace = !session && isInPlaceDelivery(attempt.plan);
                const noChanges = isUserVerifiedWithoutChanges(attempt.plan.state);
                if (!delivered(attempt.plan) && !inPlace && !noChanges)
                    return stop("Publication must finish before recording delivery.");
                const savedRecording = saved.autoRecord ?? (saved.pending?.kind === "recorder" ? true : undefined);
                const recordingEnabled =
                    savedRecording !== true &&
                    workflowExecutionPreferences.read(project.root).publication.autoGenerateRecords;
                const epicChild = recordingEnabled && (await isEpicChild(attempt.plan, openPlanStore(project).plans));
                const autoRecord = savedRecording ?? (recordingEnabled && !epicChild);
                if (!session && autoRecord && !saved.pending) {
                    // Persist the Recorder wait before verifying so a restart can deliver it.
                    await attempt.save({
                        pending: {
                            kind: "recorder",
                            identity: identity(),
                            prompt: "",
                            cwd: project.root,
                        },
                    });
                }
                await attempt.assertCurrent();
                if (noChanges) {
                    const execution = attempt.plan.state.execution;
                    if (!saved.cleanupWarning && saved.head && execution?.mode === "worktree") {
                        session?.releaseActiveAgent();
                        try {
                            await projectGit.cleanupUnchangedWorktree(
                                project,
                                attempt.plan.id,
                                execution.baseBranch,
                                saved.head,
                            );
                        } catch (error) {
                            const detail = error instanceof Error ? error.message : String(error);
                            await attempt.save({
                                cleanupWarning: `Could not clean up the execution worktree and branch. ${detail}`,
                            });
                        }
                    }
                } else if (!inPlace) {
                    const alreadyVerified = attempt.plan.state.status === PlanStatuses.VERIFIED;
                    attempt.plan = await finishPlanPublication(project, writer, executionId, approval);
                    if (!alreadyVerified) await observePublication();
                }
                let hostRecording;
                if (!session && autoRecord) {
                    if (!checkpoint().recordSections) {
                        const request = await awaitHost({
                            kind: "recorder",
                            identity: identity(),
                            prompt: "",
                            cwd: project.root,
                        });
                        if (!digest || response?.kind !== "recorder") {
                            if (!inPlace) await saveReport();
                            return requestResult(request);
                        }
                        const sections = parseRecorderSections(response.sections);
                        await attempt.save({
                            recordSections: JSON.stringify(sections),
                            ...settled(),
                        });
                    }
                    const sections = parseRecorderSections(checkpoint().recordSections ?? "");
                    try {
                        hostRecording = await writeDeliveryRecord(project, attempt.plan, sections, () =>
                            attempt.assertCurrent(),
                        );
                    } catch (error) {
                        // Keep the verified delivery and let the Recorder replace an invalid submission.
                        await attempt.save({
                            recordSections: undefined,
                            response: undefined,
                        });
                        throw error;
                    }
                }
                if (inPlace) {
                    await attempt.assertCurrent();
                    attempt.plan = await publishValidatedPlan(project, writer, executionId, approval, { signal });
                    attempt.plan = await finishPlanPublication(project, writer, executionId, approval);
                }
                let recordingOutcome: DeliveryReportRecording | undefined = hostRecording?.outcome;
                if (!autoRecord) {
                    recordingOutcome = epicChild
                        ? { status: "skipped", reason: epicChildRecordingSkipReason }
                        : { status: "disabled" };
                }
                const initialReport = await saveReport(recordingOutcome);
                const { publication, execution } = attempt.plan.state;
                const completionMode = noChanges
                    ? "user_verified"
                    : publication.status === "published"
                      ? "publication"
                      : "in_place";
                const message = noChanges
                    ? buildValidationUserMessage({ kind: "no_changes_verified" })
                    : publication.status === "published" && execution?.mode === "worktree"
                      ? publication.landingBranch === execution.baseBranch
                          ? `Verified delivery on ${publication.landingBranch}.`
                          : `Verified delivery on ${publication.landingBranch}. Ready for your merge or PR to ${execution.baseBranch}.`
                      : "Verified delivery in place.";
                const reportMessageId = `delivery-report:${executionId}`;
                const checked = latestMechanicalEvidence(saved.deliveryEvidence);
                const savedCi =
                    checked?.kind === "ci-skip" ? "skipped" : checked?.outcome === "Exit 0" ? "passed" : undefined;
                let reportWarning =
                    [checkpoint().cleanupWarning, !initialReport && "Delivery Report unavailable."]
                        .filter(Boolean)
                        .join(" ") || undefined;
                const presentReport = (report?: DeliveryReport, text = message, failedRecordPlan?: string) =>
                    session &&
                    emitVerifiedReport(
                        session,
                        text,
                        reportMessageId,
                        savedCi,
                        report,
                        reportWarning,
                        failedRecordPlan,
                        completionMode,
                    );
                if (session) reportWarning = await presentReport(initialReport);
                if (!noChanges) await attempt.clearCheckpoint();
                session?.clearPosition(attempt.plan.name);
                let handedOff = !session;
                if (session) {
                    let recording;
                    try {
                        await session.handoffVerifiedPublication(project.root);
                        handedOff = true;
                        recording = await session.runPostVerificationHandoffs({
                            planName: attempt.plan.name,
                            planId: attempt.plan.id,
                            planContent: attempt.plan.body,
                            projectRoot: project.root,
                            ...(noChanges && { recordOnly: true }),
                        });
                    } catch (error) {
                        await logValidationFailure(
                            error instanceof Error ? error : new Error(String(error)),
                            "delivery_handoff",
                        );
                        reportWarning = [reportWarning, "Could not finish the post-verification handoff."]
                            .filter(Boolean)
                            .join(" ");
                        await presentReport();
                    }
                    if (recording) {
                        const updatedReport = await saveReport(recording);
                        if (!updatedReport && initialReport)
                            reportWarning ??= "Could not update the saved Delivery Report.";
                        reportWarning = updatedReport
                            ? await presentReport(updatedReport)
                            : await presentReport(
                                  undefined,
                                  recording.status === "failed" ? recording.message : message,
                                  recording.status === "failed" ? attempt.plan.name : undefined,
                              );
                    }
                }
                if (noChanges) await attempt.clearCheckpoint();
                if (handedOff && publication.status === "published" && execution?.mode === "worktree") {
                    let details: string[] = [];
                    try {
                        const cleanup = await cleanDeliveredPlan(project, writer);
                        if (cleanup.kind === "kept") {
                            details = cleanup.leftovers.map(
                                ({ path, branch, reason }) => `${path} (${branch}): ${reason}`,
                            );
                        }
                    } catch (error) {
                        const reason = error instanceof Error ? error.message : String(error);
                        details = [
                            location?.executionMode === "worktree"
                                ? `${location.executionCwd} (${location.worktreeBranch}): ${reason}`
                                : reason,
                        ];
                    }
                    if (details.length) {
                        const warning = buildValidationUserMessage({
                            kind: "publication_cleanup_incomplete",
                            targetBranch: publication.landingBranch,
                            details,
                        });
                        reportWarning = [reportWarning, warning].filter(Boolean).join(" ");
                        try {
                            session?.emitStatus(warning, "warning");
                        } catch (error) {
                            await logValidationFailure(
                                error instanceof Error ? error : new Error(String(error)),
                                "delivery_cleanup",
                            );
                        }
                    }
                }
                return {
                    ...result,
                    kind: "verified",
                    completionMode,
                    reason: reportWarning,
                    preservedFiles: saved.deliveryEvidence
                        .filter(({ kind }) => kind === "publication-preserved")
                        .map(({ detail }) => detail),
                    workRecord: hostRecording?.record,
                    ...(attempt.plan.parentId && {
                        epicContinuation: {
                            completedPlanName: attempt.plan.name,
                            completedPlanId: attempt.plan.id,
                            projectRoot: project.root,
                        },
                    }),
                };
            }
        }

        if (args.singleStep) return { ...result, kind: "paused", continueValidation: true };
    }
}

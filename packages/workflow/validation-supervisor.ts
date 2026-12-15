import { isInPlaceDelivery } from "./work-record-recording.ts";
import { createHash, randomUUID } from "node:crypto";
import { agentRegistry } from "@runwield/agents";
import { workflowMetrics, type WorkflowOutcomeCapture } from "./metrics.ts";
import { openPlanStore, type Plan, type PlanWriter } from "@runwield/plan-store";
import { captureReviewCandidate } from "@runwield/projects";
import {
    assertHostValidationLive,
    hostResponseDigest,
    sameHostIdentity,
    ValidationHostRejected,
    ValidationHostShutdown,
    type ValidationHostRequest,
    type ValidationHostResume,
    type ValidationSessionPort,
    type WorkflowValidationResult,
} from "./host-contract.ts";
import { applyRoundFindings, claimReviewFixes, renderOpenItems } from "./review-ledger.ts";
import { getCodeReviewMode } from "./review-settings.ts";
import { planTriage, completeValidationProgress, type ActiveExecutionWorkflow } from "./state.ts";
import {
    readValidationCheckpoint,
    readValidationPlan,
    ValidationAttempt,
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
    MAX_PHASES_PER_CALL,
    SEMANTIC_REVIEW_CYCLES,
    semanticReviewMode,
} from "./validation-policy.ts";
import { buildValidationRepairPrompt } from "./validation-repair-prompt.ts";
import { validationRecovery } from "./validation-recovery.ts";
import { reviewerPrompt, runSemanticReviewer, validateReviewerResponse } from "./validation-semantic.ts";
import type { ValidationLoopPorts } from "./validation-types.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { executionLocation } from "./workflow-source.ts";
import {
    completePlanPublicationRepair,
    finishPlanPublication,
    inspectPlanPublicationRepair,
    publishValidatedPlan,
} from "./publication.ts";
import { PublicationConflict, PublicationRepairIncomplete } from "./isolated-publication.ts";
import { executionGit } from "./execution-git.ts";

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
    hostResume?: ValidationHostResume;
    singleStep?: boolean;
}

type Location = Awaited<ReturnType<typeof executionLocation>>;
type ValidationSource = Awaited<ReturnType<typeof readValidationPlan>>;
interface Candidate {
    tree?: string;
    head?: string;
    ancestor?: string;
    diff: string;
}

const running = new Set<string>();

async function getLocation(source: ValidationSource, ref: ValidationPlanReference): Promise<Location> {
    const location = await executionLocation(source.project, source.plan);
    if (
        ref.expectedWorktreeId &&
        location.executionMode === "worktree" &&
        location.worktreeId !== ref.expectedWorktreeId
    )
        throw new Error("The saved worktree changed during validation.");
    return location;
}

const publicationRepairLimit = 2;
const exhaustedRepairs =
    "Two publication repairs left conflicts unresolved. The staging checkout is preserved for recovery.";

async function candidate(location: Location): Promise<Candidate> {
    if (location.executionMode === "non_git_in_place") return { diff: "" };
    return await captureReviewCandidate(location.executionCwd, {
        baseRef: location.worktreeBaseRef,
        head: { kind: "worktree" },
    });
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
    const request = checkpoint.pending;
    if (!request) return undefined;
    if (request.kind === "recorder")
        return delivered(source.plan) || isInPlaceDelivery(source.plan)
            ? { ...request, cwd: source.project.root, prompt: recorderPrompt(source.plan) }
            : undefined;
    if (request.kind === "repair" && checkpoint.publicationRepair && checkpoint.tree) {
        const { evidence } = checkpoint.publicationRepair;
        const stage = await inspectPlanPublicationRepair({
            ...source,
            evidence,
            expectedTree: checkpoint.tree,
        });
        return { ...request, cwd: stage.cwd };
    }
    const location = await getLocation(source, ref);
    if (request.kind === "repair") return { ...request, cwd: location.executionCwd };
    if (request.kind === "decision" && request.identity.key === "validation-command") return request;
    const current = await candidate(location);
    if (!sameCandidate(current, checkpoint)) return undefined;
    if (request.kind === "reviewer") {
        return {
            ...request,
            cwd: location.executionCwd,
            fullDiff: current.diff,
            prompt: reviewerPrompt(source.plan.body, current.diff, checkpoint.ledger),
        };
    }
    if (request.interaction.type !== "code_review") return request;
    return {
        ...request,
        interaction: {
            ...request.interaction,
            _meta: {
                ...request.interaction._meta,
                diffText: current.diff,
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

function assertResponse(request: ValidationHostRequest | undefined, resume: ValidationHostResume) {
    if (
        !request ||
        (request.kind === "repair" ? resume.kind !== "task_completed" : request.kind !== resume.kind) ||
        !sameHostIdentity(request.identity, resume.identity)
    )
        throw new ValidationHostRejected();
}

export async function preflightValidationHostResponse(
    ref: ValidationPlanReference & {
        writer: PlanWriter;
        hostResume: ValidationHostResume;
    },
): Promise<void> {
    const source = await readValidationPlan(ref);
    const checkpoint = readValidationCheckpoint(source.plan);
    const response = ref.hostResume;
    if (checkpoint?.response?.digest === (await hostResponseDigest(JSON.stringify(response)))) return;
    const request = checkpoint && (await expandRequest(source, ref, checkpoint));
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
    const request = readValidationCheckpoint(source.plan)?.pending;
    if (request?.kind !== "repair" || !sameHostIdentity(request.identity, ref.identity))
        throw new ValidationHostRejected();
    const checkpoint = readValidationCheckpoint(source.plan);
    if (checkpoint?.publicationRepair && checkpoint.tree) {
        const { evidence } = checkpoint.publicationRepair;
        const stage = await inspectPlanPublicationRepair({ ...source, evidence, expectedTree: checkpoint.tree });
        return await executionGit(stage.cwd, "diff", "--no-ext-diff", "--no-textconv", evidence.targetHead, "--");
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
        reportingWorkflow.validationRepairGeneration &&
        reportingWorkflow.validationRepairGeneration ===
            (attempt.checkpoint.repair?.generation ?? attempt.checkpoint.publicationRepair?.generation)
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
    const source = () => ({ project, plan: attempt.plan });
    const getExecution = async () => (location ??= await getLocation(source(), args));
    const report = (
        message: string,
        stage: "ci" | "semantic_review" | "human_review" | "merge",
        check: "ci" | "semanticReview" | "humanReview" | "merge",
        status: "running" | "passed" | "failed",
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
        );
    };

    const checkpoint = () => attempt.checkpoint;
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
        await attempt.save({ ...patch, pending: undefined, ...settled({ kind, reason }) });
        return { ...result, kind, reason };
    }
    function identity() {
        return { attemptId: executionId, generation: randomUUID() };
    }
    async function awaitHost(request: ValidationHostRequest): Promise<ValidationHostRequest> {
        if (!checkpoint().pending) await attempt.save({ pending: request });
        const expanded = await expandRequest(source(), args, checkpoint());
        if (!expanded) throw new ValidationHostRejected("The candidate changed. Run validation again.");
        return expanded;
    }
    function requestResult(request: ValidationHostRequest): WorkflowValidationResult {
        return { ...result, kind: "host_request", hostRequest: request };
    }
    async function markRepairFailed(reason: string) {
        if (attempt.plan.state.status === "reviewed")
            await attempt.advance({ type: "set_status", status: "implemented" });
        const prior = attempt.plan.state.validation;
        if (prior.status !== "failed" || prior.reason !== reason)
            await attempt.advance({ type: "validation", outcome: { status: "failed", reason } });
    }

    async function repair(
        reason: string,
        trigger: ValidationRepairTrigger,
        review?: Partial<Pick<ValidationAttemptCheckpoint, "rounds" | "ledger" | "humanReviewRounds">>,
    ) {
        const cwd = (await getExecution()).executionCwd;
        if (
            (trigger === "ci" && checkpoint().repairs >= CI_REPAIR_CYCLES) ||
            (review?.rounds !== undefined && review.rounds >= SEMANTIC_REVIEW_CYCLES)
        ) {
            await markRepairFailed(reason);
            return await stop(reason, "failed", review);
        }
        const prompt = buildValidationRepairPrompt({ executionCwd: cwd, repairCwd: cwd, repairsNeeded: reason });
        const generation = randomUUID();
        await attempt.save({
            ...review,
            step: "repair",
            tree: undefined,
            pending: undefined,
            repair: {
                reason,
                prompt,
                generation,
                trigger,
                baselineTree: checkpoint().tree,
                sessionId: trigger === "review" ? session?.segmentSessionId : undefined,
            },
            repairGeneration: generation,
            repairCompletedOperationId: undefined,
            repairs: checkpoint().repairs + (trigger === "ci" ? 1 : 0),
            ...settled(),
        });
        await markRepairFailed(reason);
    }

    await attempt.assertCurrent();
    if (attempt.plan.state.status === "verified" && checkpoint().pending?.kind !== "recorder") {
        return {
            ...result,
            kind: "verified",
            workRecord: (await openPlanStore(project).workRecords.list(true)).find(
                ({ sourceKey }) => sourceKey === `plan:${attempt.plan.id}`,
            ),
        };
    }
    if (
        attempt.plan.state.status !== "implemented" &&
        attempt.plan.state.status !== "reviewed" &&
        attempt.plan.state.status !== "verified"
    )
        return pause(`Validation cannot run while the Plan is ${attempt.plan.state.status}.`);

    if (digest) {
        const pending = await expandRequest(source(), args, checkpoint());
        if (!response) throw new ValidationHostRejected();
        assertResponse(pending, response);
    }
    if (delivered(attempt.plan)) {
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
            recovery: { kind: "terminal", code: "task_completion_already_settled", action: "none", message: reason },
        };
    }
    if (completionId && !repairCompletionId) {
        if (reportedGeneration) return pause("The reported repair does not match the current validation checkpoint.");
        await attempt.save({ lastSettledOperationId: completionId });
    }

    for (let phase = 0; phase < MAX_PHASES_PER_CALL; phase++) {
        await attempt.assertCurrent();
        const saved = checkpoint();
        const current =
            saved.step === "record" || saved.publicationRepair || delivered(attempt.plan)
                ? undefined
                : await candidate(await getExecution());
        if (current && saved.step !== "ci" && saved.step !== "repair" && !sameCandidate(current, saved)) {
            if (attempt.plan.state.status === "reviewed")
                await attempt.advance({ type: "set_status", status: "implemented" });
            await attempt.save({ step: "ci", pending: undefined, tree: undefined });
            continue;
        }

        switch (saved.step) {
            case "ci": {
                if (attempt.plan.state.status === "reviewed")
                    await attempt.advance({ type: "set_status", status: "implemented" });
                const cwd = (await getExecution()).executionCwd;
                const tree = current?.tree;
                if (tree && !current?.diff.trim())
                    return stop("The execution worktree has no implementation diff.", "failed");
                report("Running the Project validation command.", "ci", "ci", "running");
                await attempt.assertCurrent();
                const waitingForCommand =
                    !ports && saved.pending?.kind === "decision" && saved.pending.identity.key === "validation-command";
                const started = performance.now();
                const ci = waitingForCommand
                    ? { kind: "command_missing" as const }
                    : ports
                      ? await ports.localCI.run({ cwd })
                      : await workflowValidationCommand.run({ cwd, settingsPolicy: "exact-project", signal });
                if (!waitingForCommand) {
                    await observe({
                        event: "validation_attempt",
                        category: "validation",
                        operationId: randomUUID(),
                        phase: "mechanical",
                        attempt: saved.repairs + 1,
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
                        identity: { ...identity(), kind: "decision", key: "validation-command" },
                        interaction: { type: "text", prompt: "Enter the Project validation command." },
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
                if (ci.kind === "canceled" || ci.kind === "operational_failure") {
                    await observe({
                        event: "operational_recovery",
                        category: "recovery",
                        operationId: randomUUID(),
                        phase: "mechanical",
                        outcome: "ongoing",
                    });
                    return stop(getCiFailureReason(ci));
                }
                if (ci.exitCode !== 0 || ci.timedOut) {
                    const reason = getCiFailureReason(ci);
                    report(reason, "ci", "ci", "failed");
                    const failure = await repair(reason, "ci");
                    if (failure) return failure;
                    break;
                }
                if (!current || !sameCandidate(await candidate(await getExecution()), current))
                    return stop(
                        "The execution worktree changed while the validation command ran. Run it again on the updated work.",
                    );
                await attempt.save({
                    step: "review",
                    tree,
                    head: current.head,
                    ancestor: current.ancestor,
                    pending: undefined,
                });
                report("The Project validation command passed.", "ci", "ci", "passed");
                break;
            }
            case "review": {
                const execution = await getExecution();
                const round = saved.rounds + 1;
                const reviewMode = semanticReviewMode(round);
                const diff = current?.diff ?? "";
                const stored = {
                    kind: "reviewer" as const,
                    identity: {
                        ...identity(),
                        semanticRound: round,
                        reviewMode,
                        correctionCount: 0,
                        diffHash: current?.tree
                            ? createHash("sha256")
                                  .update([current.head, current.ancestor, current.tree].join(":"))
                                  .digest("hex")
                            : approval,
                    },
                    prompt: "",
                    cwd: execution.executionCwd,
                    reviewMode,
                    requiredScope: "full" as const,
                    fullDiff: "",
                    repairDiff: "",
                };
                const request = session
                    ? {
                          ...stored,
                          fullDiff: diff,
                          prompt: reviewerPrompt(attempt.plan.body, diff, saved.ledger),
                      }
                    : await awaitHost(stored);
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
                if (!sameCandidate(await candidate(execution), saved))
                    return stop("The work changed while the Reviewer was reviewing it. Run validation again.");
                if (!outcome)
                    return stop(
                        (response?.kind === "reviewer" && response.failure?.message) ||
                            "The Reviewer did not return a review verdict.",
                    );
                const ledger = applyRoundFindings(saved.ledger, outcome.findings, round).ledger;
                if (!session) {
                    await observe({
                        event: "review_complete",
                        category: "validation",
                        operationId: request.identity.generation,
                        phase: "semantic",
                        round,
                        outcome: outcome.outcome,
                        findingCount: outcome.findings.length,
                        advisoryCount: outcome.advisories.length,
                    });
                }
                if (!outcome.approved) {
                    const reason = renderOpenItems(ledger) || outcome.feedback || "Semantic review requested changes.";
                    const failure = await repair(reason, "review", { rounds: round, ledger });
                    if (failure) return failure;
                    break;
                }
                const mode = getCodeReviewMode(project.root);
                await attempt.save({
                    step: mode === "none" ? "publish" : mode === "ask" ? "offer" : "human",
                    pending: undefined,
                    ledger,
                    rounds: round,
                    ...settled(),
                });
                report("Semantic review passed.", "semantic_review", "semanticReview", "passed");
                break;
            }
            case "offer":
            case "human": {
                const offer = saved.step === "offer";
                const execution = await getExecution();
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
                report("Waiting for code review.", "human_review", "humanReview", "running");
                const answer = session
                    ? await session.requestInteraction({
                          ...interaction,
                          _meta: {
                              ...interaction._meta,
                              planContent: attempt.plan.body,
                              planTitle: codeReviewPlanTitle(attempt.plan.body, attempt.plan.name),
                              planAttrs: planTriage(attempt.plan),
                              diffText: current?.diff ?? "",
                              executionCwd: execution.executionCwd,
                          },
                      })
                    : response?.kind === "decision"
                      ? response.answer
                      : undefined;
                await attempt.assertCurrent();
                if (!sameCandidate(await candidate(execution), saved))
                    return stop("The work changed during code review. Run validation again.");
                if (!answer) return stop("Code review is waiting for your decision.");
                if (offer) {
                    if (
                        answer.canceled ||
                        answer.outcome !== "selected" ||
                        (answer.value !== "open" && answer.value !== "skip")
                    )
                        return stop("Code review is waiting for your decision.");
                    await attempt.save({
                        step: answer.value === "open" ? "human" : "publish",
                        pending: undefined,
                        ...settled(),
                    });
                    break;
                }
                const decision = normalizeHumanReview(answer);
                if (decision.canceled) return stop("Code review is waiting for your decision.");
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
                                    ...(saved.rounds > 0 && { aiReviewOutcome: "approved" }),
                                    codeReviewRound: humanReviewRounds,
                                    hasFeedback,
                                    annotationCount: decision.annotations.length,
                                },
                            },
                            project.root,
                        )
                        .catch(() => {});
                if (decision.approved) {
                    await attempt.save({ step: "publish", pending: undefined, humanReviewRounds, ...settled() });
                    await recordDecision();
                    report("Code review approved.", "human_review", "humanReview", "passed");
                    break;
                }
                const failure = await repair(
                    buildHumanReviewFeedbackText(decision.feedback, decision.annotations),
                    "human",
                    { humanReviewRounds },
                );
                await recordDecision();
                if (failure) return failure;
                break;
            }
            case "repair": {
                const execution = await getExecution();
                const repair = saved.repair;
                if (!repair) return stop("The saved repair instructions are missing.");
                if (session && repair.sessionId && repair.sessionId !== session.segmentSessionId)
                    return pause("Resume this semantic repair from its original Session.");
                await markRepairFailed(repair.reason);
                const phase =
                    repair.trigger === "review" ? "semantic" : repair.trigger === "human" ? "delivery" : "mechanical";
                await observe({
                    event: "repair_round",
                    category: "recovery",
                    operationId: repair.generation,
                    roundId: repair.generation,
                    phase,
                    outcome: "ongoing",
                });
                const active = session?.getActiveWorkflow();
                const repairWorkflow = active && { ...active, validationRepairGeneration: repair.generation };
                if (repairWorkflow) session?.setActiveWorkflow(repairWorkflow);

                let completed;
                let repairReport: string | undefined;
                const reportedCompletion =
                    repairCompletionId && repair.generation === reportingWorkflow?.validationRepairGeneration;
                if (!reportedCompletion && session) {
                    if (repair.trigger === "review" && session.runSemanticRepairTurn && repairWorkflow) {
                        completed = await session.runSemanticRepairTurn({
                            userRequest: repair.prompt,
                            cwd: execution.executionCwd,
                            repairGeneration: repair.generation,
                        });
                        if (!completed) {
                            return {
                                ...result,
                                kind: "semantic_repair_handoff",
                                reason: repair.reason,
                                semanticRepairHandoff: {
                                    semanticRound: saved.rounds,
                                    repairGeneration: repair.generation,
                                    reviewLedger: saved.ledger,
                                    repairBaselineTree: repair.baselineTree,
                                    lastRepairReport: saved.lastRepairReport,
                                    diffText: current?.diff ?? "",
                                    findingsSection: repair.reason,
                                    activeWorkflow: repairWorkflow,
                                },
                            };
                        }
                    } else {
                        completed = await session.runIndependentRepairTurn({
                            kind: "validation",
                            agentName: agentRegistry.ids.isolated.REVIEWER_FEEDBACK_ENGINEER,
                            userRequest: repair.prompt,
                            cwd: execution.executionCwd,
                            repairGeneration: repair.generation,
                        });
                    }
                    if (!completed.completed)
                        return pause(completed.blockerText || "The repair did not report completion.");
                    repairReport = completed.report;
                } else if (!reportedCompletion) {
                    const request = await awaitHost({
                        kind: "repair",
                        identity: { ...identity(), repairGeneration: repair.generation },
                        role: "reviewer-feedback-engineer",
                        repairGeneration: repair.generation,
                        cwd: execution.executionCwd,
                        prompt: repair.prompt,
                    });
                    if (!digest || response?.kind !== "task_completed") return requestResult(request);
                    if (!response.report.trim())
                        throw new ValidationHostRejected("Provide the completed repair report.");
                    repairReport = response.report;
                }
                try {
                    await attempt.save({
                        step: "ci",
                        pending: undefined,
                        repair: undefined,
                        repairGeneration: undefined,
                        repairCompletedOperationId: repair.generation,
                        ...(reportedCompletion && { lastSettledOperationId: repairCompletionId }),
                        ...(repairReport && { lastRepairReport: repairReport }),
                        ledger: claimReviewFixes(saved.ledger),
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
                    operationId: repair.generation,
                    roundId: repair.generation,
                    phase,
                    outcome: "succeeded",
                });
                if (active) session?.setActiveWorkflow({ ...active, validationRepairGeneration: undefined });
                break;
            }
            case "publication_repair": {
                const repair = saved.publicationRepair;
                if (!repair || !saved.tree) return stop("The saved publication repair evidence is missing.");
                const unresolved = repair.unresolvedCompletions ?? 0;
                if (unresolved >= publicationRepairLimit) return pause(exhaustedRepairs);
                const inputs = { ...source(), evidence: repair.evidence, expectedTree: saved.tree, signal };
                const stage = await inspectPlanPublicationRepair(inputs);
                const execution = await getExecution();
                const prompt = buildValidationRepairPrompt({
                    executionCwd: execution.executionCwd,
                    repairCwd: stage.cwd,
                    repairsNeeded:
                        "Resolve the Git merge conflicts between the reviewed implementation and the landing branch.",
                    worktreeBaseBranch: repair.evidence.landingBranch,
                    authorityNote:
                        "Work only in the publication checkout. Preserve the existing merge parents and leave the original execution checkout and landing branch unchanged.",
                    completionInstruction:
                        "Stage every resolution or commit the merge with its existing parents. Verify your changes, then call task_completed. RunWield will verify and publish the merge.",
                });
                const active = session?.getActiveWorkflow();
                if (active) session?.setActiveWorkflow({ ...active, validationRepairGeneration: repair.generation });
                report("Repairing publication conflicts in the saved staging checkout.", "merge", "merge", "running");
                await observe({
                    event: "repair_round",
                    category: "recovery",
                    phase: "delivery",
                    outcome: "ongoing",
                    operationId: repair.generation,
                    roundId: repair.generation,
                });
                const reportedCompletion =
                    repairCompletionId && repair.generation === reportingWorkflow?.validationRepairGeneration;
                let completed;
                let repairReport: string | undefined;
                if (!reportedCompletion && session) {
                    completed = await session.runIndependentRepairTurn({
                        kind: "publication",
                        agentName: agentRegistry.ids.isolated.REVIEWER_FEEDBACK_ENGINEER,
                        userRequest: prompt,
                        cwd: stage.cwd,
                        repairGeneration: repair.generation,
                    });
                    if (!completed.completed)
                        return pause(completed.blockerText || "The publication repair is still open.");
                    repairReport = completed.report;
                } else if (!reportedCompletion) {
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
                    const commit = await completePlanPublicationRepair(inputs, () => attempt.assertCurrent());
                    await attempt.save({
                        step: "publish",
                        pending: undefined,
                        publicationRepair: { ...repair, commit },
                        repairCompletedOperationId: repair.generation,
                        ...(reportedCompletion && { lastSettledOperationId: repairCompletionId }),
                        ...(repairReport && { lastRepairReport: repairReport }),
                        ...settled(),
                    });
                } catch (error) {
                    completed?.completionClaim?.release();
                    if (!(error instanceof PublicationRepairIncomplete)) throw error;
                    const unresolvedCompletions = unresolved + 1;
                    return stop(
                        unresolvedCompletions >= publicationRepairLimit ? exhaustedRepairs : error.message,
                        "paused",
                        {
                            publicationRepair: { ...repair, unresolvedCompletions, generation: randomUUID() },
                        },
                    );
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
                if (active) session?.setActiveWorkflow({ ...active, validationRepairGeneration: undefined });
                break;
            }
            case "publish": {
                if (attempt.plan.state.status === "implemented")
                    await attempt.advance({ type: "set_status", status: "reviewed" });
                if (attempt.plan.state.validation.status !== "passed")
                    await attempt.advance({ type: "validation", outcome: { status: "passed" } });
                if (saved.autoRecord === undefined)
                    await attempt.save({
                        autoRecord: workflowExecutionPreferences.read(project.root).publication.autoGenerateRecords,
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
                        signal,
                        expectedTree: saved.tree,
                        expectedHead: saved.head,
                        repair: repair?.commit ? { evidence: repair.evidence, commit: repair.commit } : undefined,
                    });
                } catch (error) {
                    if (!(error instanceof PublicationConflict)) throw error;
                    await attempt.advance({
                        type: "publication",
                        outcome: { status: "failed", reason: error.message },
                    });
                    await attempt.save({
                        step: "publication_repair",
                        pending: undefined,
                        publicationRepair: { evidence: error.evidence, generation: randomUUID() },
                    });
                    break;
                }
                await attempt.save({ step: "record", pending: undefined, publicationRepair: undefined });
                break;
            }
            case "record": {
                const inPlace = !session && isInPlaceDelivery(attempt.plan);
                if (!delivered(attempt.plan) && !inPlace)
                    return stop("Publication must finish before recording delivery.");
                const autoRecord =
                    saved.autoRecord ??
                    (saved.pending?.kind === "recorder" ||
                        workflowExecutionPreferences.read(project.root).publication.autoGenerateRecords);
                if (!session && autoRecord && !saved.pending) {
                    // Persist the Recorder wait before verifying so a restart can deliver it.
                    await attempt.save({
                        pending: { kind: "recorder", identity: identity(), prompt: "", cwd: project.root },
                    });
                }
                await attempt.assertCurrent();
                if (!inPlace) {
                    const alreadyVerified = attempt.plan.state.status === "verified";
                    attempt.plan = await finishPlanPublication(project, writer, executionId, approval);
                    if (!alreadyVerified) await observePublication();
                }
                let record;
                if (!session && autoRecord) {
                    if (!checkpoint().recordSections) {
                        const request = await awaitHost({
                            kind: "recorder",
                            identity: identity(),
                            prompt: "",
                            cwd: project.root,
                        });
                        if (!digest || response?.kind !== "recorder") return requestResult(request);
                        const sections = parseRecorderSections(response.sections);
                        await attempt.save({ recordSections: JSON.stringify(sections), ...settled() });
                    }
                    const sections = parseRecorderSections(checkpoint().recordSections ?? "");
                    try {
                        record = await writeDeliveryRecord(project, attempt.plan, sections, () =>
                            attempt.assertCurrent(),
                        );
                    } catch (error) {
                        // Keep the verified delivery and let the Recorder replace an invalid submission.
                        await attempt.save({ recordSections: undefined, response: undefined });
                        throw error;
                    }
                }
                if (inPlace) {
                    await attempt.assertCurrent();
                    attempt.plan = await publishValidatedPlan(project, writer, executionId, approval, { signal });
                    attempt.plan = await finishPlanPublication(project, writer, executionId, approval);
                }
                await attempt.clearCheckpoint();
                const { publication, execution } = attempt.plan.state;
                const message =
                    publication.status === "published" && execution?.mode === "worktree"
                        ? publication.landingBranch === execution.baseBranch
                            ? `Verified delivery on ${publication.landingBranch}.`
                            : `Verified delivery on ${publication.landingBranch}. Ready for your merge or PR to ${execution.baseBranch}.`
                        : "Verified delivery in place.";
                report(message, "merge", "merge", "passed");
                session?.clearPosition(attempt.plan.name);
                if (session) {
                    const progress = session.getCurrentProgress();
                    if (progress)
                        session.emitStatus(message, "success", completeValidationProgress(progress, true, message));
                    await session.handoffVerifiedPublication(project.root);
                    await session.runPostVerificationHandoffs({
                        planName: attempt.plan.name,
                        planId: attempt.plan.id,
                        planContent: attempt.plan.body,
                        projectRoot: project.root,
                    });
                }
                return {
                    ...result,
                    kind: "verified",
                    workRecord: record,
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
    return pause("Validation paused at the saved step. Load the Plan to continue.");
}

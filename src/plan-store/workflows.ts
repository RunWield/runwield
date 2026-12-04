import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import type { FrozenPlanExecutionDocuments, PlanExecutionReservation } from "@runwield/plans/execution";
import type { PackageWorkflowInput } from "@runwield/plans/store";
import { projects, type ProjectStoreIdentity as ProjectIdentity } from "@runwield/projects";
import { reserveManagedExecution, readManagedExecutionDocuments } from "./managed.ts";
import {
    projectPlanFiles,
    type PackagePlanTarget,
    type ReviewDocumentEquivalence,
} from "@runwield/plans/project-plan-files";
import {
    currentPackageProject,
    currentPackageSelection,
    withPackageExecutionJournal,
} from "@runwield/plans/project-workflow-scope";
import {
    loadPackageWorkflowPlan,
    packageWorkflowLocks,
    selectedPackage,
    updatePackageWorkflowMetadata,
} from "@runwield/plans/lifecycle-metadata";
import { AsyncLocalStorage } from "node:async_hooks";
import {
    packageWorkflowRevision,
    readPlanPackageInput,
    updatePlanPackageMetadata,
    type LoadedPlanPackage,
    type PackageDefinition,
} from "@runwield/plans/package-storage";
import type { WorkflowControllerState } from "@runwield/plans/controller-state";

export interface PlanExecutionHost {
    projectId: string;
    repositoryId: string;
    checkoutId: string;
    repositoryRoot: string;
    checkoutRoot: string;
    personalOwner: { kind: "managed-remote"; identity: string };
}
const executionHosts = new AsyncLocalStorage<PlanExecutionHost>();
export async function withPackageExecutionHost<T>(host: PlanExecutionHost, run: () => Promise<T>): Promise<T> {
    return await executionHosts.run(host, run);
}
function executionRepositoryRoot(identity: ProjectIdentity): string {
    if (!projects.home.isOwner(identity)) return projects.checkout.primaryRoot(identity.checkoutRoot);
    const host = executionHosts.getStore();
    if (
        !host ||
        host.projectId !== identity.projectId ||
        host.repositoryId !== identity.repositoryId ||
        host.personalOwner.identity !== identity.personalOwner.identity
    )
        throw new Error("Home-owned execution requires its authenticated execution host.");
    return host.repositoryRoot;
}

export class LegacyPackageContinuation extends Error {
    constructor(
        readonly repositoryRoot: string,
        readonly planName: string,
        readonly attemptId: string,
    ) {
        super("This imported Plan continues through its original legacy execution owner.");
        this.name = "LegacyPackageContinuation";
    }
}
export async function capturePackageWorkflowInput(
    planName: PackagePlanTarget,
    nextDefinition?: PackageDefinition,
    reviewedContext?: string,
): Promise<PackageWorkflowInput> {
    const selection = currentPackageSelection()!;
    return await projectPlanFiles
        .forOwner(selection.identity)
        .captureReviewInput(planName, selection, nextDefinition, reviewedContext);
}

export async function assertPackageWorkflowInput(
    planName: PackagePlanTarget,
    input: PackageWorkflowInput,
    equivalence?: ReviewDocumentEquivalence,
): Promise<void> {
    const selection = currentPackageSelection()!;
    await projectPlanFiles.forOwner(selection.identity).assertReviewInput(planName, selection, input, equivalence);
}

/** Only positive settlement evidence releases the personal owner's attempt guard. */
export async function releaseSettledPackageAttempt(planName: string): Promise<void> {
    await packageWorkflowLocks([planName], async () => {
        await loadPackageWorkflowPlan(planName);
        const plan = await selectedPackage(planName);
        const binding = plan.metadata.workflow?.attempt;
        const entry = await projectPlanFiles.forOwner(currentPackageProject()!).observeAttempt(plan, binding);
        if (entry?.status === "abandoned") await updatePackageWorkflowMetadata(planName, {});
    });
}

export async function packageController(plan: LoadedPlanPackage): Promise<WorkflowControllerState> {
    return await projectPlanFiles.forOwner(currentPackageProject()!).readController(plan);
}

export async function readPackageWorkflowGeneration(planName: PackagePlanTarget) {
    return await projectPlanFiles
        .forOwner(currentPackageProject()!)
        .readWorkflowGeneration(planName, currentPackageSelection());
}

export class PackageExecutionContinuation extends Error {
    constructor(
        readonly binding: NonNullable<import("@runwield/plans/package-storage").PackageWorkflowEvidence["attempt"]>,
    ) {
        super(`Continue attempt ${binding.attemptId} in its recorded repository.`);
        this.name = "PackageExecutionContinuation";
    }
}

/** Select, bind the resolved target, and reserve the reviewed input in one owner transaction. */
export async function reservePlanExecution(planName: string, request: PlanExecutionReservation): Promise<string> {
    if (managedPlanStoreActive()) return await reserveManagedExecution(planName, request);
    if (!currentPackageSelection())
        return (
            request.suggestedAttemptId || `${request.executionMode ? "non-git-" : ""}${crypto.randomUUID().slice(0, 8)}`
        );
    return await packageWorkflowLocks([planName], async () => {
        if (
            request.expectedRevision &&
            packageWorkflowRevision(await selectedPackage(planName)) !== request.expectedRevision
        )
            throw new Error("Plan revision changed after approval. Open the saved Plan before starting execution.");
        const plan = await selectedPackage(planName);
        const attemptId =
            plan.metadata.workflow?.attempt?.attemptId ||
            request.suggestedAttemptId ||
            `${request.executionMode ? "non-git-" : ""}${crypto.randomUUID().slice(0, 8)}`;
        await reservePackageExecution(planName, attemptId, request.executionMode, request.targetBranch);
        return attemptId;
    });
}

/** Read only the reserved immutable inputs, never substitute today's editable documents. */
export async function readFrozenPlanExecutionDocuments(
    planName: string,
    input: PackageWorkflowInput | undefined,
): Promise<FrozenPlanExecutionDocuments | undefined> {
    if (managedPlanStoreActive()) return await readManagedExecutionDocuments(planName, input);
    const selection = currentPackageSelection();
    if (!selection) return undefined;
    if (!input) throw new Error("Execution retained input is missing.");
    const selected = await selectedPackage(planName);
    const reserved = selected.metadata.workflow?.attempt?.input;
    if (!reserved || JSON.stringify(reserved) !== JSON.stringify(input))
        throw new Error("Execution retained input does not match the recorded attempt.");
    const ownIndex = input.inputs.findIndex((ref) => ref.planId === selected.metadata.planId);
    if (ownIndex < 0) throw new Error("Execution retained input belongs to a different Plan.");
    const retained = await Promise.all(input.inputs.map((ref) => readPlanPackageInput(selection.identity, ref)));
    const context = retained[ownIndex].documents.find((doc) => doc.name === "context.md");
    if (!context) throw new Error("Execution retained Plan context is missing.");
    return {
        planBody: retained
            .map((bundle, index) =>
                bundle.documents
                    .map(
                        (doc) =>
                            `# ${input.inputs[index].planId}/${doc.name}\n\n${new TextDecoder().decode(doc.bytes)}`,
                    )
                    .join("\n\n"),
            )
            .join("\n\n"),
        approvedMarkdown: new TextDecoder().decode(context.bytes),
    };
}

async function reservePackageExecution(
    planName: string,
    attemptId: string,
    executionMode?: "non_git_in_place",
    targetBranch?: string,
): Promise<void> {
    const selection = currentPackageSelection()!;
    const plan = await selectedPackage(planName);
    const existing = plan.metadata.workflow?.attempt;
    if (existing) {
        if (existing.personalOwner !== selection.identity.personalOwner.identity)
            throw new Error("Execution belongs to another personal owner.");
        if (existing.repositoryId !== selection.identity.repositoryId) throw new PackageExecutionContinuation(existing);
        if (existing.repositoryRoot !== executionRepositoryRoot(selection.identity) || existing.attemptId !== attemptId)
            throw new Error("Execution attempt binding changed.");
        const entry = projects.home.isOwner(selection.identity)
            ? null
            : await projectPlanFiles.forOwner(selection.identity).observeAttempt(plan, existing);
        if (
            (!projects.home.isOwner(selection.identity) &&
                !entry &&
                !existing.executionMode &&
                plan.metadata.definition.status !== "ready_for_work") ||
            (entry && entry.planId !== plan.metadata.planId)
        )
            throw new Error("Recorded package execution attempt is missing or replaced.");
        if (plan.metadata.definition.targetBranch || !targetBranch) {
            await assertPackageWorkflowInput(planName, plan.metadata.workflow?.readiness || existing.input);
            return;
        }
    }
    const workflow = { ...plan.metadata.workflow };
    const input = workflow.readiness;
    if (!input) throw new Error("Execution requires retained package readiness input.");
    await assertPackageWorkflowInput(planName, input);
    const resolvedTargetBranch = plan.metadata.definition.targetBranch ? undefined : targetBranch;
    const reservedInput = resolvedTargetBranch
        ? await projectPlanFiles.forOwner(selection.identity).bindReviewInputTarget(plan, input, resolvedTargetBranch)
        : input;
    await updatePlanPackageMetadata(selection.identity, plan.metadata.planId, plan.metadata.revision, {
        ...(resolvedTargetBranch && {
            definition: { ...plan.metadata.definition, targetBranch: resolvedTargetBranch },
        }),
        workflow: {
            ...workflow,
            ...(resolvedTargetBranch && { review: reservedInput, readiness: reservedInput }),
            ...(!existing && { generatedArtifact: undefined }),
            attempt: existing
                ? { ...existing, input: reservedInput }
                : {
                      ...(executionMode ? { executionMode } : {}),
                      personalOwner: selection.identity.personalOwner.identity,
                      repositoryId: selection.identity.repositoryId,
                      repositoryRoot: executionRepositoryRoot(selection.identity),
                      attemptId,
                      input: reservedInput,
                  },
        },
    });
}

/** Hold the admitted execution owner through preparation and recover its journal on failure. */
export async function withPlanExecutionAdmission<T>(cwd: string, planName: string, run: () => Promise<T>): Promise<T> {
    if (!currentPackageSelection()) return await run();
    const { prepareWorktreeRegistry } = await import("./worktree-identities.ts");
    await prepareWorktreeRegistry(cwd);
    return await withPackageExecutionJournal(() =>
        packageWorkflowLocks([planName], async () => {
            await releaseSettledPackageAttempt(planName);
            const binding = (await selectedPackage(planName)).metadata.workflow?.attempt;
            if (binding && binding.repositoryId !== currentPackageSelection()!.identity.repositoryId)
                throw new PackageExecutionContinuation(binding);
            return await run();
        }),
    );
}

/** Validate the retained attempt and recover its recording preparation before validation dispatch. */
export async function preparePlanValidationInput(cwd: string, planName: string): Promise<void> {
    if (!currentPackageSelection()) return;
    const { realpath } = await import("node:fs/promises");
    const { recoverPackageRecordingPreparation } = await import("./publication.ts");
    await packageWorkflowLocks([planName], async () => {
        const plan = await selectedPackage(planName);
        const binding = plan.metadata.workflow?.attempt;
        if (binding && binding.repositoryRoot !== (await realpath(projects.checkout.primaryRoot(cwd))))
            throw new Error("Continue package validation in its recorded repository.");
        if (binding && !plan.metadata.workflow?.publication && !(await recoverPackageRecordingPreparation(planName)))
            await assertPackageWorkflowInput(planName, binding.input);
    });
}

/** Implementation completion keeps retained input validation and lock ordering with its persistence owner. */
export async function withPlanImplementationCompletion<T>(
    cwd: string,
    planName: string,
    attemptId: string | undefined,
    input: PackageWorkflowInput | undefined,
    complete: () => Promise<T>,
): Promise<T> {
    const { withOrderedTransitionResources } = await import("@runwield/plans/checkout-locks");
    return await withPackageExecutionJournal(() =>
        withOrderedTransitionResources(
            cwd,
            [{ kind: "plan", id: planName }, ...(attemptId ? [{ kind: "attempt" as const, id: attemptId }] : [])],
            async () => {
                if (currentPackageSelection()) {
                    if (!input) throw new Error("Implementation retained input is missing.");
                    await assertPackageWorkflowInput(planName, input);
                }
                return await complete();
            },
        ),
    );
}

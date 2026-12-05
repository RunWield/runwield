import { projects, type ProjectIdentity } from "@runwield/projects";
import { recoveryCheckoutEvidence } from "@runwield/project-runtime/recovery-checkout-evidence";
import { withOrderedTransitionResources } from "./checkout-locks.ts";
import { executionRecoveryJournal, type ManagedRecreateJournal } from "./execution-recovery-journal.ts";
import {
    inspectOperationReceipt,
    operationDigest,
    operationHash,
    planOperationReceiptDirectory,
    runReceiptedOperation,
} from "./operation-receipts.ts";
import { inspectPackageAttemptOwner, projectPlanFiles } from "./project-plan-files.ts";
import { commitPackageWorkflowMetadata, packageWorkflowLocks } from "./lifecycle-metadata.ts";
import { buildPlanEventUpdates } from "./lifecycle.ts";
import { packageWorkflowRevision } from "./package-storage.ts";
import { withPackageProject } from "./project-workflow-scope.ts";

function recreationReceiptDigest(
    journal: ManagedRecreateJournal,
    projectId: string,
    repositoryId: string,
    owner: string,
) {
    // Reconstruct the saved receipt identity from the historical writer's format.
    return operationDigest(
        JSON.stringify({
            binding: { projectId, repositoryId, ownerId: operationHash(owner) },
            command: {
                kind: "recover-execution",
                operationId: journal.operationId,
                planId: journal.planId,
                expectedRevision: journal.expectedRevision,
                attemptId: journal.original.id,
                replacementAttemptId: journal.intent.replacementAttemptId,
                action: "recreate",
                controllerRevision: null,
            },
        }),
    );
}

async function settlePlanReplacement(cwd: string, identity: ProjectIdentity, journal: ManagedRecreateJournal) {
    const { planId, operationId, expectedRevision, original, intent } = journal;
    const target = { planId, expectedName: original.planName };
    const files = projectPlanFiles.forOwner(identity);
    const directory = planOperationReceiptDirectory(identity);
    const digest = recreationReceiptDigest(
        journal,
        identity.projectId,
        identity.repositoryId,
        identity.personalOwner.identity,
    );
    await withPackageProject(cwd, identity, () =>
        packageWorkflowLocks([target], async () => {
            const plan = await files.select(target);
            const workflow = plan.metadata.workflow;
            const attempt = workflow?.attempt;
            const receipt = inspectOperationReceipt(directory, operationId, planId, digest);
            if (receipt.status === "completed") {
                if (attempt?.attemptId !== intent.replacementAttemptId)
                    throw new Error(
                        "The Plan Store does not reserve the replacement from the saved worktree recreation.",
                    );
                return;
            }
            if (journal.committed)
                throw new Error("The Plan Store does not have the completed write for the saved worktree recreation.");
            if (
                !attempt ||
                attempt.executionMode ||
                attempt.attemptId !== original.id ||
                attempt.repositoryRoot !== projects.checkout.primaryRoot(identity.checkoutRoot) ||
                !inspectPackageAttemptOwner(identity, planId, attempt) ||
                packageWorkflowRevision(plan) !== expectedRevision
            )
                throw new Error("The Plan or its original reservation changed after the saved worktree recreation.");

            const committed = await runReceiptedOperation(directory, operationId, digest, planId, async () => {
                const { attrs } = await files.readWorkflow(target);
                const reset = buildPlanEventUpdates("recovery_reset", attrs.status, { triageMeta: attrs });
                const generated = workflow?.generatedArtifact;
                let generatedArtifact;
                if (
                    generated &&
                    (generated.reusedByAttemptId ?? generated.attemptId) === original.id &&
                    generated.planId === plan.metadata.parentPlanId
                ) {
                    const parent = await files.select({ planId: generated.planId });
                    if (parent.documents.some(({ name, hash }) => name === generated.name && hash === generated.hash))
                        generatedArtifact = { ...generated, reusedByAttemptId: intent.replacementAttemptId };
                }
                const revision = await commitPackageWorkflowMetadata(
                    target,
                    {
                        ...reset,
                        documentWorktreeId: intent.replacementAttemptId,
                        executionReport: null,
                        validationPhase: "mechanical",
                        validationCiAttempts: 0,
                        validationSemanticRounds: 0,
                        publicationReceipt: null,
                        publicationObservation: undefined,
                    },
                    expectedRevision,
                    {
                        attempt: { ...attempt, attemptId: intent.replacementAttemptId },
                        publication: undefined,
                        publicationPolicy: undefined,
                        recordingPreparation: undefined,
                        generatedArtifact,
                    },
                );
                return { revision };
            });
            if (committed.status !== "completed" || !committed.revision)
                throw new Error("The Plan Store could not complete the saved worktree recreation.");
        }),
    );
}

/** Resume an old recreation after verifying its completed local Git effects. */
async function reconcileRetainedRecreation(cwd: string, planName: string, planId: string): Promise<boolean> {
    const checkout = projects.checkout.inspect(cwd);
    if (checkout.kind !== "existing" || checkout.identity.personalOwner.kind !== "managed-remote") return false;
    const identity = checkout.identity;
    const scope = { planName, planId };
    const pending = await executionRecoveryJournal.findRecreation(cwd, scope);
    if (!pending) return false;
    return await withOrderedTransitionResources(
        cwd,
        executionRecoveryJournal.recreationResources(
            planName,
            pending.original.id,
            pending.intent.replacementAttemptId,
        ),
        async () => {
            const journal = await executionRecoveryJournal.findRecreation(cwd, scope);
            if (!journal) return false;
            if (
                journal.operationId !== pending.operationId ||
                journal.original.id !== pending.original.id ||
                journal.intent.replacementAttemptId !== pending.intent.replacementAttemptId
            )
                throw new Error("The saved worktree recreation changed before it could be checked.");
            const { discarded, settled } = journal.effects;
            if (!discarded || !settled)
                throw new Error(
                    "The saved recreation does not prove that the original was discarded and its replacement created.",
                );
            const superseded = await executionRecoveryJournal.verifySuperseded(cwd, journal);
            await recoveryCheckoutEvidence.proveRecreationDiscard(
                cwd,
                journal.original,
                {
                    attemptId: settled.worktreeId,
                    baseCommit: settled.baseCommit,
                    baseBranch: journal.intent.baseBranch,
                },
                discarded.retained,
            );
            await recoveryCheckoutEvidence.proveReplacement(cwd, {
                id: settled.worktreeId,
                planId,
                original: journal.original,
                path: settled.path,
                branch: settled.branch,
                baseCommit: settled.baseCommit,
                baseBranch: journal.intent.baseBranch,
            });
            await settlePlanReplacement(cwd, identity, journal);
            await executionRecoveryJournal.retireRecreation(cwd, journal, superseded);
            return true;
        },
    );
}

export const executionRecoveryEvidence = { reconcileRetainedRecreation };

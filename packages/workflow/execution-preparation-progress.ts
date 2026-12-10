import type { ExecutionPreparationHost } from "./host-contract.ts";

export interface ExecutionWorktreeProgressDetails {
    worktreeBranch: string;
    baseBranch?: string;
}

function baseBranchLabel(baseBranch?: string): string {
    const trimmed = baseBranch?.trim();
    return trimmed ? trimmed : "HEAD";
}

function emitExecutionPreparationStatus(host: ExecutionPreparationHost | undefined, message: string): void {
    host?.emitStatus(message, "info");
}

export function emitPreparingExecutionTarget(host: ExecutionPreparationHost | undefined): void {
    emitExecutionPreparationStatus(host, "Preparing the implementation target...");
}

export function emitPreparingInPlaceExecution(host: ExecutionPreparationHost | undefined): void {
    emitExecutionPreparationStatus(host, "Preparing in-place work because Git is unavailable...");
}

export function emitCreatingExecutionWorktree(host: ExecutionPreparationHost | undefined, baseBranch?: string): void {
    emitExecutionPreparationStatus(host, `Creating the worktree from base branch ${baseBranchLabel(baseBranch)}...`);
}

export function emitCreatedExecutionWorktree(
    host: ExecutionPreparationHost | undefined,
    details: ExecutionWorktreeProgressDetails,
): void {
    emitExecutionPreparationStatus(
        host,
        `Created worktree ${details.worktreeBranch} from base branch ${baseBranchLabel(details.baseBranch)}.`,
    );
}

export function emitReusingExecutionWorktree(
    host: ExecutionPreparationHost | undefined,
    details: ExecutionWorktreeProgressDetails,
): void {
    emitExecutionPreparationStatus(
        host,
        `Reusing worktree ${details.worktreeBranch} from base branch ${baseBranchLabel(details.baseBranch)}.`,
    );
}

export function emitIndexingExecutionWorktree(host: ExecutionPreparationHost | undefined): void {
    emitExecutionPreparationStatus(host, "Indexing the worktree for code search...");
}

export function emitExecutionWorktreeIndexWarning(host: ExecutionPreparationHost | undefined, reason: string): void {
    host?.emitStatus(`Cymbal index did not complete: ${reason}`, "warning");
}

export function emitMaterializingPlanInExecutionWorktree(host: ExecutionPreparationHost | undefined): void {
    emitExecutionPreparationStatus(host, "Copying the Plan into the worktree...");
}

export function emitRestoredPlanInExecutionWorktree(host: ExecutionPreparationHost | undefined): void {
    emitExecutionPreparationStatus(host, "Copied the Plan into the worktree.");
}

export function emitReconciledPlanInExecutionWorktree(host: ExecutionPreparationHost | undefined): void {
    emitExecutionPreparationStatus(host, "Updated the Plan file in the worktree.");
}

export function emitUpdatingPlanStatusToInProgress(host: ExecutionPreparationHost | undefined): void {
    emitExecutionPreparationStatus(host, "Marking the Plan as in progress...");
}

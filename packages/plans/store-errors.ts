/** Current evidence contradicts the saved Plan, repository, attempt, or personal owner. */
export class PlanAccessMismatchError extends Error {}

export function targetEpicChildIdentityMismatchMessage(name: string): string {
    return `Target child Plan ${name} has a different or unverified Epic identity.`;
}

/** The retained owner cannot be checked while the original checkout is unavailable. */
export class RetainedCheckoutSourceUnavailableError extends Error {
    constructor(cause?: Error) {
        super("Retained checkout source is unavailable.", { cause });
        this.name = "RetainedCheckoutSourceUnavailableError";
    }
}

export class PlanLockTimeoutError extends Error {
    constructor(lockPath: string) {
        super(`Timed out waiting for the Plan lock at ${lockPath}.`);
        this.name = "PlanLockTimeoutError";
    }
}

export class StalePlanWriteError extends Error {
    declare expectedRevision: string;
    declare currentRevision: string;

    constructor(expectedRevision: string, currentRevision: string) {
        super("Plan changed on disk after this operation loaded it.");
        this.name = "StalePlanWriteError";
        this.expectedRevision = expectedRevision;
        this.currentRevision = currentRevision;
    }
}

export class StalePlanBodyError extends Error {
    declare expectedBodyHash: string;
    declare currentBodyHash: string;

    constructor(expectedBodyHash: string, currentBodyHash: string) {
        super("Plan body changed on disk after this editor loaded.");
        this.name = "StalePlanBodyError";
        this.expectedBodyHash = expectedBodyHash;
        this.currentBodyHash = currentBodyHash;
    }
}

export class PlanNotFoundError extends Error {
    constructor(planId: string, message = `Plan not found for planId: ${planId}`) {
        super(message);
        this.name = "PlanNotFoundError";
    }
}

export class RetainedPlanSearchUnavailableError extends Error {
    constructor() {
        super("RunWield could not confirm the saved Plan. Your work is unchanged.");
        this.name = "RetainedPlanSearchUnavailableError";
    }
}

export class TargetBranchSnapshotUnavailableError extends Error {
    constructor(
        targetBranch: string,
        readonly reason: "missing_ref" | "unreadable" = "unreadable",
    ) {
        super(`Local target branch evidence is unavailable: ${targetBranch}.`);
        this.name = "TargetBranchSnapshotUnavailableError";
    }
}

/** A replay selected a different server from the retained share. */
export class PlanShareServerMismatchError extends Error {
    constructor() {
        super("This Plan has a share on a different Plan Server.");
    }
}

export class PlanPushServerMismatchError extends Error {
    constructor() {
        super("Retained push belongs to a different Plan Server.");
    }
}

/** A rejected owner mutation that can be submitted again with a fresh observation. */
export class ProjectStorePreconditionError extends Error {}

/** The original confirmation no longer applies because the remote space disappeared. */
export class PlanUnshareAlreadyDeletedError extends ProjectStorePreconditionError {
    constructor() {
        super("Shared Space was already deleted; confirm local cleanup.");
    }
}

export interface PlanDocumentLocation {
    planName: string;
    path: string;
    documentUnavailable?: string;
}

export class StaleControllerWriteError extends Error {
    constructor() {
        super("The workflow advanced while this operation was running. Reload its current state and continue.");
        this.name = "StaleControllerWriteError";
    }
}

export class RegisteredPlanDocumentUnavailableError extends Error {
    readonly kind = "registered_plan_document_unavailable";
    readonly entryIds: string[];

    constructor(entry: PlanDocumentLocation & { id?: string }, options?: ErrorOptions) {
        super(
            `Registered Plan ${entry.planName} is unavailable at ${entry.path}: ${entry.documentUnavailable}. The primary copy will not be used.`,
            options,
        );
        this.name = "RegisteredPlanDocumentUnavailableError";
        this.entryIds = entry.id ? [entry.id] : [];
    }
}

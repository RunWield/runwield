import { CLI_BIN } from "@runwield/resources/cli-name";
import { assertPublicationAttempt, type PublicationAttempt } from "@runwield/workflow-publication-format";
import { readFile as fsReadFile } from "node:fs/promises";
import type { RecordedWorktreeReattachment } from "./worktree-reattach.ts";
import type { RecordedWorktreeIntegration } from "./worktree-integration.ts";
import type { RecordedWorktreeReplacement } from "./worktree-recreate.ts";

interface ContextFile {
    path: string;
    content: string;
    sourceDigest?: string;
}

export interface WorktreeProjectContext {
    files: ContextFile[];
    ownedGitignore: boolean;
}

export interface WorktreeCheckpointReceipt {
    token: string;
    before: string;
    requestDigest: string;
    inputTree?: string;
    reviewBaseTree?: string;
    targetCommit?: string;
    targetBranch?: string;
    rejectedCommit?: string;
    commit?: string;
    tree?: string;
}

export interface WorktreeRegistryEntry {
    id: string;
    planName: string;
    planId?: string;
    baseBranch: string;
    baseRef: string;
    baseCommit: string;
    baseTree?: string;
    executionBaselineTree?: string;
    /** Commit recorded when the implementation report was accepted. */
    implementationCommit?: string;
    branch: string;
    path: string;
    status: "planning" | "active" | "completed" | "execution_failed" | "validation_failed" | "validated" | "abandoned";
    createdAt: string;
    updatedAt: string;
    migrationIssue?: RegistryMigrationIssue;
    publication?: PublicationAttempt;
    creationContext?: WorktreeProjectContext;
    creationLockToken?: string;
    checkoutId?: string;
    /** Recorded only when Runtime proves and admits a recovered Git registration. */
    checkoutReattachments?: WorktreeCheckoutReattachment[];
    reattachment?: RecordedWorktreeReattachment;
    checkpoints?: Record<string, WorktreeCheckpointReceipt>;
    promotedFromPlanning?: true;
    integration?: RecordedWorktreeIntegration;
    replacement?: RecordedWorktreeReplacement;
    userVerifiedRevision?: string;
}

export interface WorktreeCheckoutReattachment {
    fromCheckoutId: string | null;
    toCheckoutId: string;
}

interface RegistryMigrationIssue {
    reason: string;
    recordedAt: string;
    candidates?: string[];
}

interface RegistryIntegrityIssue {
    kind:
        | "duplicate_live_attempt"
        | "duplicate_worktree_id"
        | "malformed_registry"
        | "malformed_registry_entry"
        | "unsupported_schema_version";
    message: string;
    ids: string[];
}

export interface WorktreeRegistryInspection {
    version: number;
    entries: WorktreeRegistryEntry[];
    integrityIssues: RegistryIntegrityIssue[];
    readError?: Error;
}

interface RegistryFile {
    version?: number;
    entries?: WorktreeRegistryEntry[];
}

const exactCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const integrationId = /^[a-f0-9-]{36}$/;

function validSavedIntegration(value: RecordedWorktreeIntegration): boolean {
    return Boolean(
        value &&
        typeof value.id === "string" &&
        integrationId.test(value.id) &&
        typeof value.sealedCommit === "string" &&
        exactCommit.test(value.sealedCommit) &&
        typeof value.targetCommit === "string" &&
        exactCommit.test(value.targetCommit) &&
        typeof value.targetBranch === "string" &&
        value.targetBranch &&
        (value.detachedPath === undefined || typeof value.detachedPath === "string") &&
        (value.gitDirectory === undefined || typeof value.gitDirectory === "string") &&
        (value.integratedCommit === undefined ||
            (typeof value.integratedCommit === "string" && exactCommit.test(value.integratedCommit))),
    );
}

function validSavedCheckoutReattachments(
    history: WorktreeCheckoutReattachment[],
    checkoutId: string | undefined,
): boolean {
    if (!Array.isArray(history) || !history.length) return false;
    let previous: string | undefined;
    for (const link of history) {
        if (
            !link ||
            (link.fromCheckoutId !== null && (typeof link.fromCheckoutId !== "string" || !link.fromCheckoutId)) ||
            (previous !== undefined && previous !== link.fromCheckoutId) ||
            typeof link.toCheckoutId !== "string" ||
            !link.toCheckoutId
        )
            return false;
        previous = link.toCheckoutId;
    }
    return previous === checkoutId;
}

function validSavedReplacement(value: RecordedWorktreeReplacement): boolean {
    return Boolean(
        value &&
        typeof value.attemptId === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value.attemptId) &&
        typeof value.baseCommit === "string" &&
        exactCommit.test(value.baseCommit) &&
        typeof value.baseBranch === "string" &&
        value.baseBranch &&
        (value.pathRemoved === undefined || value.pathRemoved === true) &&
        (value.retiredBranch === undefined || value.retiredBranch === "removed" || value.retiredBranch === "retained"),
    );
}

const NONTERMINAL_STATUSES = new Set([
    "planning",
    "active",
    "completed",
    "execution_failed",
    "validation_failed",
    "validated",
]);

export function isNonterminalWorktreeStatus(status: WorktreeRegistryEntry["status"]): boolean {
    return NONTERMINAL_STATUSES.has(status);
}

/**
 * Read the registry at an exact path without enforcing every invariant.
 *
 * Never mutates or migrates. Diagnosis and layout migration must not change what
 * they are diagnosing.
 */
export async function inspectWorktreeRegistryAtPath(registryPath: string): Promise<WorktreeRegistryInspection> {
    const integrityIssues: RegistryIntegrityIssue[] = [];
    let text;
    try {
        text = await fsReadFile(registryPath, "utf8");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return { version: 2, entries: [], integrityIssues };
        }
        return {
            version: 0,
            entries: [],
            integrityIssues,
            readError: error instanceof Error ? error : new Error(String(error)),
        };
    }
    let parsed: RegistryFile;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        return {
            version: 0,
            entries: [],
            integrityIssues,
            readError: error instanceof Error ? error : new Error(String(error)),
        };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        integrityIssues.push({
            kind: "malformed_registry",
            message: "The worktree registry root must be an object.",
            ids: [],
        });
        return { version: 0, entries: [], integrityIssues };
    }
    const version = typeof parsed.version === "number" ? parsed.version : 1;
    if (version !== 1 && version !== 2) {
        integrityIssues.push({
            kind: "unsupported_schema_version",
            message: `Registry schema version ${version} is not supported by this RunWield.`,
            ids: [],
        });
    }
    if (!Array.isArray(parsed.entries)) {
        integrityIssues.push({
            kind: "malformed_registry",
            message: "The worktree registry entries field must be an array.",
            ids: [],
        });
        return { version, entries: [], integrityIssues };
    }
    const entries: WorktreeRegistryEntry[] = [];
    const byId = new Map<string, string[]>();
    for (const entry of parsed.entries) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            integrityIssues.push({
                kind: "malformed_registry_entry",
                message: "Registry entries must be objects.",
                ids: [],
            });
            continue;
        }
        entries.push(entry);
        const id = typeof entry.id === "string" && entry.id ? entry.id : undefined;
        const entryIds = id ? [id] : [];
        const missing = [];
        if (!id) missing.push("id");
        if (typeof entry.planName !== "string" || !entry.planName) missing.push("planName");
        if (typeof entry.baseBranch !== "string" || !entry.baseBranch) missing.push("baseBranch");
        if (typeof entry.baseRef !== "string" || !entry.baseRef) missing.push("baseRef");
        if (typeof entry.baseCommit !== "string" || !entry.baseCommit) missing.push("baseCommit");
        if (typeof entry.branch !== "string" || !entry.branch) missing.push("branch");
        if (typeof entry.path !== "string" || !entry.path) missing.push("path");
        if (typeof entry.status !== "string" || !entry.status) missing.push("status");
        if (missing.length > 0) {
            integrityIssues.push({
                kind: "malformed_registry_entry",
                message: `Registry entry ${String(entry.id || "<missing>")} is missing ${missing.join(", ")}.`,
                ids: entryIds,
            });
        }
        if ("publication" in entry) {
            try {
                assertPublicationAttempt(entry.publication!);
            } catch (error) {
                integrityIssues.push({
                    kind: "malformed_registry_entry",
                    message: error instanceof Error ? error.message : String(error),
                    ids: entryIds,
                });
            }
        }
        if (
            (entry.integration !== undefined && !validSavedIntegration(entry.integration)) ||
            (entry.checkoutReattachments !== undefined &&
                !validSavedCheckoutReattachments(entry.checkoutReattachments, entry.checkoutId)) ||
            (entry.replacement !== undefined && !validSavedReplacement(entry.replacement)) ||
            (entry.userVerifiedRevision !== undefined &&
                (typeof entry.userVerifiedRevision !== "string" || !entry.userVerifiedRevision))
        ) {
            integrityIssues.push({
                kind: "malformed_registry_entry",
                message: "A saved Git worktree operation has invalid evidence.",
                ids: entryIds,
            });
        }
        if (id) {
            const ids = byId.get(id) || [];
            ids.push(id);
            byId.set(id, ids);
        }
    }
    for (const [id, ids] of byId) {
        if (ids.length > 1) {
            integrityIssues.push({
                kind: "duplicate_worktree_id",
                message: `Worktree id ${id} appears ${ids.length} times, so attempt lookups are ambiguous.`,
                ids: [id],
            });
        }
    }
    const liveByPlan = new Map<string, WorktreeRegistryEntry[]>();
    const legacyLiveByPlanName = new Map<string, WorktreeRegistryEntry[]>();
    for (const entry of entries) {
        if (!byId.has(entry.id) || !isNonterminalWorktreeStatus(entry.status)) continue;
        if (entry.planId) {
            const live = liveByPlan.get(entry.planId) || [];
            live.push(entry);
            liveByPlan.set(entry.planId, live);
        } else if (entry.planName) {
            const live = legacyLiveByPlanName.get(entry.planName) || [];
            live.push(entry);
            legacyLiveByPlanName.set(entry.planName, live);
        }
    }
    for (const [planId, live] of liveByPlan) {
        if (live.length > 1) {
            integrityIssues.push({
                kind: "duplicate_live_attempt",
                message: `Plan ${live[0].planName} (${planId}) has ${live.length} unfinished attempts: ${live
                    .map((entry) => `${entry.id} (${entry.status})`)
                    .join(", ")}.`,
                ids: live.map((entry) => entry.id),
            });
        }
    }
    for (const [planName, live] of legacyLiveByPlanName) {
        if (live.length > 1) {
            integrityIssues.push({
                kind: "duplicate_live_attempt",
                message: `Plan ${planName} has ${live.length} unfinished legacy attempts: ${live
                    .map((entry) => `${entry.id} (${entry.status})`)
                    .join(", ")}.`,
                ids: live.map((entry) => entry.id),
            });
        }
    }
    return { version, entries, integrityIssues };
}

export interface RegistryRecoveryAction {
    label: string;
    description: string;
    command?: string;
}

interface RegistryAmbiguityDetails {
    kind: string;
    entryIds: string[];
    planName?: string;
    recoveryActions: RegistryRecoveryAction[];
}

/**
 * A registry read could not answer the question that was asked.
 *
 * The registry is RunWield's own bookkeeping, so "invariant violated" is not an
 * explanation the user can act on — it reads as RunWield failing at its paperwork
 * and handing over the bill. Carry the affected attempt ids and the commands that
 * resolve them so every surface can say what to do next.
 */
export class WorktreeRegistryAmbiguityError extends Error {
    declare kind: RegistryAmbiguityDetails["kind"];
    declare entryIds: RegistryAmbiguityDetails["entryIds"];
    declare planName: RegistryAmbiguityDetails["planName"];
    declare recoveryActions: RegistryAmbiguityDetails["recoveryActions"];

    constructor(message: string, details: RegistryAmbiguityDetails) {
        super(message);
        this.name = "WorktreeRegistryAmbiguityError";
        this.kind = details.kind;
        this.entryIds = details.entryIds;
        this.planName = details.planName;
        this.recoveryActions = details.recoveryActions;
    }
}

export function registryRecoveryActions(planName?: string): RegistryRecoveryAction[] {
    return [
        {
            label: "See every attempt RunWield knows about",
            description:
                "Reports the registry as it stands, including which attempts collide, without changing anything.",
            command: `${CLI_BIN} plans doctor`,
        },
        {
            label: "Let RunWield settle what it can prove",
            description:
                "Closes attempts that are provably finished or provably never started. Branches and worktree directories are never deleted.",
            command: `${CLI_BIN} plans doctor --repair`,
        },
        ...(planName
            ? [
                  {
                      label: "Choose which attempt survives",
                      description:
                          "Plan Recovery lists the attempts for this Plan so you can continue, retry, merge, or abandon one.",
                      command: `${CLI_BIN} load-plan ${planName}`,
                  },
              ]
            : []),
    ];
}

/** Read the registry at a checked layout path and report ambiguous attempt IDs. */
export async function readWorktreeRegistryAtPath(registryPath: string): Promise<WorktreeRegistryEntry[]> {
    return readInspectedWorktreeRegistry(await inspectWorktreeRegistryAtPath(registryPath));
}

export function readInspectedWorktreeRegistry(inspected: WorktreeRegistryInspection): WorktreeRegistryEntry[] {
    if (inspected.readError) {
        if ("code" in inspected.readError && inspected.readError.code === "ENOENT") return [];
        throw inspected.readError;
    }
    if (inspected.version > 2) {
        throw new Error(`Unsupported worktree registry schema version: ${inspected.version}`);
    }
    const malformed = inspected.integrityIssues.find((issue) => issue.kind === "malformed_registry");
    if (malformed) throw new Error(malformed.message);
    const duplicateId = inspected.integrityIssues.find((issue) => issue.kind === "duplicate_worktree_id");
    if (duplicateId) {
        throw new WorktreeRegistryAmbiguityError(
            `Worktree id ${duplicateId.ids[0]} appears more than once in the registry, so RunWield cannot tell which ` +
                `attempt any command means. Nothing has been changed or deleted.`,
            {
                kind: "duplicate_worktree_id",
                entryIds: duplicateId.ids,
                recoveryActions: registryRecoveryActions(),
            },
        );
    }
    const entries = inspected.entries;
    // Reading is deliberately permissive. Two unfinished attempts for one Plan
    // make *that Plan's* lookups ambiguous; they say nothing about any other
    // Plan, and refusing every read over it made one damaged record disable every
    // worktree command in the project — including the ones that diagnose it. The
    // guard that matters is on the write side: `addEntry` and `updateEntry` still
    // refuse to create a second live attempt, so a permissive read cannot let one
    // in. Lookups below fail only when the entry they were asked for is the
    // ambiguous one.
    return entries;
}

export function duplicateLiveAttemptError(planName: string, entries: WorktreeRegistryEntry[]) {
    const described = entries.map((entry) => `${entry.id} (${entry.status})`).join(", ");
    return new WorktreeRegistryAmbiguityError(
        `${planName} has more than one unfinished worktree attempt — ${described} — so RunWield cannot tell which one ` +
            `holds your work. It is refusing to guess rather than validating or merging the wrong one. Nothing has been ` +
            `changed or deleted.`,
        {
            kind: "duplicate_live_attempt",
            entryIds: entries.map((entry) => entry.id),
            planName,
            recoveryActions: registryRecoveryActions(planName),
        },
    );
}

export function selectRecordedActiveWorktree(entries: readonly WorktreeRegistryEntry[], planName: string) {
    const matches = entries.filter(
        (entry) =>
            entry.planName === planName && entry.status !== "planning" && isNonterminalWorktreeStatus(entry.status),
    );
    if (matches.length > 1) throw duplicateLiveAttemptError(planName, matches);
    return matches[0] || null;
}

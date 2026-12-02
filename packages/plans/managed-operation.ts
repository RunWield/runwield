import { renameSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { projects, ProjectIdentityEntryRequired, type ProjectIdentity } from "@runwield/projects";
import { enter } from "@runwield/project-runtime";
import { invalidateProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { ensurePrivateDir, openNativeFileLock, syncParentDirectory, writeJsonAtomically } from "@runwield/resources/fs";
import { assertManagedProjectConnection, matchesManagedOwner } from "./managed-project-connection.ts";
import { ProjectStorePreconditionError } from "./store-errors.ts";
import {
    sameProjectStoreBinding,
    validateProjectStoreBinding,
    type LegacyManagedPlanAuthoring,
    type ProjectStoreBinding,
} from "./project-store-wire.ts";
import type { CreateProjectPlan, CreateProjectWorkRecord, PackageWorkflowInput, ReviseProjectPlan } from "./store.ts";
import { operationDigest } from "./operation-receipts.ts";
import type { PlanEventDetails } from "./lifecycle.ts";
import type { UnsharePlanConfirmation } from "./sharing.ts";
import type { LegacyUnshareRecovery } from "./collaboration-operation-receipts.ts";
import { normalizePlanServerUrl } from "./format.ts";
import { isPlanId, type PlanId } from "@runwield/plan-storage-format";

/** The server admits the launch target. The local journal may use another checkout of that repository. */
async function managedOperationLayout(cwd: string, binding: ProjectStoreBinding, checkout: ProjectIdentity) {
    invalidateProjectRuntimeReadScope();
    try {
        const info = await stat(cwd).catch((error) => {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
            throw error;
        });
        if (!info?.isDirectory()) throw new Error("Project root must be an existing directory");
        projects.launch.verifyAccountHome(checkout);
        assertManagedProjectConnection();
        const admission = await projects.checkout.admit(cwd);
        if (admission.kind !== "existing") throw new ProjectIdentityEntryRequired(admission);
        const current = admission.identity;
        if (
            !matchesManagedOwner(current, binding) ||
            current.checkoutId !== checkout.checkoutId ||
            current.checkoutRoot !== checkout.checkoutRoot ||
            current.personalOwner.kind !== checkout.personalOwner.kind ||
            current.executionAccountHome !== checkout.executionAccountHome
        )
            throw new Error("Managed Plan request belongs to another execution repository.");
        assertManagedProjectConnection();
        return await enter(current);
    } finally {
        invalidateProjectRuntimeReadScope();
    }
}

/** Whether an Epic artifact's retry should reuse an earlier observed revision. */
export type EpicArtifactRevisionSource = "explicit" | "observed";

interface ManagedMutation {
    kind: string;
    operationId: string;
    input?:
        | CreateProjectPlan
        | ReviseProjectPlan
        | Omit<ReviseProjectPlan, "expectedRevision">
        | CreateProjectWorkRecord
        | PackageWorkflowInput;
    expectedRevision?: string;
    planId?: string;
    version?: string;
    childPlanId?: string;
    childHeading?: string;
    checklistMarkdown?: string;
    resource?: string;
    body?: string;
    intent?: { action: string };
}

interface RetainedManagedCommand<Command extends ManagedMutation> {
    acknowledged?: boolean;
    binding: ProjectStoreBinding;
    command: Command;
    sharePlanId?: PlanId;
    pushPlanId?: PlanId;
}
interface ManagedPlanCollaborationRetry {
    planId: PlanId;
    reference?: string;
    inspectLegacy(operationId: string): Promise<LegacyCollaborationEvidence>;
    readCurrentPlan(): Promise<CurrentCollaborationPlan | undefined>;
    readPlanIdByReference?(reference: string): Promise<PlanId | undefined>;
}
interface LegacyCollaborationEvidence {
    planId: PlanId | null;
    effectStarted: boolean;
}
interface CurrentCollaborationPlan {
    name: string;
    path: string;
}
interface RetainedMutation<Command extends ManagedMutation> {
    cwd: string;
    binding: ProjectStoreBinding;
    checkout: ProjectIdentity;
    command: Command;
    artifactRevisionSource: EpicArtifactRevisionSource;
    share?: ManagedPlanCollaborationRetry;
    push?: ManagedPlanCollaborationRetry & { expectedOperationId?: string };
    pull?: ManagedPullRetry;
}

type ManagedCommandReplay<Command extends ManagedMutation> = Command | LegacyManagedPlanAuthoring;

async function readRetainedManagedCommand<Command extends ManagedMutation>(
    path: string,
): Promise<RetainedManagedCommand<Command>> {
    const retained: RetainedManagedCommand<Command> = JSON.parse(await readFile(path, "utf8"));
    validateRetainedManagedCommand(retained);
    return retained;
}

function validateRetainedManagedCommand(retained: RetainedManagedCommand<ManagedMutation>): void {
    if (!retained || typeof retained !== "object" || Array.isArray(retained))
        throw new Error("Invalid managed operation journal.");
    if (
        Object.keys(retained).some(
            (key) => !["acknowledged", "binding", "command", "sharePlanId", "pushPlanId"].includes(key),
        ) ||
        ("acknowledged" in retained && typeof retained.acknowledged !== "boolean") ||
        !retained.command ||
        typeof retained.command !== "object" ||
        Array.isArray(retained.command) ||
        ("sharePlanId" in retained &&
            (!isPlanId(retained.sharePlanId) ||
                !isCollaboration(retained.command, "share") ||
                retained.acknowledged)) ||
        ("pushPlanId" in retained &&
            (!isPlanId(retained.pushPlanId) || !isCollaboration(retained.command, "push") || retained.acknowledged))
    )
        throw new Error("Invalid managed operation journal.");
    validateProjectStoreBinding(retained.binding);
}

function authoringRevision(command: ManagedMutation): string | undefined {
    return command.input && "expectedRevision" in command.input ? command.input.expectedRevision : undefined;
}

function isManagedPlanCreation(command: ManagedMutation): boolean {
    return (
        command.kind === "create-plan" || (command.kind === "author-plan" && authoringRevision(command) === undefined)
    );
}

function managedOperationKey(
    binding: ProjectStoreBinding,
    command: ManagedMutation,
    artifactRevisionSource: EpicArtifactRevisionSource,
): string {
    const { operationId: _operationId, ...intent } = command;
    // These retries may observe a newer revision after the original command committed.
    const stableIntent = (() => {
        if (command.kind === "recover-execution" && "action" in command && command.action === "recreate")
            return command;
        if (command.kind === "restore-history")
            return { kind: command.kind, planId: command.planId, version: command.version };
        if (isBoundUnshare(command)) return boundUnshareIntent(command.planId);
        // Use the previous creation key and lock so an upgrade keeps any pending request's exact IDs.
        if (isManagedPlanCreation(command)) return { kind: "author-plan", input: command.input };
        if (command.kind === "append-epic-qa")
            return {
                kind: command.kind,
                planId: command.planId,
                childPlanId: command.childPlanId,
                childHeading: command.childHeading,
                checklistMarkdown: command.checklistMarkdown,
            };
        if (command.kind === "save-epic-artifact") {
            if (artifactRevisionSource === "observed")
                return { kind: command.kind, planId: command.planId, resource: command.resource, body: command.body };
            // Old generated saves keyed by their observed revision without recording acknowledgment.
            return { ...intent, revisionSource: artifactRevisionSource };
        }
        return intent;
    })();
    return operationDigest(JSON.stringify({ binding, command: stableIntent }));
}

function legacyRevisionKey(binding: ProjectStoreBinding, command: ManagedMutation): string | undefined {
    if (
        command.kind !== "author-plan" ||
        !command.input ||
        typeof command.input !== "object" ||
        !("expectedRevision" in command.input)
    )
        return undefined;
    const { expectedRevision, ...input } = command.input;
    if (!expectedRevision || !("planName" in input)) return undefined;
    const { planName: _name, ...content } = input;
    return managedOperationKey(
        binding,
        {
            kind: "revise-plan",
            operationId: command.operationId,
            planId: command.planId,
            expectedRevision,
            input: content,
        },
        "explicit",
    );
}

// The old revision key included the Plan's name. Search only this checkout's journal for the exact durable request.
async function findLegacyRevisionJournal(directory: string, binding: ProjectStoreBinding, key: string) {
    let match: string | undefined;
    for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !/^managed-operation-[a-f0-9]{64}\.json$/.test(entry.name)) continue;
        const path = join(directory, entry.name);
        const contents = await readFile(path, "utf8").catch((error) => {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            return undefined;
        });
        if (contents === undefined) continue;
        let prior: RetainedManagedCommand<ManagedMutation>;
        try {
            prior = JSON.parse(contents);
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            continue;
        }
        if (
            !prior?.binding ||
            prior.command?.kind !== "author-plan" ||
            !sameProjectStoreBinding(prior.binding, binding) ||
            legacyRevisionKey(binding, prior.command) !== key
        )
            continue;
        validateRetainedManagedCommand(prior);
        if (entry.name !== `managed-operation-${managedOperationKey(prior.binding, prior.command, "explicit")}.json`)
            throw new Error("Managed operation intent changed.");
        if (match) throw new Error("More than one retained operation matches this Plan revision.");
        match = path;
    }
    return match;
}

interface ManagedPlanCollaborationCommand extends ManagedMutation {
    intent: {
        action: "share" | "push";
        options: { planId?: string; target?: string };
    };
}

function isCollaboration(
    command: ManagedMutation,
    action: "share" | "push",
): command is ManagedPlanCollaborationCommand {
    return command.kind === "collaboration" && command.intent?.action === action;
}

interface BoundUnshare extends ManagedMutation {
    kind: "collaboration";
    planId: PlanId;
    intent: { action: "unshare" };
}

interface ManagedUnshareCommand extends BoundUnshare {
    intent: {
        action: "unshare";
        options: {
            planId: PlanId;
            confirmation: string;
            approved: UnsharePlanConfirmation;
            projectSecrets?: boolean;
            planServer?: string;
        };
    };
}

function isBoundUnshare(command: ManagedMutation): command is BoundUnshare {
    return command.kind === "collaboration" && command.intent?.action === "unshare" && isPlanId(command.planId);
}

function boundUnshareIntent(planId: PlanId) {
    return { kind: "collaboration", action: "unshare", planId };
}

export type ManagedUnshareTarget = { planId: PlanId; reference?: never } | { reference: string; planId?: never };

/** Read an approved unshare before consulting the current Plan catalog or asking for a preview. */
export async function findRetainedManagedUnshare(
    cwd: string,
    binding: ProjectStoreBinding,
    checkout: ProjectIdentity,
    target: ManagedUnshareTarget,
): Promise<ManagedUnshareCommand | undefined> {
    const layout = await managedOperationLayout(cwd, binding, checkout);
    const directory = join(dirname(layout.primary.worktreeRegistryPath), "managed-operations");
    const pathFor = (planId: PlanId) => {
        const key = operationDigest(JSON.stringify({ binding, command: boundUnshareIntent(planId) }));
        return join(directory, `managed-operation-${key}.json`);
    };
    const paths = target.planId ? [pathFor(target.planId)] : await pendingOperationFiles(directory);
    let match: ManagedUnshareCommand | undefined;
    for (const path of paths) {
        const retained = await readRetainedManagedCommand<ManagedUnshareCommand>(path).catch((error) => {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
            throw error;
        });
        assertManagedProjectConnection();
        if (!retained) continue;
        const { command } = retained;
        if (
            !isBoundUnshare(command) ||
            !sameProjectStoreBinding(retained.binding, binding) ||
            path !== pathFor(command.planId)
        ) {
            if (target.planId) throw new Error("Managed operation owner or intent changed.");
            continue;
        }
        if (
            target.reference !== undefined &&
            ![command.planId, command.intent.options?.approved?.planName].includes(target.reference)
        )
            continue;
        if (match) throw new Error(`Multiple pending unshares matched ${target.reference}; use a unique Plan ID.`);
        match = command;
    }
    return match;
}

interface ManagedPullCommand extends ManagedMutation {
    intent: {
        action: "pull";
        options: { target: string; planServer?: string };
    };
}

function isPull(command: ManagedMutation): command is ManagedPullCommand {
    return command.kind === "collaboration" && command.intent?.action === "pull";
}

function pullKeyWithoutServer(binding: ProjectStoreBinding, command: ManagedPullCommand): string {
    const { planServer: _server, ...options } = command.intent.options;
    const withoutServer: ManagedPullCommand = { ...command, intent: { ...command.intent, options } };
    return managedOperationKey(binding, withoutServer, "explicit");
}

interface ManagedPullRetry {
    readSourceServer(): Promise<string | undefined>;
    readCompletedServer(operationId: string): Promise<string>;
}

/** Older CLI pulls included an optional server hint in the operation key. */
async function findLegacyPullJournal(
    directory: string,
    binding: ProjectStoreBinding,
    key: string,
    pull: ManagedPullRetry,
) {
    let match: string | undefined;
    let sourceServer: Promise<string | undefined> | undefined;
    for (const path of await pendingOperationFiles(directory)) {
        const prior: RetainedManagedCommand<ManagedMutation> | undefined = await readFile(path, "utf8")
            .then((contents) => JSON.parse(contents))
            .catch((error) => {
                if (
                    error instanceof SyntaxError ||
                    (error instanceof Error && "code" in error && error.code === "ENOENT")
                )
                    return undefined;
                throw error;
            });
        if (
            !prior?.binding ||
            !prior.command ||
            !isPull(prior.command) ||
            !prior.command.intent.options?.planServer ||
            !sameProjectStoreBinding(prior.binding, binding) ||
            pullKeyWithoutServer(binding, prior.command) !== key
        )
            continue;
        validateRetainedManagedCommand(prior);
        if (basename(path) !== `managed-operation-${managedOperationKey(binding, prior.command, "explicit")}.json`)
            throw new Error("Managed operation intent changed.");
        let hint: string;
        try {
            hint = normalizePlanServerUrl(prior.command.intent.options.planServer);
        } catch {
            continue;
        }
        sourceServer ??= pull.readSourceServer();
        // A saved result can still be recovered after the original Plan name or binding has changed.
        const serverUrl = (await sourceServer) ?? (await pull.readCompletedServer(prior.command.operationId));
        if (hint !== normalizePlanServerUrl(serverUrl)) continue;
        // Preserve ambiguous requests and allow a fresh pull from the saved source.
        if (match) return undefined;
        match = path;
    }
    return match;
}

async function pendingOperationFiles(directory: string) {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    });
    return entries
        .filter((entry) => entry.isFile() && /^managed-operation-[a-f0-9]{64}\.json$/.test(entry.name))
        .map((entry) => join(directory, entry.name));
}

interface RetainedExecutionCheckpoint extends ManagedMutation {
    kind: "execution-checkpoint";
    planId: string;
    expectedRevision: string;
    attemptId: string;
    checkpoint: { event: string; details: PlanEventDetails };
}

/** Recover an implicitly selected execution attempt from the exact journaled checkpoint. */
export async function findRetainedManagedExecutionCheckpointAttempt(
    cwd: string,
    binding: ProjectStoreBinding,
    checkout: ProjectIdentity,
    request: Omit<RetainedExecutionCheckpoint, "attemptId">,
): Promise<string | undefined> {
    const layout = await managedOperationLayout(cwd, binding, checkout);
    const directory = join(layout.selected.transitionJournalsDir, "managed-operations");
    let attemptId: string | undefined;
    const checkpoint = JSON.stringify(request.checkpoint);
    for (const path of await pendingOperationFiles(directory)) {
        const prior: RetainedManagedCommand<RetainedExecutionCheckpoint> | undefined = await readFile(path, "utf8")
            .then((contents) => JSON.parse(contents))
            .catch((error) => {
                if (
                    error instanceof SyntaxError ||
                    (error instanceof Error && "code" in error && error.code === "ENOENT")
                )
                    return undefined;
                throw error;
            });
        if (
            !prior?.binding ||
            prior.command?.kind !== request.kind ||
            prior.command.planId !== request.planId ||
            prior.command.expectedRevision !== request.expectedRevision ||
            !sameProjectStoreBinding(prior.binding, binding) ||
            JSON.stringify(prior.command.checkpoint) !== checkpoint
        )
            continue;
        validateRetainedManagedCommand(prior);
        if (
            !prior.command.attemptId ||
            basename(path) !== `managed-operation-${managedOperationKey(binding, prior.command, "explicit")}.json`
        )
            throw new Error("Managed checkpoint intent changed.");
        if (attemptId !== undefined) throw new Error("More than one retained operation matches this checkpoint.");
        attemptId = prior.command.attemptId;
    }
    return attemptId;
}

async function legacyCollaborationJournals(executionDirectory: string, journalFolder: string) {
    const checkoutDirectory = join(executionDirectory, "checkouts");
    const checkouts = await readdir(checkoutDirectory, { withFileTypes: true }).catch((error) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    });
    return checkouts
        .filter((entry) => entry.isDirectory())
        .map(({ name }) => join(checkoutDirectory, name, journalFolder, "managed-operations"));
}

interface LegacyManagedUnshareCommand extends ManagedMutation {
    kind: "collaboration";
    planId?: never;
    intent: {
        action: "unshare";
        options: {
            target: string;
            force?: boolean;
            confirmation?: string;
            planServer?: string;
            projectSecrets?: boolean;
        };
    };
}

interface RetainedLegacyUnshare {
    result: LegacyUnshareRecovery;
    acknowledge(): Promise<void>;
}

/** An older name-based approval can recover only from the exact owner's completed receipt. */
export async function findRetainedLegacyManagedUnshare(
    cwd: string,
    binding: ProjectStoreBinding,
    checkout: ProjectIdentity,
    target: ManagedUnshareTarget,
    inspect: (command: LegacyManagedUnshareCommand) => Promise<LegacyUnshareRecovery>,
): Promise<RetainedLegacyUnshare | undefined> {
    const layout = await managedOperationLayout(cwd, binding, checkout);
    const executionDirectory = dirname(layout.primary.worktreeRegistryPath);
    const directories = new Set([
        join(layout.selected.transitionJournalsDir, "managed-operations"),
        ...(await legacyCollaborationJournals(executionDirectory, basename(layout.selected.transitionJournalsDir))),
    ]);
    let match: RetainedLegacyUnshare | undefined;
    for (const directory of directories) {
        for (const path of await pendingOperationFiles(directory)) {
            const prior = await readRetainedManagedCommand<LegacyManagedUnshareCommand>(path).catch((error) => {
                if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
                throw error;
            });
            if (
                !prior ||
                prior.acknowledged ||
                !sameProjectStoreBinding(prior.binding, binding) ||
                prior.command.kind !== "collaboration" ||
                prior.command.intent?.action !== "unshare" ||
                prior.command.planId !== undefined
            )
                continue;
            const { command } = prior;
            const key = managedOperationKey(binding, command, "explicit");
            if (basename(path) !== `managed-operation-${key}.json`)
                throw new Error("Managed operation intent changed.");
            assertManagedProjectConnection();
            const result = await inspect(command);
            const known = result.status === "completed" ? result.value : undefined;
            const matches =
                target.planId !== undefined
                    ? known?.planId === target.planId
                    : [command.intent.options.target, known?.planId, known?.planName].includes(target.reference);
            if (!matches) continue;
            if (match) throw new Error("Multiple pending legacy unshares matched this Plan.");
            match = {
                result,
                acknowledge: () =>
                    acknowledgeManagedOperation(directory, path, binding, key, command.operationId, true),
            };
        }
    }
    return match;
}

async function readPendingCollaboration(path: string, binding: ProjectStoreBinding, action: "share" | "push") {
    const prior = await readFile(path, "utf8")
        .then((contents): RetainedManagedCommand<ManagedMutation> => JSON.parse(contents))
        .catch((error) => {
            if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT"))
                return undefined;
            throw error;
        });
    if (
        !prior?.binding ||
        !prior.command ||
        !isCollaboration(prior.command, action) ||
        prior.acknowledged ||
        !sameProjectStoreBinding(prior.binding, binding)
    )
        return undefined;
    return { ...prior, command: prior.command };
}

async function findLegacyCollaborationJournal(
    executionDirectory: string,
    journalFolder: string,
    binding: ProjectStoreBinding,
    retry: ManagedPlanCollaborationRetry,
    action: "share" | "push",
) {
    let match: { path: string; operationId: string } | undefined;
    let currentPlan: Promise<CurrentCollaborationPlan | undefined> | undefined;
    for (const directory of await legacyCollaborationJournals(executionDirectory, journalFolder)) {
        for (const path of await pendingOperationFiles(directory)) {
            const prior = await readPendingCollaboration(path, binding, action);
            if (
                !prior ||
                basename(path) !==
                    `managed-operation-${managedOperationKey(prior.binding, prior.command, "explicit")}.json`
            )
                continue;
            validateRetainedManagedCommand(prior);
            const { operationId, intent } = prior.command;
            const recordedId =
                prior[collaborationJournalKey(action)] ??
                intent.options?.planId ??
                (action === "push" ? prior.command.planId : undefined);
            const evidence = recordedId ? undefined : await retry.inspectLegacy(operationId);
            let targetId = recordedId ?? evidence?.planId;
            const reference = intent.options?.target;
            if (!targetId && evidence?.effectStarted) {
                if (reference && retry.readPlanIdByReference) {
                    const currentId = await retry.readPlanIdByReference(reference);
                    if (currentId && currentId !== retry.planId) continue;
                }
                throw new Error(
                    `A retained ${action} may have published without a durable Plan identity. It was preserved without publishing again.`,
                );
            }
            if (!targetId && typeof reference === "string") {
                currentPlan ??= retry.readCurrentPlan();
                const plan = await currentPlan;
                if ([retry.planId, retry.reference, plan?.name, plan?.path].includes(reference)) {
                    if (action === "share")
                        throw new Error(
                            "A retained share uses this Plan reference without durable identity. It was preserved without publishing.",
                        );
                    // Bind an unstarted legacy push only to a unique authenticated Plan.
                    targetId = await retry.readPlanIdByReference?.(reference);
                    if (!targetId) throw new Error("A retained push uses an ambiguous Plan reference.");
                }
            }
            if (targetId !== retry.planId) continue;
            if (match) throw new Error(`More than one retained ${action} matches this Plan.`);
            match = { path, operationId };
        }
    }
    return match;
}

interface RetainedPushReference {
    planId: PlanId;
    operationId: string;
}

/** An accepted result takes precedence over the CLI reference’s current binding. */
export async function findRetainedManagedPush(
    cwd: string,
    binding: ProjectStoreBinding,
    checkout: ProjectIdentity,
    reference: string,
    inspect: ManagedPlanCollaborationRetry["inspectLegacy"],
): Promise<RetainedPushReference | undefined> {
    const layout = await managedOperationLayout(cwd, binding, checkout);
    const executionDirectory = dirname(layout.primary.worktreeRegistryPath);
    const directories = [
        join(executionDirectory, "managed-operations"),
        ...(await legacyCollaborationJournals(executionDirectory, basename(layout.selected.transitionJournalsDir))),
    ];
    let match: RetainedPushReference | undefined;
    for (const directory of directories) {
        for (const path of await pendingOperationFiles(directory)) {
            const prior = await readPendingCollaboration(path, binding, "push");
            if (
                !prior ||
                (prior.command.intent.options?.target !== reference &&
                    prior.command.intent.options?.planId !== reference)
            )
                continue;
            const key =
                directory === directories[0]
                    ? prior.pushPlanId && operationDigest(JSON.stringify({ binding, pushPlanId: prior.pushPlanId }))
                    : managedOperationKey(binding, prior.command, "explicit");
            if (!key || basename(path) !== `managed-operation-${key}.json`) continue;
            validateRetainedManagedCommand(prior);
            const operationId = prior.command.operationId;
            const { planId, effectStarted } = await inspect(operationId);
            if (!planId) {
                if (effectStarted)
                    throw new Error(
                        "The previous push for this Plan reference may have published. Its operation remains pending.",
                    );
                continue;
            }
            if (
                (prior.pushPlanId !== undefined && prior.pushPlanId !== planId) ||
                (prior.command.planId !== undefined && prior.command.planId !== planId)
            )
                throw new Error("Retained push belongs to a different Plan.");
            if (match) throw new Error("More than one retained push matches this Plan reference.");
            match = { planId, operationId };
        }
    }
    return match;
}

function collaborationJournalKey(action: "share" | "push") {
    return action === "share" ? "sharePlanId" : "pushPlanId";
}

async function moveLegacyCollaborationJournal<Command extends ManagedMutation>(
    previous: { path: string; operationId: string },
    destination: string,
    binding: ProjectStoreBinding,
    planId: PlanId,
    action: "share" | "push",
    validate: (binding: ProjectStoreBinding, command: Command) => void,
): Promise<RetainedManagedCommand<Command> | undefined> {
    const lock = openNativeFileLock(`${previous.path}.lock`);
    try {
        await lock.lock(true);
        const prior = await readRetainedManagedCommand<Command>(previous.path).catch((error) => {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
            throw error;
        });
        if (!prior) return undefined;
        if (
            prior.command.operationId !== previous.operationId ||
            !sameProjectStoreBinding(prior.binding, binding) ||
            basename(previous.path) !==
                `managed-operation-${managedOperationKey(prior.binding, prior.command, "explicit")}.json`
        )
            throw new Error("Managed operation intent changed.");
        validate(prior.binding, prior.command);
        assertManagedProjectConnection();
        // Move the only pending copy under both locks and preserve the original command.
        const retained = { ...prior, [collaborationJournalKey(action)]: planId };
        writeJsonAtomically(previous.path, retained);
        renameSync(previous.path, destination);
        syncParentDirectory(destination);
        syncParentDirectory(previous.path);
        return retained;
    } finally {
        lock.close();
    }
}

function completeManagedJournal(directory: string, path: string, operationId: string): void {
    const completed = join(directory, "completed");
    ensurePrivateDir(completed);
    renameSync(path, join(completed, `${operationId}.json`));
}

/** Retain the exact mutation across lost acknowledgments and replay it against the same owner. */
export async function executeRetainedManagedMutation<Command extends ManagedMutation, Result>(
    mutation: RetainedMutation<Command>,
    validate: (binding: ProjectStoreBinding, command: ManagedCommandReplay<Command>) => void,
    execute: (command: ManagedCommandReplay<Command>) => Promise<Result>,
): Promise<Result> {
    const { cwd, binding, checkout, command, artifactRevisionSource, share, push, pull } = mutation;
    validate(binding, command);
    const action = share ? "share" : "push";
    const collaboration = share ?? push;
    const unshare = isBoundUnshare(command);
    const journalKey = collaborationJournalKey(action);
    if (collaboration && (!isCollaboration(command, action) || command.planId !== collaboration.planId))
        throw new Error(`Managed ${action} requires a bound Plan.`);
    if (pull && !isPull(command)) throw new Error("Managed pull requires a pull command.");
    const repeatableCreation = command.kind === "create-project-work-record" || isManagedPlanCreation(command);
    const artifactMutation = command.kind === "save-epic-artifact" || command.kind === "append-epic-qa";
    const key = collaboration
        ? operationDigest(JSON.stringify({ binding, [journalKey]: collaboration.planId }))
        : managedOperationKey(binding, command, artifactRevisionSource);
    const layout = await managedOperationLayout(cwd, binding, checkout);
    const executionDirectory = dirname(layout.primary.worktreeRegistryPath);
    const directory = join(
        collaboration || unshare ? executionDirectory : layout.selected.transitionJournalsDir,
        "managed-operations",
    );
    assertManagedProjectConnection();
    const path = join(directory, `managed-operation-${key}.json`);
    ensurePrivateDir(directory);
    const lock = openNativeFileLock(`${path}.lock`);
    let legacyLock: ReturnType<typeof openNativeFileLock> | undefined;
    let legacyPath: string | undefined;
    try {
        await lock.lock(true);
        assertManagedProjectConnection();
        let retained: RetainedManagedCommand<ManagedCommandReplay<Command>> | undefined;
        try {
            retained = await readRetainedManagedCommand<ManagedCommandReplay<Command>>(path);
        } catch (error) {
            if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            if (collaboration) {
                const previous = await findLegacyCollaborationJournal(
                    executionDirectory,
                    basename(layout.selected.transitionJournalsDir),
                    binding,
                    collaboration,
                    action,
                );
                if (push?.expectedOperationId && previous?.operationId !== push.expectedOperationId)
                    throw new Error("The retained push is no longer pending.");
                const prior =
                    previous &&
                    (await moveLegacyCollaborationJournal(
                        previous,
                        path,
                        binding,
                        collaboration.planId,
                        action,
                        validate,
                    ));
                if (push?.expectedOperationId && !prior) throw new Error("The retained push is no longer pending.");
                retained = prior ?? { binding, command, [journalKey]: collaboration.planId };
                if (!prior) {
                    assertManagedProjectConnection();
                    writeJsonAtomically(path, retained);
                }
            } else {
                if (command.kind === "revise-plan")
                    legacyPath = await findLegacyRevisionJournal(directory, binding, key);
                if (pull && isPull(command) && command.intent.options.planServer === undefined)
                    legacyPath = await findLegacyPullJournal(directory, binding, key, pull);
                if (legacyPath) {
                    legacyLock = openNativeFileLock(`${legacyPath}.lock`);
                    await legacyLock.lock(true);
                    const prior = await readRetainedManagedCommand<ManagedCommandReplay<Command>>(legacyPath).catch(
                        (error) => {
                            if (pull && error instanceof Error && "code" in error && error.code === "ENOENT")
                                return undefined;
                            throw error;
                        },
                    );
                    if (prior) retained = prior;
                    else legacyPath = undefined;
                }
                if (!legacyPath) {
                    assertManagedProjectConnection();
                    retained = { binding, command };
                    writeJsonAtomically(path, retained);
                }
            }
        }
        assertManagedProjectConnection();
        if (!retained) throw new Error("Managed operation journal is unavailable.");
        if (!sameProjectStoreBinding(retained.binding, binding)) throw new Error("Managed operation owner changed.");
        validate(retained.binding, retained.command);
        const matched = collaboration
            ? isCollaboration(retained.command, action) &&
              retained[journalKey] === collaboration.planId &&
              (retained.command.planId === undefined || retained.command.planId === collaboration.planId)
            : legacyPath
              ? (pull && isPull(retained.command)
                    ? pullKeyWithoutServer(retained.binding, retained.command) === key
                    : legacyRevisionKey(retained.binding, retained.command) === key) &&
                legacyPath ===
                    join(
                        directory,
                        `managed-operation-${managedOperationKey(retained.binding, retained.command, "explicit")}.json`,
                    )
              : (retained.command.kind === command.kind ||
                    (command.kind === "create-plan" && isManagedPlanCreation(retained.command))) &&
                managedOperationKey(retained.binding, retained.command, artifactRevisionSource) === key;
        if (!matched) throw new Error("Managed operation intent changed.");
        if (push?.expectedOperationId && push.expectedOperationId !== retained.command.operationId)
            throw new Error("The retained push is no longer pending.");
        if (
            retained.acknowledged &&
            (repeatableCreation ||
                artifactMutation ||
                (command.kind === "restore-history" &&
                    retained.command.kind === "restore-history" &&
                    retained.command.expectedRevision !== command.expectedRevision))
        ) {
            assertManagedProjectConnection();
            retained = { binding, command };
            writeJsonAtomically(path, retained);
        }
        const executed = retained;
        const result = await execute(executed.command).catch((error) => {
            if (
                (push || unshare || (share && executed.command.planId === share.planId)) &&
                error instanceof ProjectStorePreconditionError
            ) {
                assertManagedProjectConnection();
                completeManagedJournal(directory, path, executed.command.operationId);
            }
            if (
                error instanceof ProjectStorePreconditionError &&
                (command.kind === "restore-history" || artifactMutation || isManagedPlanCreation(command))
            ) {
                assertManagedProjectConnection();
                writeJsonAtomically(path, { ...executed, acknowledged: true });
            }
            throw error;
        });
        // The document batch's validated receipt is enough to settle its prepared source files.
        if (command.kind !== "edit-documents") assertManagedProjectConnection();
        if (collaboration || pull || unshare)
            completeManagedJournal(directory, legacyPath ?? path, executed.command.operationId);
        if ((command.kind === "restore-history" || repeatableCreation || artifactMutation) && !retained.acknowledged)
            writeJsonAtomically(path, { ...retained, acknowledged: true });
        return result;
    } finally {
        legacyLock?.close();
        lock.close();
    }
}

/** Move an acknowledged import or collaboration mutation out of the pending journal. */
export async function acknowledgeManagedMutation<Intent extends { kind: "collaboration" | "import-plans" }>(
    cwd: string,
    binding: ProjectStoreBinding,
    checkout: ProjectIdentity,
    intent: Intent,
    operationId: string,
): Promise<void> {
    const key = operationDigest(JSON.stringify({ binding, command: intent }));
    const layout = await managedOperationLayout(cwd, binding, checkout);
    const directory = join(layout.selected.transitionJournalsDir, "managed-operations");
    assertManagedProjectConnection();
    const path = join(directory, `managed-operation-${key}.json`);
    await acknowledgeManagedOperation(directory, path, binding, key, operationId, intent.kind === "collaboration");
}

async function acknowledgeManagedOperation(
    directory: string,
    path: string,
    binding: ProjectStoreBinding,
    key: string,
    operationId: string,
    missingAllowed: boolean,
): Promise<void> {
    const lock = openNativeFileLock(`${path}.lock`);
    try {
        await lock.lock(true);
        assertManagedProjectConnection();
        const pending = await readRetainedManagedCommand(path).catch((error) => {
            if (missingAllowed && error instanceof Error && "code" in error && error.code === "ENOENT")
                return undefined;
            throw error;
        });
        assertManagedProjectConnection();
        if (pending?.command.operationId !== operationId) return;
        if (!sameProjectStoreBinding(pending.binding, binding)) throw new Error("Managed operation owner changed.");
        if (managedOperationKey(pending.binding, pending.command, "explicit") !== key)
            throw new Error("Managed operation intent changed.");
        completeManagedJournal(directory, path, operationId);
    } finally {
        lock.close();
    }
}

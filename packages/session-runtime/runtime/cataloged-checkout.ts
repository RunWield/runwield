import { projects, projectGit, isSameFilesystemPath, type Project } from "@runwield/projects";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { isPlanningAgent, savedPlanningDirectory } from "../planning-checkout.ts";
import { resolveResumeAgentName } from "../session-agent-selection.ts";
import { agentRegistry } from "@runwield/agents";
import { lstat } from "node:fs/promises";

import { recordedExecutionAttemptId, type ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { confirmExecutionDelivery } from "../workflow-context-recovery.ts";
import { observeExecutionWorkflow } from "../execution-workflow-snapshot.ts";
import { readPlanAssociations } from "../plan-association.ts";
import { readSavedTranscriptSegment } from "../session-transcript-manifest.ts";
import { readPersistedPendingSegmentContinuation } from "../workflow-context-session.ts";
import { importedSessionId } from "../persistence/file-session-catalog-manifest.ts";
import type { CatalogSafeRootSessionLocator } from "../persistence/local-root-session.ts";
import type { TranscriptEntry } from "../transcript-records.ts";
import { requireStoredSessionProjectRoot } from "../persistence/file-session-storage.ts";
import type { FileSessionManifest, SessionTranscriptSegment } from "../persistence/file-session-store-types.ts";
import {
    admittedTranscriptCheckout,
    catalogedTranscriptStorageBinding,
    currentTranscriptStorageCheckout,
    isExactCheckoutPath,
    launcherTranscriptProject,
    registeredExecutionProjectRoot,
    SessionCheckoutUnavailable,
    verifiedLaunchCheckout,
} from "../persistence/session-checkout.ts";

/** The checkout that can execute the selected transcript, with its provenance. */
export interface CatalogedSessionCheckout {
    /** Verified current path used for settings and Session operations. */
    cwd: string;
    /** A live or released execution, a registered planning checkout, or history predating registration. */
    kind: "execution" | "registered" | "legacy";
}

function isExecutionSegment(segment: SessionTranscriptSegment): boolean {
    return segment.kind === "execution" || segment.kind === "semantic_repair" || segment.kind === "validation_repair";
}

function belongsToManifest(manifest: FileSessionManifest, segment: SessionTranscriptSegment): boolean {
    return segment.projectId === manifest.projectId && segment.runwieldSessionId === manifest.runwieldSessionId;
}

async function readSavedWorkflow(segment: SessionTranscriptSegment) {
    const entries = await readSavedTranscriptSegment(segment);
    const manager = SessionManager.inMemory(segment.transcriptCwd, undefined, entries);
    return {
        ...observeExecutionWorkflow(manager),
        manager,
        branch: manager.getBranch(),
        continuation: readPersistedPendingSegmentContinuation(manager),
    };
}

type CommittedExecution = NonNullable<Awaited<ReturnType<typeof readSavedWorkflow>>>;

async function recoverReleasedWorkflow(
    manifest: FileSessionManifest,
    segment: SessionTranscriptSegment,
    committed: CommittedExecution | undefined,
) {
    if (!committed?.initiallyUnassigned || !isExecutionSegment(segment)) return;
    const marker = workflowSegmentHandoffs.readRecorded(committed.continuation);
    const associations = readPlanAssociations(committed.branch).filter(
        (entry) =>
            entry.segmentId === segment.segmentId && (entry.purpose === "execution" || entry.purpose === "recovery"),
    );
    if (marker) {
        const workflow = marker.activeWorkflow;
        const worktree = marker.preparedEvidence.worktree;
        if (
            marker.kind === segment.kind &&
            marker.session.runwieldSessionId === manifest.runwieldSessionId &&
            worktree.kind === "attempt" &&
            worktree.id === workflow.worktreeId &&
            (!workflow.worktreeBranch || worktree.branch === workflow.worktreeBranch) &&
            workflow.executionCwd &&
            (await isSameFilesystemPath(workflow.executionCwd, segment.transcriptCwd)) &&
            associations.every(
                (entry) =>
                    entry.planId === marker.plan.planId &&
                    entry.planName === workflow.planName &&
                    (!entry.reviewAttemptId || entry.reviewAttemptId === recordedExecutionAttemptId(workflow)),
            )
        )
            return { ...workflow, triageMeta: { ...workflow.triageMeta, planId: marker.plan.planId } };
        return;
    }

    // Old repair segments could inherit the execution from their predecessor.
    // Require the exact successor Plan association and both cataloged parent links.
    const parent = manifest.segments.find((entry) => entry.segmentId === segment.lineageParentSegmentId);
    if (
        segment.kind !== "semantic_repair" ||
        !parent ||
        !belongsToManifest(manifest, parent) ||
        parent.piSessionId !== segment.lineageParentPiSessionId ||
        parent.ordinal >= segment.ordinal ||
        (parent.lineageGroupKey ?? parent.segmentId) !== segment.lineageGroupKey ||
        !associations.length
    )
        return;
    const predecessor = await readSavedWorkflow(parent).catch(() => undefined);
    if (!predecessor) return;
    const workflow = predecessor.snapshot?.workflow;
    const attemptId = recordedExecutionAttemptId(workflow);
    const planId = associations[0].planId;
    if (
        !workflow?.executionCwd ||
        !(await isSameFilesystemPath(workflow.executionCwd, segment.transcriptCwd)) ||
        !attemptId ||
        !workflow.worktreeId ||
        (workflow.triageMeta?.planId && workflow.triageMeta.planId !== planId) ||
        associations.some(
            (entry) =>
                entry.planId !== planId ||
                entry.planName !== workflow.planName ||
                (entry.reviewAttemptId && entry.reviewAttemptId !== attemptId),
        )
    )
        return;
    return { ...workflow, triageMeta: { ...workflow.triageMeta, planId } };
}

function recoverReleasedPlanId(
    segmentId: string,
    workflow: ActiveExecutionWorkflow,
    committed: CommittedExecution | undefined,
): string | undefined {
    const saved = committed?.snapshot?.workflow ?? committed?.retiredWorkflow;
    const attemptId = recordedExecutionAttemptId(workflow);
    if (
        !committed ||
        !attemptId ||
        !workflow.worktreeId ||
        workflow.executionMode === "non_git_in_place" ||
        workflow.nonGitInPlace ||
        workflow.inPlaceAttemptId ||
        !saved ||
        saved.worktreeId !== workflow.worktreeId ||
        recordedExecutionAttemptId(saved) !== attemptId ||
        saved.executionCwd !== workflow.executionCwd ||
        saved.planName !== workflow.planName ||
        saved.worktreeBranch !== workflow.worktreeBranch
    )
        return;

    const associations = readPlanAssociations(committed.branch).filter(
        (entry) =>
            entry.segmentId === segmentId &&
            entry.purpose === "execution" &&
            (!entry.reviewAttemptId || entry.reviewAttemptId === attemptId),
    );
    const ids = new Set(associations.map((entry) => entry.planId));
    if (
        ids.size !== 1 ||
        (saved.planName && associations.some((entry) => entry.planName && entry.planName !== saved.planName))
    )
        return;
    const planId = associations[0].planId;
    if (!saved.triageMeta?.planId || saved.triageMeta.planId === planId) return planId;
}

function executionProjectRoot(baseDir: string, manifest: FileSessionManifest, binding: Project | undefined): string {
    const origin = manifest.segments[0];
    const original = origin && catalogedTranscriptStorageBinding(origin.projectId, origin.transcriptPath);
    const selected = binding ?? original;
    if (!selected) return requireStoredSessionProjectRoot(baseDir, manifest.projectId);
    const current = registeredExecutionProjectRoot(selected);
    if (!current) throw new Error("The Session checkout no longer belongs to this Project.");
    return current;
}

async function isMissingCheckout(cwd: string) {
    try {
        await lstat(cwd);
        return false;
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        return true;
    }
}

async function publishedExecutionRoot(
    manifest: FileSessionManifest,
    segment: SessionTranscriptSegment,
    projectRoot: string,
    transcriptBinding: Project | undefined,
    workflow: ActiveExecutionWorkflow | null | undefined,
    committed?: CommittedExecution,
): Promise<string | undefined> {
    if (!(await isMissingCheckout(workflow?.executionCwd ?? segment.transcriptCwd))) return;
    if (workflow?.triageMeta?.planId) {
        if (await confirmExecutionDelivery(projectRoot, manifest.projectId, workflow)) return projectRoot;
        return;
    }

    // Cleanup prunes the worktree registry. Bind the saved attempt to its committed Plan association,
    // then require the retained receipt for that exact attempt to prove current delivery.
    if (!transcriptBinding) return;
    const owner = projects.inspect(projectRoot);
    if (owner?.id !== transcriptBinding.id) return;
    const recorded = committed ?? (await readSavedWorkflow(segment));
    const planId = workflow && recoverReleasedPlanId(segment.segmentId, workflow, recorded);
    const identified = workflow
        ? planId && { ...workflow, triageMeta: { ...workflow.triageMeta, planId } }
        : await recoverReleasedWorkflow(manifest, segment, recorded);
    if (!identified) return;
    if (await confirmExecutionDelivery(projectRoot, owner.id, identified)) return projectRoot;
}

/** Use a settled publication only when its original checkout is absent and the exact attempt still verifies. */
export async function releasedSessionProjectRoot(
    baseDir: string,
    manifest: FileSessionManifest,
    segment: SessionTranscriptSegment,
): Promise<string | undefined> {
    if (!belongsToManifest(manifest, segment)) return;
    const committed = await readSavedWorkflow(segment);
    if (committed.releasedByAgentSwitch) return;
    const current = committed.snapshot?.workflow;
    const retired = committed.retiredWorkflow;
    const workflow = current?.executionCwd
        ? current
        : isExecutionSegment(segment) &&
            retired?.executionCwd &&
            (retired.executionCwd === segment.transcriptCwd ||
                (await isSameFilesystemPath(retired.executionCwd, segment.transcriptCwd)))
          ? retired
          : undefined;
    if (!workflow && !isExecutionSegment(segment)) return;
    const binding = catalogedTranscriptStorageBinding(manifest.projectId, segment.transcriptPath);
    return await publishedExecutionRoot(
        manifest,
        segment,
        executionProjectRoot(baseDir, manifest, binding),
        binding,
        workflow,
        committed,
    );
}

async function matchesRecordedExecution(
    projectRoot: string,
    cwd: string,
    workflow: ActiveExecutionWorkflow | null | undefined,
): Promise<boolean> {
    if (!workflow?.worktreeId) return true;
    const planId = workflow.triageMeta?.planId;
    const project = projects.inspect(projectRoot);
    if (!planId || !project) return false;
    const attempt = await projectGit.worktree(project, planId);
    return Boolean(
        attempt &&
        attempt.id === workflow.worktreeId &&
        (!workflow.worktreeBranch || attempt.branch === workflow.worktreeBranch) &&
        (await isSameFilesystemPath(attempt.path, cwd)),
    );
}

async function verifiedExecutionDirectory(
    projectRoot: string,
    projectId: string,
    cwd: string,
    workflow: ActiveExecutionWorkflow | null | undefined,
) {
    try {
        return (
            isExactCheckoutPath(cwd) &&
            matchesProject(cwd, projectRoot, projectId) &&
            (await matchesRecordedExecution(projectRoot, cwd, workflow))
        );
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
        return false;
    }
}

async function resumePlanningDirectory(
    project: Project,
    sessionId: string,
    manager: SessionManager,
    checkoutOwnerId?: string,
) {
    const agent = await resolveResumeAgentName(manager);
    if (isPlanningAgent(agent) || agent === agentRegistry.ids.primary.SLICER)
        return await savedPlanningDirectory(project, sessionId, manager, checkoutOwnerId);
}

/** Resolve the first transcript before cataloging. Inspection and continuation do not create a Session. */
export async function uncatalogedTranscriptDirectory(
    locator: CatalogSafeRootSessionLocator,
    entries: TranscriptEntry[],
) {
    const { cwd: launcherCwd, sessionPath: transcriptPath, piSessionId, headerCwd } = locator;
    const project = launcherTranscriptProject(launcherCwd, transcriptPath);
    if (!project) return undefined;
    const manager = SessionManager.inMemory(headerCwd, undefined, entries);
    const active = observeExecutionWorkflow(manager).snapshot?.workflow;
    const cwd = active?.executionCwd;
    if (!cwd) {
        return (
            (await resumePlanningDirectory(project, piSessionId, manager, importedSessionId(transcriptPath))) ??
            verifiedLaunchCheckout(piSessionId, { projectId: project.id, transcriptPath }, headerCwd)
        );
    }
    try {
        if (await verifiedExecutionDirectory(project.root, project.id, cwd, active)) return cwd;
        if ((await isMissingCheckout(cwd)) && (await confirmExecutionDelivery(project.root, project.id, active)))
            return project.root;
    } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new SessionCheckoutUnavailable(piSessionId, cwd, error);
    }
    throw new SessionCheckoutUnavailable(piSessionId, cwd);
}

async function resolveExecutionCheckout(
    baseDir: string,
    manifest: FileSessionManifest,
    segment: SessionTranscriptSegment,
    binding: Project | undefined,
    active: ActiveExecutionWorkflow | null | undefined,
    committed?: CommittedExecution,
): Promise<CatalogedSessionCheckout | null> {
    try {
        const projectRoot = executionProjectRoot(baseDir, manifest, binding);
        const cwd = active?.executionCwd ?? segment.transcriptCwd;
        if (await verifiedExecutionDirectory(projectRoot, manifest.projectId, cwd, active))
            return { cwd, kind: "execution" };
        const release = await publishedExecutionRoot(manifest, segment, projectRoot, binding, active, committed);
        return release ? { cwd: release, kind: "execution" } : null;
    } catch {
        // Failed checkout verification provides no authority for another checkout.
        return null;
    }
}

/** Check a running execution against its own current execution selection. */
export async function liveExecutionCheckout(
    baseDir: string,
    manifest: FileSessionManifest,
    segment: SessionTranscriptSegment | undefined,
    active: ActiveExecutionWorkflow | null,
) {
    if (!active || !segment || !belongsToManifest(manifest, segment)) return undefined;
    if (!active.executionCwd && !isExecutionSegment(segment)) return undefined;
    const binding = catalogedTranscriptStorageBinding(manifest.projectId, segment.transcriptPath);
    return await resolveExecutionCheckout(baseDir, manifest, segment, binding, active);
}

/** Resolve the saved checkout shared by resume, startup, and dormant commands. */
export async function catalogedTranscriptCheckout(
    launcherCwd: string,
    baseDir: string,
    manifest: FileSessionManifest,
    segment: SessionTranscriptSegment,
    options?: { independentOperation?: boolean; selectedSessionId?: string },
): Promise<CatalogedSessionCheckout> {
    const sessionId = options?.selectedSessionId ?? manifest.runwieldSessionId;
    if (!belongsToManifest(manifest, segment))
        throw new Error("The saved segment does not belong to the selected Session.");
    const binding = catalogedTranscriptStorageBinding(manifest.projectId, segment.transcriptPath);
    const observed = await readSavedWorkflow(segment);
    const active = observed.snapshot?.workflow;
    const executionSegment = isExecutionSegment(segment);
    const detached = !active && (observed.releasedByAgentSwitch || observed.clearsExecution);
    if (executionSegment && detached && !observed.releasedByAgentSwitch) {
        // Older clears did not record why the workflow ended. Only publication proof can select its landing checkout.
        const released = await releasedSessionProjectRoot(baseDir, manifest, segment);
        if (released) return { cwd: released, kind: "execution" };
    }
    if (active?.executionCwd || (executionSegment && !detached)) {
        const execution = await resolveExecutionCheckout(baseDir, manifest, segment, binding, active, observed);
        if (!execution) throw new SessionCheckoutUnavailable(sessionId, active?.executionCwd ?? segment.transcriptCwd);
        return execution;
    }
    if (!options?.independentOperation || executionSegment) {
        if (!options?.independentOperation && binding) {
            const cwd = await resumePlanningDirectory(binding, sessionId, observed.manager, manifest.runwieldSessionId);
            if (cwd) return { cwd, kind: "registered" };
        }
        return {
            cwd: verifiedLaunchCheckout(sessionId, manifest.segments[0], manifest.transcriptCwd),
            kind: binding ? "registered" : "legacy",
        };
    }
    const admitted = admittedTranscriptCheckout(launcherCwd, sessionId, segment.transcriptPath, segment.transcriptCwd);
    if (admitted === null) throw new SessionCheckoutUnavailable(sessionId, segment.transcriptCwd);
    if (admitted) return { cwd: admitted, kind: "registered" };
    if (binding) {
        const current = currentTranscriptStorageCheckout(binding);
        if (!current) throw new SessionCheckoutUnavailable(sessionId, segment.transcriptCwd);
        if (current.historicalRoots.includes(segment.transcriptCwd)) return { cwd: current.cwd, kind: "registered" };
        if (matchesProject(segment.transcriptCwd, current.cwd, manifest.projectId)) {
            return { cwd: segment.transcriptCwd, kind: "registered" };
        }
        throw new SessionCheckoutUnavailable(sessionId, segment.transcriptCwd);
    }
    const projectRoot = requireStoredSessionProjectRoot(baseDir, manifest.projectId);
    const cwd = segment.transcriptCwd;
    if (cwd === projectRoot || matchesProject(cwd, projectRoot, manifest.projectId)) return { cwd, kind: "legacy" };
    throw new SessionCheckoutUnavailable(sessionId, cwd);
}

function matchesProject(cwd: string, root: string, id: string) {
    try {
        return projects.inspect(cwd)?.id === id && projects.inspect(root)?.id === id;
    } catch {
        return false;
    }
}

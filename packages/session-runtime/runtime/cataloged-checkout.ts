import { projects, type ProjectSessionStorageBinding } from "@runwield/projects";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { lstat, realpath } from "node:fs/promises";
import { isSameFilesystemPath, readAttachedCheckoutWorktree } from "@runwield/project-runtime/retained-worktrees";
import { recordedExecutionAttemptId, type ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { confirmExecutionDelivery } from "../workflow-context-recovery.ts";
import { observeExecutionWorkflow } from "../execution-workflow-snapshot.ts";
import { readPlanAssociations } from "../plan-association.ts";
import { readVerifiedCurrentTranscript, readVerifiedSealedTranscript } from "../session-transcript-manifest.ts";
import { readPersistedPendingSegmentContinuation } from "../workflow-context-session.ts";
import type { CommittedTranscriptEvidence } from "../persistence/transcript-evidence.ts";
import { requireStoredSessionProjectRoot } from "../persistence/file-session-storage.ts";
import type { FileSessionManifest, SessionTranscriptSegment } from "../persistence/file-session-store-types.ts";
import {
    admittedTranscriptCheckout,
    catalogedTranscriptStorageBinding,
    currentTranscriptStorageCheckout,
    registeredExecutionProjectRoot,
} from "../persistence/session-checkout.ts";

/** The checkout that can execute the selected transcript, with its provenance. */
export interface CatalogedSessionCheckout {
    /** Verified current path used for settings and Session operations. */
    cwd: string;
    /** A live or released execution, a registered planning checkout, or history predating registration. */
    kind: "execution" | "registered" | "legacy";
}

function isExecutionSegment(segment: SessionTranscriptSegment): boolean {
    return segment.kind === "execution" || segment.kind === "semantic_repair";
}

function belongsToManifest(manifest: FileSessionManifest, segment: SessionTranscriptSegment): boolean {
    return segment.projectId === manifest.projectId && segment.runwieldSessionId === manifest.runwieldSessionId;
}

async function readCommittedWorkflow(
    manifest: FileSessionManifest,
    segment: SessionTranscriptSegment,
    captured?: CommittedTranscriptEvidence,
) {
    const generation = manifest.generation;
    if (generation?.currentSegmentId !== segment.segmentId) return undefined;
    const evidence = captured ?? (await readVerifiedCurrentTranscript(segment, generation));
    if (
        evidence.byteLength !== generation.byteLength ||
        evidence.digestHex !== generation.digestHex ||
        evidence.terminalEntryId !== generation.terminalEntryId
    )
        throw new Error("The Session's committed checkout is unavailable.");
    return observeCommittedWorkflow(segment, evidence);
}

/** Read the saved attempt even when the in-memory owner has been released. */
export async function readCommittedExecutionWorkflow(manifest: FileSessionManifest, segment: SessionTranscriptSegment) {
    if (!belongsToManifest(manifest, segment)) return;
    return (await readCommittedWorkflow(manifest, segment))?.snapshot?.workflow;
}

function observeCommittedWorkflow(segment: SessionTranscriptSegment, { entries }: CommittedTranscriptEvidence) {
    const header = entries[0];
    if (header?.type !== "session" || header.id !== segment.piSessionId || header.cwd !== segment.transcriptCwd) {
        throw new Error("The Session's committed checkout is unavailable.");
    }
    const manager = SessionManager.inMemory(header.cwd, undefined, entries);
    return {
        ...observeExecutionWorkflow(manager),
        branch: manager.getBranch(),
        continuation: readPersistedPendingSegmentContinuation(manager),
    };
}

type CommittedExecution = NonNullable<Awaited<ReturnType<typeof readCommittedWorkflow>>>;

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
            worktree.id === recordedExecutionAttemptId(workflow) &&
            (!workflow.worktreeBranch || worktree.branch === workflow.worktreeBranch) &&
            workflow.executionCwd &&
            (await isSameFilesystemPath(workflow.executionCwd, segment.transcriptCwd)) &&
            associations.every(
                (entry) =>
                    entry.planId === marker.plan.planId &&
                    entry.planName === workflow.planName &&
                    (!entry.reviewAttemptId || entry.reviewAttemptId === worktree.id),
            )
        )
            return { ...workflow, triageMeta: { ...workflow.triageMeta, planId: marker.plan.planId } };
        return;
    }

    // Old repair segments could inherit the execution from their sealed predecessor.
    // Require the exact successor Plan association and both cataloged parent links.
    const parent = manifest.segments.find((entry) => entry.segmentId === segment.lineageParentSegmentId);
    if (
        segment.kind !== "semantic_repair" ||
        !parent ||
        !belongsToManifest(manifest, parent) ||
        parent.piSessionId !== segment.lineageParentPiSessionId ||
        parent.ordinal + 1 !== segment.ordinal ||
        (parent.lineageGroupKey ?? parent.segmentId) !== segment.lineageGroupKey ||
        !associations.length
    )
        return;
    const sealed = await readVerifiedSealedTranscript(parent).catch(() => undefined);
    if (!sealed) return;
    const predecessor = observeCommittedWorkflow(parent, sealed);
    const workflow = predecessor.snapshot?.workflow;
    const attemptId = recordedExecutionAttemptId(workflow);
    const planId = associations[0].planId;
    if (
        !workflow?.executionCwd ||
        !(await isSameFilesystemPath(workflow.executionCwd, segment.transcriptCwd)) ||
        !attemptId ||
        attemptId !== workflow.worktreeId ||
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
    const attemptId = workflow.worktreeId;
    if (
        !committed ||
        !attemptId ||
        recordedExecutionAttemptId(workflow) !== attemptId ||
        workflow.executionMode === "non_git_in_place" ||
        workflow.nonGitInPlace ||
        workflow.inPlaceAttemptId ||
        !saved ||
        saved.worktreeId !== attemptId ||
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

function executionProjectRoot(
    baseDir: string,
    manifest: FileSessionManifest,
    binding: ProjectSessionStorageBinding | undefined,
): string {
    const origin = manifest.segments[0];
    const original = origin && catalogedTranscriptStorageBinding(origin.projectId, origin.transcriptPath);
    const selected = binding ?? original;
    if (!selected) return requireStoredSessionProjectRoot(baseDir, manifest.projectId);
    const current = registeredExecutionProjectRoot(selected);
    if (!current) throw new Error("The Session checkout no longer belongs to this Project.");
    return current;
}

async function publishedExecutionRoot(
    manifest: FileSessionManifest,
    segment: SessionTranscriptSegment,
    projectRoot: string,
    transcriptBinding: ProjectSessionStorageBinding | undefined,
    workflow: ActiveExecutionWorkflow | null | undefined,
    committed?: CommittedExecution,
): Promise<string | undefined> {
    const executionCwd = workflow?.executionCwd ?? segment.transcriptCwd;
    try {
        await lstat(executionCwd);
        return;
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    if (workflow?.triageMeta?.planId) {
        if (await confirmExecutionDelivery(projectRoot, manifest.projectId, workflow)) return projectRoot;
        return;
    }

    // Cleanup prunes the worktree registry. Bind the saved attempt to its committed Plan association,
    // then require the retained receipt for that exact attempt to prove current delivery.
    if (!transcriptBinding) return;
    const owner = projects.checkout.inspect(projectRoot);
    if (
        owner.kind !== "existing" ||
        owner.identity.projectId !== transcriptBinding.projectId ||
        owner.identity.repositoryId !== transcriptBinding.repositoryId
    )
        return;
    const recorded = committed ?? (await readCommittedWorkflow(manifest, segment));
    const planId = workflow && recoverReleasedPlanId(segment.segmentId, workflow, recorded);
    const identified = workflow
        ? planId && { ...workflow, triageMeta: { ...workflow.triageMeta, planId } }
        : await recoverReleasedWorkflow(manifest, segment, recorded);
    if (!identified) return;
    if (await confirmExecutionDelivery(projectRoot, owner.identity.projectId, identified, owner.identity))
        return projectRoot;
}

/** Use a settled publication only when its original checkout is absent and the exact attempt still verifies. */
export async function releasedSessionProjectRoot(
    baseDir: string,
    manifest: FileSessionManifest,
    segment: SessionTranscriptSegment,
    captured?: CommittedTranscriptEvidence,
): Promise<string | undefined> {
    if (!belongsToManifest(manifest, segment)) return;
    const committed = await readCommittedWorkflow(manifest, segment, captured);
    const current = committed?.snapshot?.workflow;
    const retired = committed?.retiredWorkflow;
    const workflow = current?.executionCwd
        ? current
        : isExecutionSegment(segment) &&
            retired?.executionCwd &&
            (await isSameFilesystemPath(retired.executionCwd, segment.transcriptCwd))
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
    const attempt = await readAttachedCheckoutWorktree(projectRoot, workflow.worktreeId);
    return Boolean(
        attempt &&
        (!planId || attempt.planId === planId) &&
        (!workflow.planName || attempt.planName === workflow.planName) &&
        (!workflow.worktreeBranch || attempt.branch === workflow.worktreeBranch) &&
        attempt.path === (await realpath(cwd)),
    );
}

async function resolveExecutionCheckout(
    baseDir: string,
    manifest: FileSessionManifest,
    segment: SessionTranscriptSegment,
    binding: ProjectSessionStorageBinding | undefined,
    active: ActiveExecutionWorkflow | null | undefined,
    retired: ActiveExecutionWorkflow | undefined,
    committed?: CommittedExecution,
): Promise<CatalogedSessionCheckout | null> {
    try {
        const projectRoot = executionProjectRoot(baseDir, manifest, binding);
        const originalCwd = active?.executionCwd || segment.transcriptCwd;
        const workflow =
            active ??
            (retired?.executionCwd && (await isSameFilesystemPath(retired.executionCwd, originalCwd))
                ? retired
                : undefined);
        const originalBinding = binding?.root === originalCwd ? binding : undefined;
        const cwd = originalBinding ? projects.storage.currentCheckout(originalBinding) : originalCwd;
        if (
            cwd &&
            projects.checkout.matchesProject(cwd, projectRoot, manifest.projectId) &&
            (await matchesRecordedExecution(projectRoot, cwd, workflow))
        ) {
            return { cwd, kind: "execution" };
        }
        const release = await publishedExecutionRoot(manifest, segment, projectRoot, binding, workflow, committed);
        return release ? { cwd: release, kind: "execution" } : null;
    } catch {
        // Failed checkout verification provides no authority for another checkout.
        return null;
    }
}

/** Check a live writer against its own current execution selection. */
export async function liveExecutionCheckout(
    baseDir: string,
    manifest: FileSessionManifest,
    segment: SessionTranscriptSegment | undefined,
    active: ActiveExecutionWorkflow | null,
    retired: ActiveExecutionWorkflow | undefined,
) {
    if (!segment || !belongsToManifest(manifest, segment)) return undefined;
    if (!active?.executionCwd && !isExecutionSegment(segment)) return undefined;
    const binding = catalogedTranscriptStorageBinding(manifest.projectId, segment.transcriptPath);
    return await resolveExecutionCheckout(baseDir, manifest, segment, binding, active, retired);
}

/** Resolve the commit-backed checkout shared by resume, startup, and dormant commands. */
export async function catalogedTranscriptCheckout(
    launcherCwd: string,
    baseDir: string,
    manifest: FileSessionManifest,
    segment: SessionTranscriptSegment,
): Promise<CatalogedSessionCheckout | null> {
    if (!belongsToManifest(manifest, segment)) return null;
    const binding = catalogedTranscriptStorageBinding(manifest.projectId, segment.transcriptPath);
    const observed = await readCommittedWorkflow(manifest, segment);
    const active = observed?.snapshot?.workflow;
    if (active?.executionCwd || isExecutionSegment(segment)) {
        return await resolveExecutionCheckout(
            baseDir,
            manifest,
            segment,
            binding,
            active,
            observed?.retiredWorkflow,
            observed,
        );
    }
    const admitted = admittedTranscriptCheckout(launcherCwd, segment.transcriptPath, segment.transcriptCwd);
    if (admitted === null) return null;
    if (admitted) return { cwd: admitted, kind: "registered" };
    if (binding) {
        const current = currentTranscriptStorageCheckout(binding);
        if (!current) return null;
        if (current.historicalRoots.includes(segment.transcriptCwd)) return { cwd: current.cwd, kind: "registered" };
        if (projects.checkout.matchesProject(segment.transcriptCwd, current.cwd, manifest.projectId)) {
            return { cwd: segment.transcriptCwd, kind: "registered" };
        }
        return null;
    }
    const projectRoot = requireStoredSessionProjectRoot(baseDir, manifest.projectId);
    const cwd = segment.transcriptCwd;
    return cwd === projectRoot || projects.checkout.matchesProject(cwd, projectRoot, manifest.projectId)
        ? { cwd, kind: "legacy" }
        : null;
}

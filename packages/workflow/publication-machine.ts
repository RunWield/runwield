import type { ExecutionPublicationPolicy } from "@runwield/plan-storage-format";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { publishedWorkRecordFailed, readPublishedDeliverySources } from "@runwield/plans/published-sources";
/**
 * The worktree registry entry is the only mutable publication authority. Plan
 * front matter remains validation truth, and Git refs and commits prove each
 * transition.
 */
import { mkdtemp, realpath, rm as fsRm, stat as fsStat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    publicationCopiesForCheckout,
    retainedPublicationCopiesForCheckout,
    samePackagePublicationReference,
} from "@runwield/plans/publication-copies";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { captureForegroundProcess } from "@runwield/resources/process";
import { inspectCommitAtRef, inspectLocalBranch, inspectRemoteBranch } from "@runwield/project-runtime/publication-git";
import { resolvePublicationUpstream as resolveRemoteTarget } from "@runwield/project-runtime/git-upstream";
import { SYSTEM_WORK_RECORD_MNEMOTECA_PORT, type WorkRecordMnemotecaPort } from "@runwield/plans/work-record-mnemoteca";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { enterProjectRuntime, resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { resolveProjectRoot } from "@runwield/project-runtime/checkout";
import {
    existingPublicationSavedFiles,
    readPublicationRegistryEntry,
    prunePublicationRegistryEntry,
    updatePublication,
} from "@runwield/project-runtime/publication-registry";
import { executionWorktreePathExists, openHostCheckoutWorktrees } from "@runwield/project-runtime/retained-worktrees";

import { preparePublishedDeliveryEvidence } from "./delivery-evidence.ts";
import { assertHostValidationLive, type VerifiedHostValidationResult } from "./host-contract.ts";
import { workflowMetrics, type JournalResult } from "./metrics.ts";

import {
    advancePublicationAttempt,
    assertPublicationAttempt,
    createPublicationAttempt,
    type PublicationAttempt,
    type PublicationFailureInput,
    type PublicationPhase,
    publicationPhaseAtLeast,
    type PublicationPhaseEvidence,
    recordPublicationFailure,
} from "./publication-attempt.ts";

type GitResult = { code: number; stdout: string; stderr: string };

async function git(cwd: string, args: string[]): Promise<GitResult> {
    const output = await captureForegroundProcess("git", { cwd, args });
    const decoder = new TextDecoder();
    return {
        code: output.code,
        stdout: decoder.decode(output.stdout).trim(),
        stderr: decoder.decode(output.stderr).trim(),
    };
}

async function gitAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
    return (await git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant])).code === 0;
}

async function artifactEvidence(attempt: PublicationAttempt): Promise<PublicationPhaseEvidence | null> {
    const head = await git(attempt.executionCwd, ["rev-parse", `refs/heads/${attempt.executionBranch}`]);
    if (attempt.packageInput)
        return head.code === 0
            ? await publicationCopiesForCheckout(attempt.executionCwd).verifyCandidate(attempt, head.stdout)
            : null;
    if (head.code !== 0 || !head.stdout || head.stdout === attempt.validatedCommit) return null;
    if (!(await gitAncestor(attempt.executionCwd, attempt.validatedCommit, head.stdout))) return null;
    const count = await git(attempt.executionCwd, [
        "rev-list",
        "--count",
        `${attempt.validatedCommit}..${head.stdout}`,
    ]);
    if (count.code !== 0 || count.stdout !== "1") return null;
    const message = await git(attempt.executionCwd, ["show", "-s", "--format=%B", head.stdout]);
    if (message.code !== 0) return null;
    const attemptMarker = `RunWield-Publication-Attempt: ${attempt.attemptId}`;
    if (!message.stdout.split("\n").includes(attemptMarker)) return null;
    const planPaths = message.stdout.split("\n").flatMap((line) => {
        const prefix = "RunWield-Publication-Plan-Path: ";
        return line.startsWith(prefix) && line.slice(prefix.length).trim() ? [line.slice(prefix.length).trim()] : [];
    });
    if (planPaths.length === 0) return null;
    return { artifactCommit: head.stdout, planPaths: [...new Set(planPaths)] };
}

async function integratedEvidence(
    projectRoot: string,
    attempt: PublicationAttempt,
): Promise<PublicationPhaseEvidence | null> {
    if (attempt.packageInput && !(await resolveRemoteTarget(projectRoot, attempt.targetBranch))) {
        const target = await git(projectRoot, ["rev-parse", `refs/heads/${attempt.targetBranch}`]);
        if (
            target.code === 0 &&
            (await publicationCopiesForCheckout(projectRoot).verifyTarget(projectRoot, attempt, target.stdout)) &&
            (await gitAncestor(projectRoot, attempt.targetHeadAtSeal, target.stdout))
        )
            return { targetBaseCommit: attempt.targetHeadAtSeal, integrationCommit: target.stdout };
        return null;
    }
    const stat = await fsStat(attempt.publicationRoot).catch(() => null);
    if (!stat?.isDirectory()) return null;
    if ((await git(attempt.publicationRoot, ["rev-parse", "--verify", "MERGE_HEAD"])).code === 0) return null;
    const head = await git(attempt.publicationRoot, ["rev-parse", "HEAD"]);
    if (head.code !== 0 || !head.stdout) return null;
    if (
        !(await gitAncestor(
            attempt.publicationRoot,
            attempt.artifactCommit || (attempt.packageInput ? attempt.validatedCommit : ""),
            head.stdout,
        ))
    )
        return null;
    if (
        attempt.deliveryMetadataVersion &&
        !(await retainedPublicationCopiesForCheckout(attempt.publicationRoot).isFinalized(
            head.stdout,
            attempt.planName,
            attempt.planId,
            attempt.artifactCommit,
            attempt.planPaths,
            attempt.targetBranch,
        ))
    )
        return null;
    if (
        attempt.packageInput &&
        !(await publicationCopiesForCheckout(projectRoot).verifyTarget(attempt.publicationRoot, attempt, head.stdout))
    )
        return null;
    const merges = await git(attempt.publicationRoot, ["rev-list", "--merges", "--first-parent", "HEAD"]);
    let assembledTargetBase: string | null = null;
    for (const merge of merges.stdout.split("\n").filter(Boolean)) {
        const parents = await git(attempt.publicationRoot, ["rev-parse", `${merge}^1`, `${merge}^2`]);
        if (parents.code !== 0) continue;
        const [firstParent, secondParent] = parents.stdout.split("\n");
        if (!firstParent || !secondParent) continue;
        if (
            secondParent === attempt.artifactCommit ||
            (await gitAncestor(
                attempt.publicationRoot,
                attempt.artifactCommit || (attempt.packageInput ? attempt.validatedCommit : ""),
                secondParent,
            ))
        ) {
            assembledTargetBase = firstParent;
            break;
        }
    }
    if (!assembledTargetBase) return null;

    const remote = await resolveRemoteTarget(projectRoot, attempt.targetBranch);
    if (!remote) {
        return { targetBaseCommit: assembledTargetBase, integrationCommit: head.stdout };
    }
    const remoteHeadResult = await git(attempt.publicationRoot, [
        "ls-remote",
        "--heads",
        remote.url,
        `refs/heads/${remote.branch}`,
    ]);
    if (remoteHeadResult.code !== 0) return null;
    const remoteHead = remoteHeadResult.stdout.split(/\s+/)[0] || "";
    if (!remoteHead) {
        return { targetBaseCommit: assembledTargetBase, integrationCommit: head.stdout };
    }
    if (remoteHead === head.stdout) {
        const trackedRemote = await git(attempt.publicationRoot, [
            "rev-parse",
            `refs/remotes/publication/${remote.branch}`,
        ]);
        if (
            trackedRemote.code === 0 &&
            trackedRemote.stdout &&
            trackedRemote.stdout !== head.stdout &&
            (await gitAncestor(attempt.publicationRoot, trackedRemote.stdout, head.stdout))
        ) {
            return { targetBaseCommit: trackedRemote.stdout, integrationCommit: head.stdout };
        }
        return { targetBaseCommit: assembledTargetBase, integrationCommit: head.stdout };
    }
    if (!(await gitAncestor(attempt.publicationRoot, remoteHead, head.stdout))) return null;
    return { targetBaseCommit: remoteHead, integrationCommit: head.stdout };
}

type PublicationEvidenceObservation =
    | { kind: "confirmed"; evidence: PublicationPhaseEvidence }
    | { kind: "unproven" }
    | { kind: "unavailable"; reason: string };

async function observePublishedEvidence(
    projectRoot: string,
    attempt: PublicationAttempt,
): Promise<PublicationEvidenceObservation> {
    const integrationCommit = attempt.integrationCommit;
    const targetBaseCommit = attempt.targetBaseCommit;
    if (!integrationCommit || !targetBaseCommit) return { kind: "unproven" };
    let remote;
    if (attempt.publicationMode === "remote") {
        // Once published, changed branch configuration must not change which
        // upstream supplies the proof, or silently fall back to local history.
        const unavailable = {
            kind: "unavailable",
            reason: "The recorded publication upstream is unavailable.",
        } as const;
        if (!attempt.upstreamRemote || !attempt.upstreamBranch) return unavailable;
        const url = await git(projectRoot, ["remote", "get-url", attempt.upstreamRemote]);
        if (url.code !== 0 || !url.stdout) return unavailable;
        remote = { remote: attempt.upstreamRemote, branch: attempt.upstreamBranch, url: url.stdout };
    } else {
        remote =
            attempt.publicationMode === "local" ? null : await resolveRemoteTarget(projectRoot, attempt.targetBranch);
    }
    if (!remote) {
        const target = `refs/heads/${attempt.targetBranch}`;
        const ancestry = await inspectCommitAtRef(projectRoot, target, integrationCommit);
        if (ancestry.kind === "unavailable") return ancestry;
        if (ancestry.kind !== "contained") return { kind: "unproven" };
        if (
            attempt.deliveryMetadataVersion &&
            !(await retainedPublicationCopiesForCheckout(projectRoot).isFinalized(
                integrationCommit,
                attempt.planName,
                attempt.planId,
                attempt.artifactCommit,
                attempt.planPaths,
                attempt.targetBranch,
            ))
        )
            return { kind: "unproven" };
        if (
            attempt.packageInput &&
            !(await publicationCopiesForCheckout(projectRoot).verifyTarget(projectRoot, attempt, integrationCommit))
        )
            return { kind: "unproven" };
        return {
            kind: "confirmed",
            evidence: {
                targetBaseCommit,
                integrationCommit,
                publicationMode: "local",
                publishedCommit: integrationCommit,
            },
        };
    }
    const head = await inspectRemoteBranch(projectRoot, remote.url, remote.branch);
    if (head.kind === "unavailable") return head;
    if (head.kind === "absent") return { kind: "unproven" };
    if (head.commit !== integrationCommit || attempt.deliveryMetadataVersion || attempt.packageInput) {
        // The publication clone may already have been cleaned up. Fetch into an
        // independent bare repository, never the user's checkout or its refs.
        const inspectionRoot = await mkdtemp(join(tmpdir(), "runwield-publication-proof-"));
        try {
            if ((await git(projectRoot, ["init", "--bare", inspectionRoot])).code !== 0)
                return { kind: "unavailable", reason: "Git could not open an isolated publication inspection." };
            const fetched = await git(projectRoot, [
                "--git-dir",
                inspectionRoot,
                "fetch",
                "--no-auto-maintenance",
                "--no-tags",
                "--",
                remote.url,
                `refs/heads/${remote.branch}`,
            ]);
            if (fetched.code !== 0)
                return { kind: "unavailable", reason: "Git could not fetch the recorded publication target." };
            const ancestry = await inspectCommitAtRef(inspectionRoot, "FETCH_HEAD", integrationCommit);
            if (ancestry.kind === "unavailable") return ancestry;
            if (ancestry.kind !== "contained") return { kind: "unproven" };
            if (
                attempt.packageInput &&
                !(await publicationCopiesForCheckout(projectRoot).verifyTarget(
                    inspectionRoot,
                    attempt,
                    integrationCommit,
                ))
            )
                return { kind: "unproven" };
            if (
                attempt.deliveryMetadataVersion &&
                !(await retainedPublicationCopiesForCheckout(projectRoot).isFinalized(
                    integrationCommit,
                    attempt.planName,
                    attempt.planId,
                    attempt.artifactCommit,
                    attempt.planPaths,
                    attempt.targetBranch,
                    inspectionRoot,
                ))
            )
                return { kind: "unproven" };
        } finally {
            await fsRm(inspectionRoot, { recursive: true, force: true });
        }
    }
    return {
        kind: "confirmed",
        evidence: {
            targetBaseCommit,
            integrationCommit,
            publicationMode: "remote",
            publishedCommit: integrationCommit,
            upstreamRemote: remote.remote,
            upstreamBranch: remote.branch,
        },
    };
}

async function publishedEvidence(
    projectRoot: string,
    attempt: PublicationAttempt,
): Promise<PublicationPhaseEvidence | null> {
    const result = await observePublishedEvidence(projectRoot, attempt);
    return result.kind === "confirmed" ? result.evidence : null;
}

export function publicationRootForAttempt(projectRoot: string, attemptId: string): string {
    return join(resolveProjectRuntimeLayout(resolveProjectRoot(projectRoot)).primary.publicationStagingRoot, attemptId);
}

export async function loadPublicationAttempt(
    projectRoot: string,
    attemptId: string,
): Promise<PublicationAttempt | null> {
    // Registry reads validate the runtime layout under their own read scope.
    // Do not repeat the same preflight immediately before entering that boundary.
    const entry = await readPublicationRegistryEntry(projectRoot, attemptId);
    if (!entry?.publication) return null;
    assertPublicationAttempt(entry.publication);
    return entry.publication;
}

async function sameCheckout(path: string, recordedPath: string): Promise<boolean> {
    if (path === recordedPath) return true;
    const [actual, expected] = await Promise.all([realpath(path), realpath(recordedPath)]).catch(() => []);
    return actual !== undefined && actual === expected;
}

type PublicationResume = { record: PublicationAttempt; registered: boolean };

/** Select the authoritative revision before evaluating any evidence from a caller's snapshot. */
export async function readPublicationForResume(
    projectRoot: string,
    snapshot: PublicationAttempt,
    allowRetained = false,
): Promise<PublicationResume> {
    assertPublicationAttempt(snapshot);
    const entry = await readPublicationRegistryEntry(projectRoot, snapshot.attemptId);
    const current = entry?.publication;
    if (!entry && allowRetained && snapshot.phase === "cleanup_complete") {
        if (snapshot.packageInput) {
            // An active owner can still read its frozen input before delivery.
            // Reopening a pruned attempt requires the owner's settled receipt.
            await readPublishedDeliverySources(projectRoot, snapshot);
            await checkoutPlanPublication.assertOwner(snapshot);
        } else if (!(await checkoutPlanPublication.retainedCompletion.hasReceipt(projectRoot, snapshot))) {
            throw new Error("Publication has no retained receipt in this project.");
        }
        return { record: snapshot, registered: false };
    }
    if (
        !entry ||
        !current ||
        current.attemptId !== entry.id ||
        entry.planId !== current.planId ||
        entry.planName !== current.planName ||
        entry.branch !== current.executionBranch ||
        !(await sameCheckout(entry.path, current.executionCwd)) ||
        current.planId !== snapshot.planId ||
        current.planName !== snapshot.planName ||
        current.targetBranch !== snapshot.targetBranch ||
        current.executionBranch !== snapshot.executionBranch ||
        current.executionCwd !== snapshot.executionCwd ||
        current.publicationRoot !== snapshot.publicationRoot ||
        current.validatedCommit !== snapshot.validatedCommit ||
        current.targetHeadAtSeal !== snapshot.targetHeadAtSeal ||
        current.createdAt !== snapshot.createdAt ||
        (current.packageInput
            ? !samePackagePublicationReference(snapshot.packageInput, current.packageInput)
            : Boolean(snapshot.packageInput))
    ) {
        throw new Error("Publication record belongs to a different project, worktree, or sealed candidate.");
    }
    return { record: current, registered: true };
}

/** A recycled checkout path or a different checked-out branch cannot receive the frozen copies. */
export async function assertPublicationSourceCheckout(projectRoot: string, record: PublicationAttempt): Promise<void> {
    const [owner, checkout, branch] = await Promise.all([
        git(projectRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        git(record.executionCwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        git(record.executionCwd, ["symbolic-ref", "--quiet", "HEAD"]),
    ]);
    if (
        owner.code !== 0 ||
        checkout.code !== 0 ||
        branch.code !== 0 ||
        branch.stdout !== `refs/heads/${record.executionBranch}` ||
        !(await sameCheckout(owner.stdout, checkout.stdout))
    ) {
        throw new Error("Publication source checkout no longer belongs to its recorded project and branch.");
    }
}

export type StartPublicationAttemptInput = {
    projectRoot: string;
    attemptId: string;
    planName: string;
    targetBranch: string;
    executionBranch: string;
    executionCwd: string;
    validatedCommit: string;
    targetHeadAtSeal: string;
    publicationPolicy?: Readonly<ExecutionPublicationPolicy>;
};

export async function startPublicationAttempt(args: StartPublicationAttemptInput): Promise<PublicationAttempt> {
    const entry = await readPublicationRegistryEntry(args.projectRoot, args.attemptId);
    if (!entry) throw new Error(`Worktree registry entry not found: ${args.attemptId}`);
    if (!entry.planId) throw new Error(`Worktree registry entry ${args.attemptId} has no Plan identity.`);
    if (entry.publication) {
        assertPublicationAttempt(entry.publication);
        const current = entry.publication;
        const identities = [
            ["planName", current.planName, args.planName],
            ["targetBranch", current.targetBranch, args.targetBranch],
            ["executionBranch", current.executionBranch, args.executionBranch],
            ["executionCwd", current.executionCwd, args.executionCwd],
        ];
        const mismatch = identities.find(([, currentValue, expectedValue]) => currentValue !== expectedValue);
        if (mismatch) {
            throw new Error(
                `Publication attempt ${args.attemptId} changed ${mismatch[0]} from ${mismatch[1]} to ${mismatch[2]}.`,
            );
        }
        return current;
    }
    if (
        entry.planName !== args.planName ||
        entry.branch !== args.executionBranch ||
        !(await sameCheckout(entry.path, args.executionCwd))
    ) {
        throw new Error("Publication source does not match its registered worktree.");
    }
    const publication = createPublicationAttempt({
        attemptId: args.attemptId,
        planId: entry.planId,
        planName: args.planName,
        targetBranch: args.targetBranch,
        executionBranch: args.executionBranch,
        executionCwd: args.executionCwd,
        publicationRoot: publicationRootForAttempt(args.projectRoot, args.attemptId),
        validatedCommit: args.validatedCommit,
        targetHeadAtSeal: args.targetHeadAtSeal,
    });
    const policy = args.publicationPolicy ?? workflowExecutionPreferences.read(args.executionCwd).publication;
    if (checkoutPlanAccess.hasCanonicalAccess()) {
        publication.packageInput = await checkoutPlanPublication.sealWithPolicy(
            args.planName,
            args.attemptId,
            args.validatedCommit,
            args.targetBranch,
            policy,
        );
    } else {
        publication.deliveryMetadataVersion = 1;
        publication.retainedPublicationPolicy = policy;
    }
    await updatePublication(args.projectRoot, args.attemptId, null, publication);
    return publication;
}

export async function advanceStoredPublication(
    projectRoot: string,
    current: PublicationAttempt,
    phase: PublicationPhase,
    evidence: PublicationPhaseEvidence,
    expectedRevision = current.revision,
): Promise<PublicationAttempt> {
    if (current.revalidation) throw new Error("Publication is waiting for validation of the current source.");
    const mismatch = Object.entries(evidence).find(([field, expected]) => {
        if (expected === undefined) return false;
        const actual = current[field as keyof PublicationAttempt];
        if (Array.isArray(actual) && Array.isArray(expected)) {
            return actual.length !== expected.length || actual.some((value, index) => value !== expected[index]);
        }
        return actual !== expected;
    });
    if (publicationPhaseAtLeast(current.phase, phase)) {
        // This path may return without a registry read or write. It still needs
        // a fresh safety check; advancing writes validate in updatePublication.
        await enterProjectRuntime(projectRoot);
        if (!mismatch) return current;
        if (
            current.revision !== expectedRevision ||
            current.phase !== "target_integrated" ||
            phase !== "target_integrated"
        ) {
            const [field, expected] = mismatch;
            const actual = current[field as keyof PublicationAttempt];
            throw new Error(
                `Publication ${current.attemptId} has conflicting ${field}: ${String(actual)} != ${String(expected)}.`,
            );
        }
    }
    if (current.revision !== expectedRevision) {
        throw new Error(`Publication ${current.attemptId} changed before recording ${phase}.`);
    }
    const next = advancePublicationAttempt(current, phase, evidence);
    try {
        await updatePublication(projectRoot, current.attemptId, current, next);
        return next;
    } catch (error) {
        const { record: refreshed } = await readPublicationForResume(projectRoot, current);
        if (refreshed.revision === current.revision) throw error;
        return await advanceStoredPublication(projectRoot, refreshed, phase, evidence, expectedRevision);
    }
}

export async function failStoredPublication(
    projectRoot: string,
    current: PublicationAttempt,
    failure: Omit<PublicationFailureInput, "recordedAt">,
): Promise<PublicationAttempt> {
    const next = recordPublicationFailure(current, failure);
    try {
        await updatePublication(projectRoot, current.attemptId, current, next);
        return next;
    } catch (error) {
        const { record: refreshed } = await readPublicationForResume(projectRoot, current);
        if (refreshed.revision === current.revision) throw error;
        return refreshed;
    }
}

export type PublicationReconcileOptions = { apply?: boolean };

/**
 * Advance a restarted publication only when current Git facts prove an external
 * effect completed before its registry write. No Plan status or prior error text
 * participates in this decision.
 */
export async function reconcileStoredPublication(
    projectRoot: string,
    initial: PublicationAttempt,
    options: PublicationReconcileOptions = {},
): Promise<PublicationAttempt> {
    if (options.apply !== false) await enterProjectRuntime(projectRoot);
    const advance = async (current: PublicationAttempt, phase: PublicationPhase, evidence: PublicationPhaseEvidence) =>
        options.apply === false
            ? advancePublicationAttempt(current, phase, evidence)
            : await advanceStoredPublication(projectRoot, current, phase, evidence);
    if (initial.revalidation) return initial;
    let current = initial;
    if (current.packageInput) {
        await checkoutPlanPublication.assertOwner(current);
        await publicationCopiesForCheckout(projectRoot).read(current.packageInput);
    }
    if (current.phase === "candidate_sealed") {
        const evidence = await artifactEvidence(current);
        if (evidence) current = await advance(current, "artifacts_committed", evidence);
    }
    if (current.phase === "artifacts_committed") {
        const evidence = await integratedEvidence(projectRoot, current);
        if (evidence) {
            current = await advance(current, "target_integrated", evidence);
        }
    }
    if (current.phase === "target_integrated") {
        const evidence = await publishedEvidence(projectRoot, current);
        if (evidence) current = await advance(current, "target_published", evidence);
    }
    if (current.phase === "target_published") {
        const evidence = await publishedEvidence(projectRoot, current);
        if (
            evidence?.publishedCommit === current.publishedCommit &&
            evidence?.publicationMode === current.publicationMode
        ) {
            current = await advance(current, "publication_verified", {
                verifiedAt: new Date().toISOString(),
            });
        } else if (current.packageInput) {
            // A recorded push is irreversible evidence. Lost target history cannot authorize another push.
            throw new Error(
                "The published package target cannot be confirmed; restore its recorded history before retrying.",
            );
        }
    }
    return current;
}

/** Observe current delivery without advancing a saved phase or treating the phase as proof. */
export async function confirmStoredPublication(projectRoot: string, record: PublicationAttempt): Promise<boolean> {
    if (record.revalidation) return false;
    if (record.phase === "publication_verified" || record.phase === "cleanup_complete") {
        const evidence = await publishedEvidence(projectRoot, record);
        return (
            evidence !== null &&
            evidence.publishedCommit === record.publishedCommit &&
            evidence.publicationMode === record.publicationMode
        );
    }
    const observed = await reconcileStoredPublication(projectRoot, record, { apply: false });
    return observed.phase === "publication_verified";
}

export type PublicationCleanupResult = {
    complete: boolean;
    attempt: PublicationAttempt;
    worktreeKept: boolean;
    branchKept: boolean;
    details: string[];
    preservedFiles?: string;
};

/** Keep exact delivery bytes readable after staging cleanup and later target changes. */
async function retainDeliveryCommit(
    projectRoot: string,
    sourceRoot: string,
    attempt: PublicationAttempt,
): Promise<void> {
    if (!attempt.publishedCommit) return;
    const ref = `refs/runwield/deliveries/${encodeURIComponent(attempt.attemptId)}`;
    const result =
        sourceRoot === projectRoot
            ? await git(projectRoot, ["update-ref", ref, attempt.publishedCommit])
            : await git(projectRoot, [
                  "fetch",
                  "--no-tags",
                  "--no-write-fetch-head",
                  sourceRoot,
                  `${attempt.publishedCommit}:${ref}`,
              ]);
    if (result.code !== 0) throw new Error("Confirmed delivery evidence could not be retained.");
}

/** Retry against current target records so an older delivery cannot undo later supersession. */
async function settlePublicationIndex(
    projectRoot: string,
    attempt: PublicationAttempt,
    port: WorkRecordMnemotecaPort,
): Promise<Map<string, string>> {
    if (!attempt.publishedCommit) return new Map();
    const paths = attempt.planPaths || [`docs/plans/${attempt.planName}.md`];
    if (attempt.publicationMode === "local") {
        const head = await git(projectRoot, ["rev-parse", `refs/heads/${attempt.targetBranch}`]);
        if (head.code !== 0 || !(await gitAncestor(projectRoot, attempt.publishedCommit, head.stdout))) {
            throw new Error("Published Work Record source cannot be proven on its target.");
        }
        await retainDeliveryCommit(projectRoot, projectRoot, attempt);
        return await workRecordIndex.syncPublished(
            projectRoot,
            projectRoot,
            head.stdout,
            paths,
            { mnemotecaPort: port },
            attempt.publishedCommit,
        );
    }
    if (attempt.publicationMode !== "remote" || !attempt.upstreamRemote || !attempt.upstreamBranch) {
        throw new Error("Published Work Record source is unavailable.");
    }
    // Delivery fixes the upstream identity. Later branch configuration cannot
    // redirect index recovery to a different repository or branch.
    const remoteUrl = await git(projectRoot, ["remote", "get-url", attempt.upstreamRemote]);
    if (remoteUrl.code !== 0 || !remoteUrl.stdout) throw new Error("Published Work Record upstream is unavailable.");
    const inspection = await mkdtemp(join(tmpdir(), "runwield-record-index-proof-"));
    try {
        if ((await git(projectRoot, ["init", "--bare", inspection])).code !== 0) {
            throw new Error("Cannot inspect published Work Records.");
        }
        const fetched = await git(inspection, [
            "fetch",
            "--no-auto-maintenance",
            "--no-tags",
            remoteUrl.stdout,
            `refs/heads/${attempt.upstreamBranch}`,
        ]);
        if (fetched.code !== 0 || !(await gitAncestor(inspection, attempt.publishedCommit, "FETCH_HEAD"))) {
            throw new Error("Published Work Record source cannot be proven on its target.");
        }
        const head = await git(inspection, ["rev-parse", "FETCH_HEAD"]);
        if (head.code !== 0) throw new Error("Published Work Record target cannot be read.");
        await retainDeliveryCommit(projectRoot, inspection, attempt);
        return await workRecordIndex.syncPublished(
            projectRoot,
            inspection,
            head.stdout,
            paths,
            { mnemotecaPort: port },
            attempt.publishedCommit,
        );
    } finally {
        await fsRm(inspection, { recursive: true });
    }
}

async function retainPublicationCompletion(projectRoot: string, attempt: PublicationAttempt, deadline?: number) {
    const completion = await checkoutPlanPublication.retainedCompletion.open(projectRoot, attempt);
    if (!completion) return null;
    let { historyEpoch } = completion;
    if (!historyEpoch) {
        try {
            historyEpoch = workflowMetrics.journal.resolveEpoch(
                workflowMetrics.projects.capturePath(projectRoot),
            ).historyEpoch;
        } catch {
            historyEpoch = "unavailable";
        }
    }
    return await completion.retain(
        { eventId: workflowMetrics.outcomes.eventId("publication_confirmed", attempt.attemptId), historyEpoch },
        deadline,
    );
}

type RetainedPublicationCompletion = Awaited<ReturnType<typeof retainPublicationCompletion>>;

/** Recording and coverage retention cannot hold confirmed delivery open. */
async function observeConfirmedPublication(
    projectRoot: string,
    attempt: PublicationAttempt,
    planKind: string | undefined,
    retain: (deadline: number) => RetainedPublicationCompletion | Promise<RetainedPublicationCompletion>,
): Promise<void> {
    // Retained coverage is an observation receipt, not a retry queue. In
    // particular, legacy unverified observations are not historical measurements.
    const deadline = Date.now() + 5000;
    const pending = async () => {
        const retained = await retain(deadline);
        if (!retained?.shouldObserve || Date.now() >= deadline) return;
        const { historyEpoch } = retained;
        // Classification came from the sealed package or retained Git delivery.
        // The append uses that classification and the retained history epoch.
        let result: JournalResult;
        try {
            result = await workflowMetrics.outcomes.record(projectRoot, {
                event: "publication_confirmed",
                planId: attempt.planId,
                planKind,
                historyEpoch,
                category: "recovery",
                operationId: attempt.attemptId,
                attemptId: attempt.attemptId,
                outcome: "succeeded",
                ts: attempt.verifiedAt,
                persistenceDeadline: deadline,
            });
        } catch {
            result = { persisted: false, reason: "recording_failed" };
        }
        const observation = {
            eventId: workflowMetrics.outcomes.eventId("publication_confirmed", attempt.attemptId),
            historyEpoch: result.historyEpoch || historyEpoch,
            coverage: result.persisted ? ("complete" as const) : ("incomplete" as const),
            ...(result.persisted ? {} : { reason: result.reason || "recording_failed" }),
        };
        if (retained.settle) await retained.settle(observation, deadline);
        else
            await checkoutPlanPublication.retainedCompletion.settleObservation(
                projectRoot,
                attempt,
                observation,
                deadline,
            );
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            pending(),
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
            }),
        ]);
    } catch {
        // Coverage storage can also fail. The prewritten incomplete,
        // recording_unconfirmed marker remains truthful; delivery still wins.
    } finally {
        clearTimeout(timer);
    }
}

/** Preserve failed recording input from the authoritative publication record. */
export async function retainFailedPublishedWorkRecord(
    projectRoot: string,
    attempt: PublicationAttempt,
): Promise<boolean> {
    const failed = await publishedWorkRecordFailed(projectRoot, attempt);
    if (failed) await checkoutWorkRecords.retainPublishedSource(projectRoot, attempt);
    return failed;
}

type ConfirmedPublicationCleanup =
    | { kind: "cleanup"; workRecord: VerifiedHostValidationResult["workRecord"] }
    | { kind: "unproven" }
    | { kind: "unavailable"; reason: string };

/** Resume the saved attempt only after its recorded target and delivery artifacts still prove publication. */
export async function tryCleanupConfirmedPublication(
    projectRoot: string,
    snapshot: PublicationAttempt,
    port: WorkRecordMnemotecaPort,
    signal?: AbortSignal,
): Promise<ConfirmedPublicationCleanup> {
    const { record, registered } = await readPublicationForResume(projectRoot, snapshot, true);
    if (record.phase !== "publication_verified" && record.phase !== "cleanup_complete") return { kind: "unproven" };
    const observation = await observePublishedEvidence(projectRoot, record);
    if (observation.kind !== "confirmed") return observation;
    if (
        observation.evidence.publishedCommit !== record.publishedCommit ||
        observation.evidence.publicationMode !== record.publicationMode
    )
        return { kind: "unproven" };
    assertHostValidationLive(signal);
    const cleanup = await finishPublicationCleanup(projectRoot, record, port, registered);
    // A restarted host needs the registered attempt to finish exporting the
    // sealed evidence if shutdown arrives after the checkout is removed.
    assertHostValidationLive(signal);
    await retainFailedPublishedWorkRecord(projectRoot, cleanup.attempt);
    assertHostValidationLive(signal);
    const { sources, sealedArtifactsWritten } = await preparePublishedDeliveryEvidence(
        projectRoot,
        cleanup.attempt.planName,
        cleanup.attempt,
    );
    if (cleanup.complete && registered && sealedArtifactsWritten) {
        await checkoutPlanPublication.settleImported(cleanup.attempt);
        await prunePublicationRegistryEntry(projectRoot, cleanup.attempt.attemptId);
    }
    return { kind: "cleanup", workRecord: sources.workRecordOwner?.attrs.workRecord };
}

/**
 * Finish verified publication cleanup without requiring the execution worktree
 * to still exist. This is the restart path for a process that died after deleting
 * Git artifacts but before writing the final receipt.
 */
export async function cleanupStoredPublication(
    projectRoot: string,
    initial: PublicationAttempt,
    workRecordMnemotecaPort: WorkRecordMnemotecaPort = SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
    registered = true,
): Promise<PublicationCleanupResult> {
    const cleanup = await finishPublicationCleanup(projectRoot, initial, workRecordMnemotecaPort, registered);
    if (cleanup.complete && registered) {
        await checkoutPlanPublication.settleImported(cleanup.attempt);
        await prunePublicationRegistryEntry(projectRoot, cleanup.attempt.attemptId);
    }
    return cleanup;
}

async function finishPublicationCleanup(
    projectRoot: string,
    initial: PublicationAttempt,
    workRecordMnemotecaPort: WorkRecordMnemotecaPort,
    registered: boolean,
): Promise<PublicationCleanupResult> {
    await checkoutPlanPublication.assertCleanupOwner(projectRoot, initial, registered);
    if (
        checkoutPlanAccess.hasCanonicalAccess() &&
        initial.publicationRoot !== publicationRootForAttempt(projectRoot, initial.attemptId)
    )
        throw new Error("Publication staging does not match the recorded attempt.");
    // Reconciliation validates before inspecting Git or changing any receipt.
    let attempt = await reconcileStoredPublication(projectRoot, initial);
    let preservedFiles = registered ? await existingPublicationSavedFiles(attempt.executionCwd) : undefined;
    if (attempt.phase !== "publication_verified" && attempt.phase !== "cleanup_complete")
        throw new Error(`Publication cleanup requires verified publication, found ${attempt.phase}.`);
    if (!(await confirmStoredPublication(projectRoot, attempt))) {
        const [worktreeKept, branch] = await Promise.all([
            executionWorktreePathExists(attempt.executionCwd),
            inspectLocalBranch(projectRoot, attempt.executionBranch),
        ]);
        return {
            complete: false,
            attempt,
            worktreeKept,
            branchKept: branch.kind !== "absent",
            details: [`Could not confirm that ${attempt.targetBranch} still contains the published commits.`],
            preservedFiles,
        };
    }
    let completion: RetainedPublicationCompletion = null;
    if (attempt.packageInput) {
        const planKind = await checkoutPlanPublication.settle(projectRoot, attempt);
        if (registered && planKind) {
            await observeConfirmedPublication(projectRoot, attempt, planKind, (deadline) =>
                retainPublicationCompletion(projectRoot, attempt, deadline),
            );
        }
        const warning = await checkoutWorkRecords.settlePublished(projectRoot, attempt, workRecordMnemotecaPort);
        if (warning)
            return {
                complete: false,
                attempt,
                worktreeKept: true,
                branchKept: true,
                details: [warning],
                preservedFiles,
            };
    }
    let planKinds = new Map<string, string>();
    if (!attempt.packageInput) {
        // Index availability must not hide delivery already proven by Git.
        completion = await retainPublicationCompletion(projectRoot, attempt);
        try {
            planKinds = await settlePublicationIndex(projectRoot, attempt, workRecordMnemotecaPort);
        } catch (error) {
            return {
                complete: false,
                attempt,
                worktreeKept: true,
                branchKept: true,
                details: [
                    `Delivery is confirmed. Work Record index synchronization will retry from the retained publication: ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                ],
                preservedFiles,
            };
        }
    }
    if (attempt.phase === "cleanup_complete") {
        if (completion?.shouldObserve)
            await observeConfirmedPublication(projectRoot, attempt, planKinds.get(attempt.planId), () => completion);
        return { complete: true, attempt, worktreeKept: false, branchKept: false, details: [], preservedFiles };
    }
    if (completion?.shouldObserve)
        await observeConfirmedPublication(projectRoot, attempt, planKinds.get(attempt.planId), () => completion);
    const details: string[] = [];
    const worktrees = await openHostCheckoutWorktrees(projectRoot);
    const cleaned = await worktrees.forAttempt(attempt.attemptId).cleanup({
        kind: "publication",
        planId: attempt.planId,
        canonicalPlan: checkoutPlanAccess.hasCanonicalAccess(),
        publishedCommit: attempt.publishedCommit || "",
        targetBranch: attempt.targetBranch,
    });
    const worktreeKept = cleaned.worktree !== "removed";
    const branchKept = cleaned.branch !== "removed";
    details.push(...cleaned.details);
    preservedFiles = cleaned.preservedFiles || preservedFiles;
    await fsRm(attempt.publicationRoot, { recursive: true }).catch((error) => {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
            details.push(`RunWield kept publication checkout ${attempt.publicationRoot}: ${String(error)}`);
        }
    });
    if (worktreeKept || branchKept || details.length > 0) {
        return { complete: false, attempt, worktreeKept, branchKept, details, preservedFiles };
    }
    attempt = await advanceStoredPublication(projectRoot, attempt, "cleanup_complete", {
        cleanedAt: new Date().toISOString(),
    });
    return { complete: true, attempt, worktreeKept: false, branchKept: false, details: [], preservedFiles };
}

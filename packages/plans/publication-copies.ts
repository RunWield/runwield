import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { join } from "node:path";
import { gitStatusPaths } from "@runwield/project-runtime/git-runtime-safety";
import { isRunWieldOwnedRuntimePath } from "@runwield/project-runtime/owned-paths";
import { captureForegroundProcess } from "@runwield/resources/process";
import { decodePackageMarkdown } from "./format.ts";
import type { PackagePublicationManifest } from "./package-storage.ts";
import { checkoutPlanIdentity } from "./project-store-binding.ts";
import { materializeDeliveryCopy } from "./publication-files.ts";
import { bindProjectPublicationCopies, readPublicationInput } from "./publication-input.ts";
import type { PublicationAttempt } from "@runwield/workflow-publication-format";
import type { PackagePublicationReference } from "@runwield/plan-storage-format";
import {
    checkLocalPublicationMetadata,
    finalizePublicationLifecycle,
    hasFinalizedPublicationLifecycle,
    readPublishedWorkRecordIndex,
} from "./delivery-copies.ts";
import { preserveUnpublishedPlanCopies, restoreUnpublishedPlanCopies } from "./delivery-backup.ts";

export { assertDeliveryCopies } from "./publication-files.ts";
export type { PlanDeliveryBackup } from "./delivery-backup.ts";

export {
    assertPackagePublicationReference,
    type ExecutionPublicationPolicy,
    type PackagePublicationReference,
} from "@runwield/plan-storage-format";

export interface DeliveryCopy {
    readonly kind: "plan" | "work-record";
    readonly path: string;
    readonly text: string;
}
export interface ProjectPublicationCopies {
    /** Read frozen repository destinations and content for this Project's retained input. */
    read(reference: PackagePublicationReference): Promise<readonly DeliveryCopy[]>;
}

export interface PublicationCandidate {
    packageInput?: PackagePublicationReference;
    validatedCommit: string;
    targetBranch: string;
    attemptId: string;
    planId: string;
    artifactCommit?: string;
}

export interface PublicationCopyEvidence {
    artifactCommit?: string;
    planPaths: string[];
    copiesPrepared: true;
}

export type MaterializedPublicationCopies =
    { kind: "committed"; evidence: PublicationCopyEvidence } | { kind: "written"; paths: string[] };

export function samePackagePublicationReference(
    left: PackagePublicationReference | undefined,
    right: PackagePublicationReference,
): boolean {
    return Boolean(
        left &&
        left.kind === right.kind &&
        left.projectId === right.projectId &&
        left.personalOwner === right.personalOwner &&
        left.repositoryId === right.repositoryId &&
        left.planId === right.planId &&
        left.attemptId === right.attemptId &&
        left.inputId === right.inputId &&
        left.digest === right.digest,
    );
}

export type PublicationOwnerClaim = Pick<
    PublicationAttempt,
    "planName" | "planId" | "attemptId" | "packageInput" | "validatedCommit" | "publishedCommit" | "targetBranch"
>;

/** Older attempts retain their documents in Git instead of an owner publication snapshot. */
export function retainedPublicationCopiesForCheckout(root: string) {
    return {
        /** Finalize the sealed Plan and Work Record copies in this checkout and return the paths written. */
        finalize: finalizePublicationLifecycle.bind(undefined, root),
        /** Check a Git commit for finalized retained copies from the delivery. */
        isFinalized: hasFinalizedPublicationLifecycle.bind(undefined, root),
        /** Check that a metadata refresh can safely update the checkout and return its changed paths. */
        checkMetadata: checkLocalPublicationMetadata.bind(undefined, root),
        /** Read published Work Records and Plan classifications linked to the retained delivery. */
        readWorkRecordIndex: readPublishedWorkRecordIndex.bind(undefined, root),
        /** Save exact bytes of local unpublished Plan copies before Git installs the delivered copies. */
        preserve: preserveUnpublishedPlanCopies.bind(undefined, root),
        /** Restore the saved Plan bytes in the checkout that created the backup. */
        restore: restoreUnpublishedPlanCopies.bind(undefined, root),
    };
}

/** Access frozen copy contents and their Git evidence for the supplied checkout. */
export function publicationCopiesForCheckout(root: string) {
    return {
        read: async (reference: PackagePublicationReference) => {
            const identity = checkoutPlanIdentity(root);
            if (!identity) throw new Error("Publication owner is unavailable.");
            const { publicationCopies } = bindProjectPublicationCopies(identity.projectId, { admitted: identity });
            return await publicationCopies.read(reference);
        },
        materialize: materializePackageCopies.bind(undefined, root),
        prepareRetirement: preparePackageCopyRetirement.bind(undefined, root),
        verifyCandidate: packageArtifactEvidence.bind(undefined, root),
        verifyTarget: packageTargetEvidence.bind(undefined, root),
        assertTargetDestinations: assertPackageCopyTargets.bind(undefined, root),
        assertIntegratedCandidate: assertPackagePublicationCandidate.bind(undefined, root),
        uncommittedPaths: uncommittedPackageCopyPaths.bind(undefined, root),
    };
}

async function git(root: string, args: string[]) {
    const result = await captureForegroundProcess("git", { cwd: root, args });
    return { code: result.code, text: new TextDecoder().decode(result.stdout).trim() };
}

/** Read exact bytes, distinguishing an absent destination from an unreadable Git object. */
async function committedCopy(root: string, commit: string, path: string): Promise<string | null> {
    const entry = await git(root, ["ls-tree", "-z", commit, "--", path]);
    if (entry.code !== 0) throw new Error("Could not inspect delivery copy destinations.");
    if (!entry.text) return null;
    if (!entry.text.startsWith("100644 blob "))
        throw new Error(`Delivery copy is not a regular Markdown file: ${path}`);
    const blob = await captureForegroundProcess("git", { cwd: root, args: ["show", `${commit}:${path}`] });
    if (blob.code !== 0) throw new Error("Could not read delivery copy bytes.");
    return decodePackageMarkdown(blob.stdout);
}

/** Only the same Plan's prior proven, unedited copy may be replaced. */
async function assertOwnedPreviousCopy(
    ownerRoot: string,
    gitRoot: string,
    manifest: PackagePublicationManifest,
    commit: string,
    copy: DeliveryCopy,
    current: string,
): Promise<void> {
    const receipt = manifest.members.find((member) => member.metadata.planId === manifest.planId)?.metadata.workflow
        ?.delivery;
    if (
        !receipt ||
        receipt.mode === "non_git_in_place" ||
        receipt.source.inputId === manifest.inputId ||
        receipt.source.planId !== manifest.planId ||
        receipt.targetBranch !== manifest.targetBranch
    )
        throw new Error(`Delivery copy collides with unrelated content: ${copy.path}`);
    const previous = await readPublicationInput(ownerRoot, receipt.source);
    const priorCopy = previous.copies.find((prior) => prior.kind === copy.kind && prior.path === copy.path);
    if (
        receipt.validatedCommit !== previous.validatedCommit ||
        receipt.targetBranch !== previous.targetBranch ||
        !priorCopy ||
        current !== priorCopy.text ||
        (await git(gitRoot, ["merge-base", "--is-ancestor", receipt.publishedCommit, commit])).code !== 0
    )
        throw new Error(`Delivery copy ownership or unchanged bytes cannot be proven: ${copy.path}`);
}

async function changedCopyPaths(
    ownerRoot: string,
    gitRoot: string,
    manifest: PackagePublicationManifest,
    base: string,
): Promise<string[]> {
    const changed: string[] = [];
    for (const copy of manifest.copies) {
        const current = await committedCopy(gitRoot, base, copy.path);
        if (current !== null) await assertOwnedPreviousCopy(ownerRoot, gitRoot, manifest, base, copy, current);
        if (current !== copy.text) changed.push(copy.path);
    }
    return changed.sort();
}

/** Verify exact payload and code boundary; commit messages alone are not evidence. */
async function packageArtifactEvidence(
    root: string,
    attempt: PublicationCandidate,
    commit: string,
    gitRoot = root,
    retainedManifest?: PackagePublicationManifest,
): Promise<PublicationCopyEvidence | null> {
    if (!attempt.packageInput) throw new Error("Package publication input is missing.");
    const manifest = retainedManifest ?? (await readPublicationInput(root, attempt.packageInput));
    if (
        createHash("sha256").update(JSON.stringify(manifest)).digest("hex") !== attempt.packageInput.digest ||
        manifest.validatedCommit !== attempt.validatedCommit ||
        manifest.targetBranch !== attempt.targetBranch ||
        manifest.attemptId !== attempt.attemptId ||
        manifest.planId !== attempt.planId
    )
        throw new Error("Package publication candidate identity changed.");
    const changedPaths = await changedCopyPaths(root, gitRoot, manifest, attempt.validatedCommit);
    if (!changedPaths.length)
        return commit === attempt.validatedCommit
            ? { planPaths: manifest.copies.map((copy) => copy.path), copiesPrepared: true }
            : null;
    const parent = await git(gitRoot, ["rev-parse", `${commit}^`]);
    if (parent.code !== 0 || parent.text !== attempt.validatedCommit) return null;
    const paths = await git(gitRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", commit]);
    const changed = paths.text.split("\0").filter(Boolean).sort();
    if (paths.code !== 0 || JSON.stringify(changed) !== JSON.stringify(changedPaths)) return null;
    for (const copy of manifest.copies) {
        const blob = await captureForegroundProcess("git", { cwd: gitRoot, args: ["show", `${commit}:${copy.path}`] });
        if (blob.code !== 0 || decodePackageMarkdown(blob.stdout) !== copy.text) return null;
    }
    return { artifactCommit: commit, planPaths: manifest.copies.map((c) => c.path), copiesPrepared: true };
}

/** Exact frozen writes left before the copies commit are artifacts, not implementation changes. */
async function uncommittedPackageCopyPaths(cwd: string, attempt: PublicationCandidate): Promise<string[]> {
    if (!attempt.packageInput || attempt.artifactCommit) return [];
    const manifest = await readPublicationInput(cwd, attempt.packageInput);
    const changed = new Set(await changedCopyPaths(cwd, cwd, manifest, attempt.validatedCommit));
    const dirty = new Set(await gitStatusPaths(cwd));
    const owned: string[] = [];
    for (const copy of manifest.copies) {
        if (!dirty.has(copy.path) || !changed.has(copy.path)) continue;
        const pathspec = `:(literal)${copy.path}`;
        const committed = await git(cwd, ["diff", "--quiet", attempt.validatedCommit, "HEAD", "--", pathspec]);
        if (committed.code === 1) continue;
        if (committed.code !== 0) throw new Error("Could not inspect unfinished delivery copies.");
        let cursor = cwd;
        let regular = true;
        for (const segment of copy.path.split("/")) {
            cursor = join(cursor, segment);
            const stat = await fs.lstat(cursor).catch((error) => {
                if (error.code === "ENOENT") return null;
                throw error;
            });
            if (
                !stat ||
                stat.isSymbolicLink() ||
                (cursor === join(cwd, copy.path) && (!stat.isFile() || stat.mode & 0o111))
            ) {
                regular = false;
                break;
            }
        }
        if (!regular || (await fs.readFile(cursor, "utf8")) !== copy.text) continue;
        const staged = await git(cwd, ["diff", "--cached", "--quiet", "HEAD", "--", pathspec]);
        if (staged.code === 1) {
            const unstaged = await git(cwd, ["diff", "--quiet", "--", pathspec]);
            if (unstaged.code === 1) continue;
            if (unstaged.code !== 0) throw new Error("Could not inspect staged delivery copies.");
        } else if (staged.code !== 0) throw new Error("Could not inspect staged delivery copies.");
        owned.push(copy.path);
    }
    return owned;
}

/** The single assembler accepts both Plan and already prepared Work Record documents. */
async function materializePackageCopies(
    root: string,
    attempt: PublicationCandidate & { executionCwd: string },
): Promise<MaterializedPublicationCopies> {
    const manifest = await readPublicationInput(root, attempt.packageInput!);
    const head = await git(attempt.executionCwd, ["rev-parse", "HEAD"]);
    const existing = await packageArtifactEvidence(attempt.executionCwd, attempt, head.text);
    if (existing) return { kind: "committed", evidence: existing };
    if (head.code !== 0 || head.text !== attempt.validatedCommit)
        throw new Error("Publication source requires revalidation.");
    const permitted = new Map(manifest.copies.map((copy) => [copy.path, copy.text]));
    const dirty = (await gitStatusPaths(attempt.executionCwd)).filter((path) => !isRunWieldOwnedRuntimePath(path));
    for (const path of dirty) {
        if (
            !permitted.has(path) ||
            (await fs.readFile(join(attempt.executionCwd, path), "utf8")) !== permitted.get(path)
        )
            throw new Error("Publication source changed after validation.");
    }
    for (const copy of manifest.copies) {
        const base = await committedCopy(attempt.executionCwd, attempt.validatedCommit, copy.path);
        if (base !== null)
            await assertOwnedPreviousCopy(root, attempt.executionCwd, manifest, attempt.validatedCommit, copy, base);
        await materializeDeliveryCopy(attempt.executionCwd, copy, base);
    }
    return { kind: "written", paths: manifest.copies.map((copy) => copy.path) };
}

/** Target proof includes the exact immutable payload, independently of optional Git metadata. */
async function packageTargetEvidence(
    ownerRoot: string,
    gitRoot: string,
    attempt: PublicationCandidate,
    commit: string,
    retainedManifest?: PackagePublicationManifest,
): Promise<boolean> {
    const candidate = attempt.artifactCommit || attempt.validatedCommit;
    if (!(await packageArtifactEvidence(ownerRoot, attempt, candidate, gitRoot, retainedManifest))) return false;
    if ((await git(gitRoot, ["merge-base", "--is-ancestor", candidate, commit])).code !== 0) return false;
    const manifest = retainedManifest ?? (await readPublicationInput(ownerRoot, attempt.packageInput!));
    for (const copy of manifest.copies) {
        const blob = await captureForegroundProcess("git", { cwd: gitRoot, args: ["show", `${commit}:${copy.path}`] });
        if (blob.code !== 0 || decodePackageMarkdown(blob.stdout) !== copy.text) return false;
    }
    return true;
}

async function assertPackageCopyTargets(
    ownerRoot: string,
    gitRoot: string,
    reference: PackagePublicationReference,
    target: string,
): Promise<void> {
    const manifest = await readPublicationInput(ownerRoot, reference);
    for (const copy of manifest.copies) {
        const existing = await committedCopy(gitRoot, target, copy.path);
        if (existing !== null) await assertOwnedPreviousCopy(ownerRoot, gitRoot, manifest, target, copy, existing);
    }
}

/** Identify the copies commit or remove exact unfinished writes before revalidation. */
async function preparePackageCopyRetirement(
    root: string,
    attempt: PublicationCandidate & { executionCwd: string },
): Promise<{ copiesCommit: string; parent: string } | undefined> {
    if (!attempt.packageInput) return;
    const manifest = await readPublicationInput(root, attempt.packageInput);
    if (!manifest.copies.length) return;
    const cwd = attempt.executionCwd;
    const markers = await git(cwd, [
        "log",
        "--format=%H",
        `--grep=^RunWield-Publication-Attempt: ${attempt.attemptId}$`,
        "HEAD",
    ]);
    if (markers.code !== 0) throw new Error("Could not inspect unpublished copy history.");
    const candidates = markers.text.split("\n").filter(Boolean);
    let copiesCommit: string | undefined;
    let parent = "";
    for (const candidate of candidates) {
        const parents = await git(cwd, ["show", "-s", "--format=%P", candidate]);
        if (parents.code !== 0 || parents.text.split(" ").length !== 1) continue;
        const paths = await git(cwd, ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", candidate]);
        if (
            paths.code !== 0 ||
            JSON.stringify(paths.text.split("\0").filter(Boolean).sort()) !==
                JSON.stringify(await changedCopyPaths(root, cwd, manifest, parents.text))
        )
            continue;
        let matches = true;
        for (const copy of manifest.copies) {
            const bytes = await captureForegroundProcess("git", { cwd, args: ["show", `${candidate}:${copy.path}`] });
            if (bytes.code !== 0 || decodePackageMarkdown(bytes.stdout) !== copy.text) matches = false;
        }
        if (matches) {
            copiesCommit = candidate;
            parent = parents.text;
            break;
        }
    }
    if (!copiesCommit) {
        // A completed strip restores exactly the candidate's prior payload (which may include older owned copies).
        const same = await git(cwd, [
            "diff",
            "--quiet",
            manifest.validatedCommit,
            "HEAD",
            "--",
            ...manifest.copies.map((copy) => copy.path),
        ]);
        if (same.code !== 0) throw new Error("Unpublished copy ownership cannot be proven.");
        const dirty = (await gitStatusPaths(cwd)).filter((path) => manifest.copies.some((copy) => copy.path === path));
        const owned = new Set(await uncommittedPackageCopyPaths(cwd, attempt));
        if (dirty.some((path) => !owned.has(path)))
            throw new Error("Edited delivery copies are preserved; restore their sealed bytes before revalidation.");
        for (const path of dirty) {
            const base = await committedCopy(cwd, attempt.validatedCommit, path);
            const pathspec = `:(literal)${path}`;
            const indexed = await git(cwd, ["ls-files", "--cached", "--", pathspec]);
            if (indexed.code !== 0) throw new Error("Could not inspect unfinished delivery copy index.");
            if (indexed.text) {
                const restored = await git(cwd, [
                    "restore",
                    `--source=${attempt.validatedCommit}`,
                    "--staged",
                    "--",
                    pathspec,
                ]);
                if (restored.code !== 0) throw new Error("Could not retire the staged delivery copy.");
            }
            if (base === null) await fs.unlink(join(cwd, path));
            else await fs.writeFile(join(cwd, path), base);
        }
        return;
    }
    for (const copy of manifest.copies) {
        if ((await fs.readFile(join(cwd, copy.path), "utf8")) !== copy.text)
            throw new Error("Edited delivery copies are preserved; restore their sealed bytes before revalidation.");
    }
    return { copiesCommit, parent };
}

/** The publisher checks the same frozen payload before any target effect, including repaired clones. */
async function assertPackagePublicationCandidate(
    ownerRoot: string,
    gitRoot: string,
    reference: PackagePublicationReference,
    candidate: string,
    integrated: string,
): Promise<void> {
    const manifest = await readPublicationInput(ownerRoot, reference);
    const evidence: PublicationCandidate = {
        packageInput: reference,
        validatedCommit: manifest.validatedCommit,
        targetBranch: manifest.targetBranch,
        attemptId: manifest.attemptId,
        planId: manifest.planId,
        artifactCommit: candidate,
    };
    if (!(await packageTargetEvidence(ownerRoot, gitRoot, evidence, integrated)))
        throw new Error("Publication candidate differs from its retained code or delivery copies.");
}

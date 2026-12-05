import { projects } from "@runwield/projects";
import { readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { JsonValue } from "@runwield/parsing/jsonc";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { readExactRetainedPlanMarkdown, writeExactRetainedPlanMarkdown } from "./checkout-markdown.ts";
import { withOrderedTransitionResources } from "./checkout-locks.ts";
import { canonicalizeStoredPlanName, parsePlanTextStrict, PLANS_DIR_NAME } from "./format.ts";
import {
    currentOperationReceiptResultPath,
    operationHash,
    operationReceiptResultPath,
    planOperationReceiptDirectory,
    verifyRetainedSequenceOperationResult,
    type BatchOperationIntent,
    type SequenceReviewResult,
} from "./operation-receipts.ts";
import { checkoutPlanIdentity } from "./project-store-binding.ts";
import {
    activeTransitionIds,
    listTransitionRecoveryRecords,
    removeJournal,
    type TransitionJournalRecord,
} from "./transition-journal.ts";

export interface RetainedSequenceMember {
    planId: string;
    planName: string;
    before: string;
    beforeRevision: string;
    after: string;
    afterRevision: string;
}

type ReviewCheckoutOwner = NonNullable<ReturnType<typeof checkoutPlanIdentity>>;

export function retainedPlanReviewReceiptDirectory(cwd: string, owner: ReviewCheckoutOwner): string {
    return projects.home.canAccessPersonalFiles(owner)
        ? planOperationReceiptDirectory(owner)
        : join(resolveProjectRuntimeLayout(cwd).selected.transitionJournalsDir, "plan-review-operations");
}

function receiptAuthority(cwd: string) {
    const owner = checkoutPlanIdentity(cwd);
    if (!owner) throw new Error("The checkout's Plan review receipt owner is unavailable.");
    return {
        directory: retainedPlanReviewReceiptDirectory(cwd, owner),
        projectId: owner.projectId,
        repositoryId: owner.repositoryId,
        ownerId: operationHash(owner.personalOwner.identity),
    };
}

interface RetainedSequenceReceipt extends BatchOperationIntent {
    projectId: string;
    repositoryId: string;
    ownerId: string;
    resultDigest: string;
}

function checkedReceipt(raw: JsonValue | undefined): RetainedSequenceReceipt | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const { operationId, planId, digest, projectId, repositoryId, ownerId, resultDigest } = raw;
    if (
        typeof operationId !== "string" ||
        typeof planId !== "string" ||
        typeof digest !== "string" ||
        typeof projectId !== "string" ||
        typeof repositoryId !== "string" ||
        typeof ownerId !== "string" ||
        typeof resultDigest !== "string"
    )
        return;
    return { operationId, planId, digest, projectId, repositoryId, ownerId, resultDigest };
}

function verifyReceipt(
    cwd: string,
    receipt: RetainedSequenceReceipt,
    parent: RetainedSequenceMember,
    apply: boolean,
): SequenceReviewResult {
    const owner = receiptAuthority(cwd);
    if (
        receipt.projectId !== owner.projectId ||
        receipt.repositoryId !== owner.repositoryId ||
        receipt.ownerId !== owner.ownerId ||
        receipt.planId !== parent.planId
    ) {
        throw new Error("The retained Sequence receipt belongs to another Plan owner.");
    }
    return verifyRetainedSequenceOperationResult(
        owner.directory,
        receipt,
        parent.afterRevision,
        apply,
        receipt.resultDigest,
    );
}

const checkpointEffect = "sequence_review_prepared";
const acceptedEffect = "sequence_review_accepted";
const checkpointVersion = 1;

export function retainedSequenceCheckpoint(
    checkoutRoot: string,
    members: RetainedSequenceMember[],
    receipted: boolean,
) {
    return {
        retainedCheckoutVersion: checkpointVersion,
        checkoutRoot,
        receipted,
        plans: members.map((member) => ({ ...member })),
    };
}

export function isRetainedSequenceJournal(record: TransitionJournalRecord): boolean {
    return (
        !record.packageSource &&
        (record.operation === "sequence_review_approved" || record.operation === "sequence_review_feedback") &&
        Array.isArray(record.completedEffects) &&
        record.completedEffects.some(
            (entry) =>
                entry?.effect === checkpointEffect &&
                entry.proof &&
                typeof entry.proof === "object" &&
                "retainedCheckoutVersion" in entry.proof,
        )
    );
}

function retainedSequenceMember(raw: JsonValue): RetainedSequenceMember | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const { planName, planId, before, beforeRevision, after, afterRevision } = raw;
    if (
        typeof planName !== "string" ||
        typeof planId !== "string" ||
        typeof before !== "string" ||
        typeof beforeRevision !== "string" ||
        typeof after !== "string" ||
        typeof afterRevision !== "string" ||
        !planId
    )
        return;
    return { planName, planId, before, beforeRevision, after, afterRevision };
}

function checkedMembers(record: TransitionJournalRecord) {
    if (record.state !== "applying" && record.state !== "committed") return;
    const proofs = record.completedEffects?.filter((entry) => entry?.effect === checkpointEffect);
    if (proofs?.length !== 1 || proofs[0].proof?.retainedCheckoutVersion !== checkpointVersion) return;
    const { plans, checkoutRoot, receipted } = proofs[0].proof;
    if (typeof checkoutRoot !== "string" || typeof receipted !== "boolean") return;
    if (!Array.isArray(plans) || plans.length < 2) return;
    const members = plans.map(retainedSequenceMember);
    if (members.some((member) => !member)) return;
    const complete = members.filter((member): member is RetainedSequenceMember => Boolean(member));
    if (
        complete[0].planName !== record.planName ||
        new Set(complete.map((member) => member.planName)).size !== complete.length ||
        new Set(complete.map((member) => member.planId)).size !== complete.length
    )
        return;
    const resources = record.resources;
    if (
        !Array.isArray(resources) ||
        resources.length !== complete.length + 1 ||
        resources.some((resource) => resource?.root) ||
        !resources.some((resource) => resource?.kind === "catalog" && !resource.id) ||
        complete.some(({ planName }) => !resources.some((item) => item?.kind === "plan" && item.id === planName))
    )
        return;
    const accepted = record.completedEffects?.filter((entry) => entry?.effect === acceptedEffect) || [];
    if (
        accepted.length > 1 ||
        (record.state === "committed" && !accepted.length) ||
        (accepted.length === 1 &&
            (accepted[0].proof?.retainedCheckoutVersion !== checkpointVersion ||
                JSON.stringify(accepted[0].proof.planIds) !== JSON.stringify(complete.map(({ planId }) => planId))))
    )
        return;
    const receipt = checkedReceipt(accepted[0]?.proof?.receipt);
    if (accepted.length === 1 && Boolean(receipt) !== receipted) return;
    return { checkoutRoot, complete, accepted: accepted.length === 1, receipt };
}

function bindRetainedReceipt(cwd: string, intent: BatchOperationIntent, parent: RetainedSequenceMember) {
    const { directory, ...owner } = receiptAuthority(cwd);
    const path = operationReceiptResultPath(directory, intent.operationId, "sequence-review-results");
    if (currentOperationReceiptResultPath("sequence-review-results") !== path)
        throw new Error("The Sequence operation does not belong to this checkout's receipt store.");
    const receipt = { ...intent, ...owner, resultDigest: operationHash(readFileSync(path, "utf8")) };
    verifyReceipt(cwd, receipt, parent, false);
    return receipt;
}

export function retainedSequenceAccepted(
    cwd: string,
    members: RetainedSequenceMember[],
    operationId?: string,
    intent?: BatchOperationIntent,
) {
    const receipt = intent && bindRetainedReceipt(cwd, intent, members[0]);
    return {
        retainedCheckoutVersion: checkpointVersion,
        planIds: members.map(({ planId }) => planId),
        ...(operationId !== undefined && { toolCallId: operationId }),
        ...(receipt && { receipt }),
    };
}

export function finishRetainedSequenceReceipt(
    cwd: string,
    receipt: RetainedSequenceReceipt,
    parent: RetainedSequenceMember,
): void {
    verifyReceipt(cwd, receipt, parent, true);
}

export function retainedSequenceResources(names: string[]) {
    return [{ kind: "catalog" as const }, ...names.map((id) => ({ kind: "plan" as const, id }))];
}

export async function retainedSequenceMemberPath(cwd: string, planName: string): Promise<string> {
    const { name, segments } = canonicalizeStoredPlanName(planName);
    if (name !== planName) throw new Error(`Invalid retained Sequence member ${planName}.`);
    const relative = join(PLANS_DIR_NAME, ...segments) + ".md";
    const path = resolve(cwd, relative);
    const root = await realpath(cwd);
    if ((await realpath(dirname(path))) !== dirname(join(root, relative))) {
        throw new Error(`The retained checkout path changed for ${planName}.`);
    }
    return path;
}

async function verifySavedMember(member: RetainedSequenceMember): Promise<void> {
    const { name } = canonicalizeStoredPlanName(member.planName);
    const [before, after] = await Promise.all([
        parsePlanTextStrict(member.before, member.planName),
        parsePlanTextStrict(member.after, member.planName),
    ]);
    if (
        name !== member.planName ||
        before.kind !== "loaded" ||
        after.kind !== "loaded" ||
        before.attrs.planId !== member.planId ||
        after.attrs.planId !== member.planId ||
        before.revision !== member.beforeRevision ||
        after.revision !== member.afterRevision
    )
        throw new Error(`The saved Sequence proof is incomplete for ${member.planName}.`);
}

async function observeMember(cwd: string, member: RetainedSequenceMember) {
    await verifySavedMember(member);
    const path = await retainedSequenceMemberPath(cwd, member.planName);
    const current = await readExactRetainedPlanMarkdown(path);
    if (current.kind !== "read" || (current.markdown !== member.before && current.markdown !== member.after))
        throw new Error(`The saved bytes or identity changed for ${member.planName}. Preserve the current checkout.`);
    return {
        path,
        revision: current.markdown === member.before ? member.beforeRevision : member.afterRevision,
    };
}

/** Check the whole family before writing any member, then CAS each restored generation. */
export async function rollbackRetainedSequenceMembers(
    cwd: string,
    members: RetainedSequenceMember[],
    apply: boolean,
): Promise<void> {
    const observations = await Promise.all(members.map((member) => observeMember(cwd, member)));
    if (!apply) return;
    for (const [index, member] of members.entries()) {
        const { path, revision } = observations[index];
        if (revision === member.beforeRevision) continue;
        await writeExactRetainedPlanMarkdown(path, member.before, revision);
    }
    await proveRetainedSequenceMembers(cwd, members, "before");
}

export async function proveRetainedSequenceMembers(
    cwd: string,
    members: RetainedSequenceMember[],
    destination: "before" | "after",
): Promise<void> {
    for (const member of members) {
        const { revision } = await observeMember(cwd, member);
        if (revision !== member[`${destination}Revision`]) {
            throw new Error(`The saved decision changed for ${member.planName}.`);
        }
    }
}

/** Reconcile verified checkout journals; a diagnostic scan observes without acquiring write locks. */
export async function reconcileRetainedSequenceJournal(
    cwd: string,
    record: TransitionJournalRecord,
    apply: boolean,
): Promise<{ resolvable: boolean; resolved?: boolean; reason: string; review?: SequenceReviewResult } | undefined> {
    if (!isRetainedSequenceJournal(record)) return;
    const id = record.transitionId;
    const checked = checkedMembers(record);
    const invalid = { resolvable: false, reason: "The retained Sequence checkpoint cannot verify every Plan." };
    if (!id || !checked || !/^[a-f0-9-]{36}$/.test(id)) return invalid;
    const settle = async () => {
        try {
            const current = apply
                ? (await listTransitionRecoveryRecords(cwd, { diagnostic: true })).find(
                      (entry) => entry.transitionId === id,
                  )
                : record;
            if (!current) return { resolvable: true, resolved: true, reason: "The Sequence journal already settled." };
            const latest = checkedMembers(current);
            if (
                !isRetainedSequenceJournal(current) ||
                !latest ||
                latest.checkoutRoot !== (await realpath(cwd)) ||
                JSON.stringify(latest.complete) !== JSON.stringify(checked.complete) ||
                activeTransitionIds().has(id)
            )
                return invalid;
            if (latest.receipt) verifyReceipt(cwd, latest.receipt, latest.complete[0], false);
            if (latest.accepted) {
                // Acceptance records a complete decision. Later editor generations own their own bytes.
                await Promise.all(latest.complete.map(verifySavedMember));
            } else {
                await rollbackRetainedSequenceMembers(cwd, latest.complete, apply);
            }
            const review = apply && latest.receipt && verifyReceipt(cwd, latest.receipt, latest.complete[0], true);
            if (apply) await removeJournal(cwd, id);
            return {
                resolvable: true,
                ...(apply && { resolved: true }),
                ...(review && { review }),
                reason: latest.accepted
                    ? "Accepted Sequence decision verified"
                    : "Interrupted Sequence writes can be restored",
            };
        } catch (error) {
            return { resolvable: false, reason: error instanceof Error ? error.message : String(error) };
        }
    };
    return apply
        ? await withOrderedTransitionResources(
              cwd,
              retainedSequenceResources(checked.complete.map(({ planName }) => planName)),
              settle,
          )
        : await settle();
}

/** Settle only the exact operation that the authenticated reviewer is retrying. */
export async function recoverRetainedSequenceReviewReceipt(cwd: string, intent: BatchOperationIntent) {
    const candidates = await listTransitionRecoveryRecords(cwd, { diagnostic: true });
    const record = candidates.find((candidate) => {
        if (!isRetainedSequenceJournal(candidate)) return false;
        const receipt = checkedMembers(candidate)?.receipt;
        return (
            receipt?.operationId === intent.operationId &&
            receipt.planId === intent.planId &&
            receipt.digest === intent.digest
        );
    });
    if (!record) return;
    return (await reconcileRetainedSequenceJournal(cwd, record, true))?.review;
}

/** Settle the accepted checkout decision for this parent before consulting its approval authority. */
export async function recoverAcceptedRetainedSequenceForParent(
    cwd: string,
    planId: string,
    planName: string,
): Promise<void> {
    await withOrderedTransitionResources(cwd, [{ kind: "catalog" }], async () => {
        const records = (await listTransitionRecoveryRecords(cwd, { diagnostic: true })).filter((record) => {
            if (record.planName !== planName || !isRetainedSequenceJournal(record)) return false;
            const checked = checkedMembers(record);
            return checked?.accepted && checked.complete[0].planId === planId && checked.receipt?.planId === planId;
        });
        if (records.length > 1) throw new Error("The accepted Sequence decision needs recovery.");
        const [record] = records;
        if (!record) return;
        const recovered = await reconcileRetainedSequenceJournal(cwd, record, true);
        if (!recovered?.resolved)
            throw new Error(recovered?.reason ?? "The accepted Sequence decision is unavailable.");
    });
}

import {
    recordCommittedCheckoutTransition,
    type CommittedCheckoutTransition,
} from "@runwield/workflow-metrics-journal/checkout-transition";
import { checkoutPlanAccess } from "./checkout-access.ts";
import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { loadPlanActionEvidence } from "./workflow-action-observations.ts";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { readPlanActionWorktreeEvidence } from "@runwield/project-runtime/retained-registry";
import { AsyncLocalStorage } from "node:async_hooks";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { readExactRetainedPlanMarkdown, writeExactRetainedPlanMarkdown } from "./checkout-markdown.ts";
import { withOrderedTransitionResources } from "./checkout-locks.ts";
import { readCheckoutPlan } from "./checkout-plan-read.ts";
import { assertSharedPlanWriteAllowed, SharedPlanLockError } from "./collaboration-lock.ts";
import { stripRuntimeFields } from "./controller-state.ts";
import {
    canonicalizeStoredPlanName,
    compareChildPlansByOrder,
    getPlanRevisionForText,
    injectFrontMatter,
    isSequencePlan,
    parsePlanFrontMatter,
    planDocumentMarkdown,
    resolvePlanExecutionPolicy,
    resolveSiblingChildPlanDependencyStates,
} from "./format.ts";
import { plans } from "./index.ts";
import type { ProjectStoreIdentity } from "@runwield/projects";
import {
    buildPlanEventUpdates,
    reopensReviewOnEdit,
    type PlanSequenceDocumentDecision,
    type SequenceReviewDecision,
} from "./lifecycle.ts";
import {
    sameReviewControllerEvidence,
    sequenceApprovalMeaning,
    sequenceMemberStillMatches,
    sequenceReviewBody,
    sequenceReviewFreshness,
    type SequenceApprovalObservation,
    type SequenceReviewDocument,
} from "./live-review.ts";
import { selectedPackage, updatePackageWorkflowMetadata } from "./lifecycle-metadata.ts";
import {
    captureBatchOperation,
    retainSequenceOperationResult,
    type SequenceReviewResult,
} from "./operation-receipts.ts";
import { listPlanPackages } from "./package-storage.ts";
import type { PlanTextLoaded } from "./project-plan-catalog.ts";
import { projectPlanDocuments } from "./project-plan-documents.ts";
import { projectPlanFiles, type ReviewDocumentEquivalence } from "./project-plan-files.ts";
import { currentPackageSelection, samePackageWorkflowOwner } from "./project-workflow-scope.ts";
import { resolvePlanQuestions } from "./questions.ts";
import { loadReviewFeedbackImages } from "./review-images.ts";
import { reviewSourceStillMatches } from "./review-markdown.ts";
import {
    activeTransitionIds,
    compactError,
    listTransitionRecoveryRecords,
    removeJournal,
    retireCommittedTransition,
    runSequenceReviewTransition,
    unresolvedTransitionMessage,
    withActiveTransition,
    writeJournal,
    type TransitionJournalEffect,
} from "./transition-journal.ts";
import {
    finishRetainedSequenceReceipt,
    proveRetainedSequenceMembers,
    reconcileRetainedSequenceJournal,
    recoverRetainedSequenceReviewReceipt,
    retainedSequenceAccepted,
    retainedSequenceCheckpoint,
    retainedSequenceMemberPath,
    retainedSequenceResources,
    rollbackRetainedSequenceMembers,
    type RetainedSequenceMember,
} from "./retained-sequence-journal.ts";

const UNSTARTED = new Set(["draft", "approved", "ready_for_work", "ready_for_decomposition"]);

/** The documents are readable, but their current family cannot authorize the former review. */
export class SequenceFamilyChangedError extends Error {}

interface SequenceExecutionAdmission {
    owner: ProjectStoreIdentity;
    planId: string;
    operationId: string;
}

const executionAdmission = new AsyncLocalStorage<SequenceExecutionAdmission>();

/** Keep the checked family authority available until its selected attempt is reserved. */
export function withSequenceExecutionInput<Result>(
    admission: SequenceExecutionAdmission,
    run: () => Promise<Result>,
): Promise<Result> {
    return executionAdmission.run(admission, run);
}

/** Use current equivalent bytes only for the attempt admitted by the Sequence owner. */
export function isAdmittedSequenceExecutionInput(planId: string, attemptId: string): boolean {
    const source = executionAdmission.getStore();
    const current = currentPackageSelection()?.identity;
    return Boolean(
        source &&
        current &&
        samePackageWorkflowOwner(source.owner, current) &&
        source.planId === planId &&
        source.operationId === attemptId,
    );
}

type SequenceMember = PlanTextLoaded & { name: string };
type SequenceMemberIdentity = Pick<SequenceMember, "name" | "attrs">;

export function assertSequenceMemberAvailable(plan: SequenceMemberIdentity): void {
    assertSharedPlanWriteAllowed(plan.attrs);
    if (!UNSTARTED.has(plan.attrs.status) || plan.attrs.worktreeId) {
        throw new SequenceFamilyChangedError(
            `Plan ${plan.name} has already started or is on hold. Use its ordinary review/recovery flow.`,
        );
    }
}

export function assertSequenceMembers(
    planName: string,
    parent: SequenceMemberIdentity,
    children: SequenceMemberIdentity[],
): void {
    if (!isSequencePlan(parent.attrs))
        throw new SequenceFamilyChangedError("Grouped review requires PROJECT type: sequence.");
    if (!children.length)
        throw new SequenceFamilyChangedError(
            "Write every child Plan before submitting the Sequence; it has no children.",
        );
    let previousOrder = 0;
    const identities = new Set<string>(parent.attrs.planId ? [parent.attrs.planId] : []);
    const earlier = new Set<string>();
    for (const child of children) {
        if (child.attrs.classification !== "PLANNED_CHANGE") {
            throw new SequenceFamilyChangedError(
                `Sequence child ${child.name} must be a PLANNED_CHANGE, not another PROJECT.`,
            );
        }
        const order = child.attrs.order;
        if (!Number.isInteger(order) || order === undefined || order <= previousOrder) {
            throw new SequenceFamilyChangedError(
                `Sequence child ${child.name} needs a unique positive order matching execution order.`,
            );
        }
        previousOrder = order;
        if (child.attrs.planId && identities.has(child.attrs.planId))
            throw new SequenceFamilyChangedError("Duplicate Plan ID in Sequence.");
        if (child.attrs.planId) identities.add(child.attrs.planId);
        const dependencies = resolveSiblingChildPlanDependencyStates(
            planName,
            child.attrs.dependencies || [],
            children,
        );
        if (dependencies.some((dependency) => !dependency.planName || !earlier.has(dependency.planName))) {
            throw new SequenceFamilyChangedError(
                `Child ${child.name} has a missing, ambiguous or forward dependency. Depend only on earlier children.`,
            );
        }
        earlier.add(child.name);
    }
}

async function packageSequenceMembers(planName: string): Promise<SequenceMember[]> {
    const selection = currentPackageSelection()!;
    const owner = projectPlanFiles.forOwner(selection.identity);
    const requireMember = async (name: string): Promise<SequenceMember> => {
        const plan = await owner.readActiveWorkflowByName(name);
        if (plan.kind === "not_found") {
            throw new SequenceFamilyChangedError(
                `Plan not found: ${name}. Write every child before submitting the Sequence.`,
            );
        }
        const member = { ...plan, name };
        assertSequenceMemberAvailable(member);
        return member;
    };
    const parent = await requireMember(planName);
    if (!isSequencePlan(parent.attrs))
        throw new SequenceFamilyChangedError("Grouped review requires PROJECT type: sequence.");
    const catalog = await listPlanPackages(selection.identity);
    if (catalog.issues.length) throw new Error(catalog.issues[0].message);
    const children = (
        await Promise.all(
            catalog.packages
                .filter((plan) => plan.metadata.parentPlanId === parent.attrs.planId)
                .map(({ metadata: { name } }) =>
                    owner.readWorkflow(name, selection).then((plan) => ({ ...plan, name })),
                ),
        )
    ).sort(compareChildPlansByOrder);
    const members: SequenceMember[] = [];
    for (const child of children) members.push(await requireMember(child.name));
    assertSequenceMembers(planName, parent, members);
    return [parent, ...members];
}

/** Read the family while the caller holds its canonical catalog admission. */
async function readPackageSequenceDocuments(cwd: string, planName: string): Promise<SequenceReviewDocument[]> {
    const selection = currentPackageSelection()!;
    const owner = projectPlanFiles.forOwner(selection.identity);
    return await withProjectRuntimeReadScope(async () => {
        const documents: SequenceReviewDocument[] = [];
        for (const member of await packageSequenceMembers(planName)) {
            const planId = member.attrs.planId;
            if (!planId) throw new Error("Plan action evidence check failed.");
            if (await checkoutPlanAccess.readExecutionAttemptId(cwd, planId))
                throw new SequenceFamilyChangedError(`Plan ${member.name} has an execution attempt; use recovery.`);
            const registry = await readPlanActionWorktreeEvidence(cwd, planId);
            if (registry.kind !== "ok")
                throw new Error(
                    /[/\\]|[A-Za-z]:/.test(registry.message) ? "Plan action evidence check failed." : registry.message,
                );
            if (registry.live)
                throw new SequenceFamilyChangedError(`Plan ${member.name} has an execution attempt; use recovery.`);
            const resource = await owner.readResource({ planId });
            if (resource.readAvailability?.kind === "pending")
                throw new Error(
                    resource.readAvailability.message ||
                        "Workflow details pending. Load this Plan to prepare its workflow.",
                );
            const policy = resolvePlanExecutionPolicy(member.attrs);
            if (documents.length && !policy.ok)
                throw new SequenceFamilyChangedError(`Invalid child policy: ${policy.error}`);
            documents.push({
                planId,
                planName: member.name,
                planPath: member.path,
                plan: member.markdown,
                revision: member.revision,
                frontmatter: member.attrs,
                ...(policy.ok && {
                    executionAgent: policy.policy.executionAgent,
                    collaborationRecommendation: policy.policy.collaborationRecommendation,
                }),
            });
        }
        return documents;
    });
}

/** Capture the complete package review set and the retained input for each tab. */
export async function snapshotPackageSequenceReview(cwd: string, planName: string): Promise<SequenceReviewDocument[]> {
    const selection = currentPackageSelection()!;
    const owner = projectPlanFiles.forOwner(selection.identity);
    return await owner.withFamilyLocks(
        [planName],
        async () => {
            const documents = await readPackageSequenceDocuments(cwd, planName);
            const snapshots: SequenceReviewDocument[] = [];
            for (const document of documents) {
                const input = await owner.captureReviewInput(document.planName, selection);
                const packageInput = {
                    ...input,
                    reviewDocumentsRevision: await owner.reviewInputDocumentsRevision(input),
                    reviewWorkflowRevision: await owner.reviewWorkflowRevision(document.planName, selection),
                };
                const reviewed = { ...document, packageInput };
                snapshots.push({ ...reviewed, reviewRevision: sequenceReviewFreshness(reviewed) });
            }
            return snapshots;
        },
        selection,
    );
}

/** Observe current review meaning under the caller's admission without freezing new inputs. */
export async function observePackageSequenceApproval(
    cwd: string,
    planName: string,
): Promise<SequenceApprovalObservation[]> {
    const selection = currentPackageSelection()!;
    const owner = projectPlanFiles.forOwner(selection.identity);
    const documents = await readPackageSequenceDocuments(cwd, planName);
    return await Promise.all(
        documents.map(async (document) => ({
            document,
            packageDocuments: await owner.observeReviewDocuments(document.planName, selection),
        })),
    );
}

async function retainedChildNames(cwd: string, parent: string) {
    return (await checkoutPlanDocuments.open(cwd).children(parent)).map(({ name }) => name);
}

/** Hold the retained catalog and every current member while preparing or capturing the Sequence. */
export async function withRetainedSequenceMembers<Result>(
    cwd: string,
    planName: string,
    run: (lockedNames: string[]) => Promise<Result>,
): Promise<Result> {
    const { name } = canonicalizeStoredPlanName(planName);
    return await withOrderedTransitionResources(cwd, [{ kind: "catalog" }], async () => {
        const names = [name, ...(await retainedChildNames(cwd, name))];
        return await withOrderedTransitionResources(cwd, retainedSequenceResources(names), () => run(names));
    });
}

/** Freeze retained checkout documents while the catalog and every current member are locked. */
export async function snapshotRetainedSequenceReview(cwd: string, planName: string): Promise<SequenceReviewDocument[]> {
    const { name } = canonicalizeStoredPlanName(planName);
    return await withRetainedSequenceMembers(cwd, name, (names) => captureRetainedSequenceReview(cwd, name, names));
}

async function captureRetainedSequenceReview(
    cwd: string,
    planName: string,
    lockedNames: string[],
): Promise<SequenceReviewDocument[]> {
    return await withProjectRuntimeReadScope(async () => {
        const names = [planName, ...(await retainedChildNames(cwd, planName))];
        if (names.length !== lockedNames.length || names.some((name, index) => name !== lockedNames[index]))
            throw new SequenceFamilyChangedError("Sequence membership or order changed. Refresh the complete review.");
        const members: SequenceMember[] = [];
        for (const name of names) {
            const plan = await readCheckoutPlan(cwd, name);
            if (plan.kind !== "loaded") {
                if (plan.kind === "malformed" || plan.kind === "unreadable") throw plan.error;
                if (plan.kind === "not_file") throw new Error(plan.message);
                throw new SequenceFamilyChangedError(
                    `Plan not found: ${name}. Write every child before submitting the Sequence.`,
                );
            }
            const member = { ...plan, name };
            assertSequenceMemberAvailable(member);
            members.push(member);
        }
        assertSequenceMembers(planName, members[0], members.slice(1));
        const documents: SequenceReviewDocument[] = [];
        for (const member of members) {
            const observed = await loadPlanActionEvidence(cwd, member.attrs.planId || member.name);
            if (observed.kind !== "success") throw new Error(observed.message);
            const worktree = observed.evidence;
            if (worktree.planId !== member.attrs.planId)
                throw new SequenceFamilyChangedError(
                    `Plan ${member.name} changed identity while opening the Sequence review.`,
                );
            if (worktree.worktree.kind !== "none")
                throw new SequenceFamilyChangedError(`Plan ${member.name} has an execution attempt; use recovery.`);
            const policy = resolvePlanExecutionPolicy(member.attrs);
            if (documents.length && !policy.ok)
                throw new SequenceFamilyChangedError(`Invalid child policy: ${policy.error}`);
            const document: SequenceReviewDocument = {
                planId: worktree.planId,
                planName: member.name,
                planPath: member.path,
                plan: planDocumentMarkdown(member.markdown),
                revision: member.revision,
                frontmatter: member.attrs,
                ...(policy.ok
                    ? {
                          executionAgent: policy.policy.executionAgent,
                          collaborationRecommendation: policy.policy.collaborationRecommendation,
                      }
                    : {}),
            };
            documents.push({ ...document, reviewRevision: sequenceReviewFreshness(document) });
        }
        return documents;
    });
}

/** Compare an earlier package capture that predates review workflow digests. */
export async function assertLegacyPackageSequenceMember(
    document: SequenceReviewDocument,
    comparison: "exact" | "markdown" = "markdown",
): Promise<void> {
    const selection = currentPackageSelection()!;
    await projectPlanFiles.forOwner(selection.identity).assertManagedReviewSource(
        document.planName,
        selection,
        {
            revision: document.revision,
            controllerRevision: null,
            status: document.frontmatter.status,
            markdown: document.plan,
            input: document.packageInput!,
            currentWorktree: { kind: "none" },
        },
        comparison,
    );
}

export function sameSequenceMemberOrder(
    current: SequenceReviewDocument[],
    original: SequenceReviewDocument[],
): boolean {
    return current.length === original.length && current.every((doc, index) => doc.planId === original[index].planId);
}

export function checkSequenceDecisionTabs(
    documents: SequenceReviewDocument[],
    decision: SequenceReviewDecision,
): PlanSequenceDocumentDecision[] {
    if (decision.approved && !["run", "later"].includes(decision.approvalAction || "")) {
        throw new Error("Choose Approve & Execute or Approve for Later for this Sequence.");
    }
    if (
        !decision.documents ||
        decision.documents.length !== documents.length ||
        new Set(decision.documents.map((edit) => edit.planId)).size !== documents.length
    ) {
        throw new Error("The review must include the Sequence and every child tab.");
    }
    return decision.documents;
}

export function assertSequenceMemberDecision(
    doc: SequenceReviewDocument,
    original: SequenceReviewDocument,
    edits: PlanSequenceDocumentDecision[],
    child: boolean,
    packaged: boolean,
): void {
    if (!sequenceMemberStillMatches(doc, original)) {
        throw new Error(`Plan ${doc.planName} changed while review was open. Refresh the Sequence review.`);
    }
    const edit = edits.find((item) => item.planId === doc.planId);
    if (!edit || typeof edit.plan !== "string") throw new Error(`Missing decision for ${doc.planName}.`);
    if (!packaged && /^---\r?\n/.test(edit.plan)) {
        const edited = parsePlanFrontMatter(edit.plan).attrs;
        for (const key of [
            "planId",
            "classification",
            "type",
            "parentPlan",
            "order",
            "dependencies",
            "status",
        ] as const) {
            if (JSON.stringify(edited[key]) !== JSON.stringify(original.frontmatter[key])) {
                throw new Error(
                    `The review cannot change ${key} in ${doc.planName}. Update the saved Plans and resubmit the Sequence.`,
                );
            }
        }
    }
    if (child) {
        const policy = resolvePlanExecutionPolicy({
            ...doc.frontmatter,
            executionAgent: edit.executionAgent ?? doc.executionAgent,
            collaborationRecommendation: edit.collaborationRecommendation ?? doc.collaborationRecommendation,
        });
        if (!policy.ok) throw new Error(`Invalid policy for ${doc.planName}: ${policy.error}`);
    }
}

export async function validatePackageSequenceReviewDecision(
    cwd: string,
    documents: SequenceReviewDocument[],
    decision: SequenceReviewDecision,
): Promise<void> {
    const selection = currentPackageSelection()!;
    const owner = projectPlanFiles.forOwner(selection.identity);
    const current = await snapshotPackageSequenceReview(cwd, documents[0].planName);
    if (!sameSequenceMemberOrder(current, documents)) {
        throw new Error("Sequence membership or order changed. Refresh the complete review.");
    }
    const edits = checkSequenceDecisionTabs(documents, decision);
    for (const [index, doc] of current.entries()) {
        const original = documents[index];
        if (!original.packageInput) throw new Error("Sequence review requires complete package inputs.");
        if (!original.packageInput.reviewWorkflowRevision) await assertLegacyPackageSequenceMember(original);
        await owner.assertReviewInput(doc.planName, selection, original.packageInput, {
            kind: "sequence",
            frontMatter: original.frontmatter,
        });
        assertSequenceMemberDecision(doc, original, edits, index > 0, true);
    }
}

export interface SequenceReviewCommit {
    cwd: string;
    documents: SequenceReviewDocument[];
    decision: SequenceReviewDecision;
    toolCallId?: string;
}

type CheckedSequenceReviewCommit =
    | { rejected: SequenceReviewResult }
    | {
          parent: SequenceReviewDocument;
          decision: SequenceReviewDecision;
          edits: PlanSequenceDocumentDecision[];
      };

export function checkSequenceReviewCommit(
    documents: SequenceReviewDocument[],
    decision: SequenceReviewDecision,
): CheckedSequenceReviewCommit {
    if (decision.conversationTurn && decision.approved) decision = { ...decision, approved: false };
    const parent = documents[0];
    if (!parent || !isSequencePlan(parent.frontmatter)) throw new Error("Sequence review has no canonical container.");
    const edits = decision.documents;
    const reject = (feedback: string) => ({
        rejected: { approved: false, feedback, cancellationReason: "stale_plan_review" } satisfies SequenceReviewResult,
    });
    if (decision.approved && decision.approvalAction !== "run" && decision.approvalAction !== "later") {
        return reject("Choose Approve & Execute or Approve for Later.");
    }
    if (
        !edits ||
        edits.length !== documents.length ||
        new Set(edits.map((edit) => edit.planId)).size !== documents.length ||
        edits.some((edit) => !documents.some((doc) => doc.planId === edit.planId) || typeof edit.plan !== "string")
    ) {
        return reject("The review must include the Sequence and every child tab.");
    }
    return { parent, decision, edits };
}

/** Materialize exactly the reviewed document changes and their underlying Plan state. */
async function prepareSequenceReviewWrites(
    current: SequenceReviewDocument[],
    documents: SequenceReviewDocument[],
    decision: SequenceReviewDecision,
    edits: PlanSequenceDocumentDecision[],
    packaged: boolean,
) {
    if (!sameSequenceMemberOrder(current, documents)) {
        throw new Error("Sequence membership or order changed. Review the complete current Sequence again.");
    }
    return await Promise.all(
        current.map(async (doc, index) => {
            const original = documents[index];
            const currentBody = sequenceReviewBody(doc.plan, packaged);
            if (!sequenceMemberStillMatches(doc, original)) {
                throw new Error(`Plan ${doc.planName} changed while review was open. Refresh the Sequence review.`);
            }
            const edit = edits.find((item) => item.planId === doc.planId)!;
            const submittedPlan = edit.plan === original.plan ? doc.plan : edit.plan;
            const editedPlan = decision.approved
                ? resolvePlanQuestions(submittedPlan, edit.questionAnswers)
                : submittedPlan;
            const edited = packaged ? { body: editedPlan, attrs: doc.frontmatter } : parsePlanFrontMatter(editedPlan);
            // Membership, type, lifecycle and identity always come from canonical storage.
            let attrs = {
                ...doc.frontmatter,
                ...(!packaged && edit.plan !== original.plan && /^---\r?\n/.test(edit.plan)
                    ? stripRuntimeFields(edited.attrs)
                    : {}),
            };
            if (index > 0) {
                const policy = resolvePlanExecutionPolicy({
                    ...attrs,
                    executionAgent: edit.executionAgent ?? doc.executionAgent,
                    collaborationRecommendation: edit.collaborationRecommendation ?? doc.collaborationRecommendation,
                });
                if (!policy.ok) throw new Error(`Invalid execution policy for ${doc.planName}: ${policy.error}`);
                attrs = {
                    ...attrs,
                    executionAgent: policy.policy.executionAgent,
                    collaborationRecommendation: policy.policy.collaborationRecommendation,
                };
            }
            const meaningChanged = !reviewSourceStillMatches(
                { attrs, body: edited.body },
                doc.frontmatter,
                currentBody,
            );
            if (
                (!decision.conversationTurn &&
                    (attrs.status === "ready_for_work" || attrs.status === "ready_for_decomposition")) ||
                (meaningChanged && reopensReviewOnEdit(attrs.status))
            ) {
                attrs = { ...attrs, ...buildPlanEventUpdates("review_reopened", attrs.status, { triageMeta: attrs }) };
            }
            if (!decision.conversationTurn) {
                attrs = {
                    ...attrs,
                    ...buildPlanEventUpdates(decision.approved ? "review_approved" : "review_feedback", attrs.status, {
                        triageMeta: attrs,
                    }),
                };
            }
            if (decision.approved) {
                if (index === 0) {
                    attrs = {
                        ...attrs,
                        ...buildPlanEventUpdates("epic_readiness_passed", attrs.status, { triageMeta: attrs }),
                    };
                    attrs = {
                        ...attrs,
                        ...buildPlanEventUpdates("decomposition_finalized", attrs.status, { triageMeta: attrs }),
                    };
                } else {
                    attrs = {
                        ...attrs,
                        ...buildPlanEventUpdates("readiness_passed", attrs.status, { triageMeta: attrs }),
                    };
                }
            }
            const markdown =
                decision.conversationTurn && submittedPlan === doc.plan
                    ? doc.plan
                    : packaged
                      ? edited.body
                      : planDocumentMarkdown(injectFrontMatter(edited.body, attrs));
            return { doc, markdown, attrs, revision: await getPlanRevisionForText(markdown) };
        }),
    );
}

type SequenceReviewWrites = Awaited<ReturnType<typeof prepareSequenceReviewWrites>>;

function sequenceReviewPreparedProof(writes: SequenceReviewWrites) {
    return {
        plans: writes.map(({ doc, markdown, revision }) => ({
            planName: doc.planName,
            before: doc.plan,
            beforeRevision: doc.revision,
            after: markdown,
            afterRevision: revision,
        })),
    };
}

async function prepareSequenceReviewResult(
    { cwd, documents, decision }: SequenceReviewCommit,
    edits: PlanSequenceDocumentDecision[],
    writes: SequenceReviewWrites,
    approvedDocuments: SequenceApprovalObservation[],
): Promise<SequenceReviewResult> {
    const feedback = [
        decision.feedback,
        ...edits
            .filter((edit) => edit.feedback)
            .map((edit) => {
                const doc = documents.find((item) => item.planId === edit.planId)!;
                return `## ${doc.planName} (${doc.planId})\n${edit.feedback}`;
            }),
    ]
        .filter(Boolean)
        .join("\n\n");
    const images = (await Promise.all(edits.map((edit) => loadReviewFeedbackImages(edit, cwd)))).flat();
    const [parent, first] = writes;
    const execute = decision.approved && decision.approvalAction === "run";
    const childPlanId = plans.identity.parse(first.doc.planId);
    if (execute && !childPlanId) throw new Error("First Sequence child has no saved Plan ID.");
    const approvalOperationId = decision.approved ? captureBatchOperation()?.operationId : undefined;
    return {
        approved: decision.approved === true,
        ...(decision.conversationTurn && { conversationTurn: true }),
        feedback,
        approvalAction: decision.approvalAction,
        revision: parent.revision,
        ...(approvalOperationId && { approvalOperationId }),
        ...(execute && {
            approvalMembers: writes.map(({ doc, revision }, index) => {
                const planId = plans.identity.parse(doc.planId);
                if (!planId) throw new Error(`Sequence member ${doc.planName} has no saved Plan ID.`);
                const observation = approvedDocuments[index];
                const meaningVersion = observation.packageDocuments ? "reviewed-markdown" : undefined;
                return {
                    planId,
                    planName: doc.planName,
                    revision,
                    meaning: sequenceApprovalMeaning(observation, meaningVersion),
                    ...(meaningVersion && { meaningVersion }),
                };
            }),
        }),
        workflowOutcome: {
            outcome: execute
                ? "approved_execute"
                : decision.approved
                  ? "saved"
                  : decision.conversationTurn
                    ? "conversation"
                    : "feedback",
            planName: execute ? first.doc.planName : parent.doc.planName,
            triageMeta: execute ? first.attrs : parent.attrs,
            ...(execute && childPlanId && { approval: { planId: childPlanId, revision: first.revision } }),
            feedback,
            ...(images.length ? { images } : {}),
        },
    };
}

/** Commit against the original checkout while observing its membership and attempt evidence under locks. */
async function commitRetainedSequenceReview(request: SequenceReviewCommit): Promise<PackageSequenceReviewResult> {
    const { cwd, documents, toolCallId } = request;
    const intent = captureBatchOperation();
    if (intent) {
        const review = await recoverRetainedSequenceReviewReceipt(cwd, intent);
        if (review) return { review };
    }
    const checked = checkSequenceReviewCommit(documents, request.decision);
    if ("rejected" in checked) return { review: checked.rejected };
    const { parent, decision, edits } = checked;
    const names = documents.map(({ planName }) => planName);
    const resources = retainedSequenceResources(names);
    const transitionId = crypto.randomUUID();
    const operation = decision.approved ? "sequence_review_approved" : "sequence_review_feedback";
    const affectsReview = (record: Awaited<ReturnType<typeof listTransitionRecoveryRecords>>[number]) =>
        !activeTransitionIds().has(String(record.transitionId || "")) &&
        (record.planName === parent.planName ||
            (Array.isArray(record.resources) &&
                record.resources.some((item) => item?.kind === "plan" && names.includes(item.id || ""))));
    for (const record of (await listTransitionRecoveryRecords(cwd)).filter(affectsReview)) {
        await reconcileRetainedSequenceJournal(cwd, record, true);
    }
    return await withActiveTransition(transitionId, () =>
        withOrderedTransitionResources(cwd, resources, async () => {
            const blocked = (await listTransitionRecoveryRecords(cwd)).find(affectsReview);
            if (blocked) {
                return {
                    review: {
                        approved: false,
                        feedback: unresolvedTransitionMessage(blocked, operation, parent.planName),
                        cancellationReason: "stale_plan_review",
                    },
                };
            }
            let members: RetainedSequenceMember[] | undefined;
            let prepared = false;
            let accepted = false;
            const completedEffects: TransitionJournalEffect[] = [];
            const writeState = async (state: string) =>
                await writeJournal(cwd, transitionId, {
                    version: 1,
                    transitionId,
                    operation,
                    planName: parent.planName,
                    resources,
                    state,
                    completedEffects,
                    updatedAt: new Date().toISOString(),
                });
            try {
                const current = await captureRetainedSequenceReview(cwd, parent.planName, names);
                if (!sameSequenceMemberOrder(current, documents)) {
                    throw new Error("Sequence membership or order changed. Refresh the complete review.");
                }
                for (const [index, doc] of current.entries()) {
                    assertSequenceMemberDecision(doc, documents[index], edits, index > 0, false);
                }
                const writes = await prepareSequenceReviewWrites(current, documents, decision, edits, false);
                members = await Promise.all(
                    writes.map(async ({ doc, markdown, revision }) => {
                        const path = await retainedSequenceMemberPath(cwd, doc.planName);
                        if (path !== resolve(doc.planPath)) {
                            throw new Error(`The retained checkout path changed for ${doc.planName}.`);
                        }
                        const source = await readExactRetainedPlanMarkdown(path);
                        if (source.kind !== "read") throw new Error(`The saved Plan ${doc.planName} is unavailable.`);
                        return {
                            planName: doc.planName,
                            planId: doc.planId,
                            before: source.markdown,
                            beforeRevision: doc.revision,
                            after: decision.conversationTurn && markdown === doc.plan ? source.markdown : markdown,
                            afterRevision: decision.conversationTurn && markdown === doc.plan ? doc.revision : revision,
                        };
                    }),
                );
                await proveRetainedSequenceMembers(cwd, members, "before");
                completedEffects.push({
                    effect: "sequence_review_prepared",
                    proof: retainedSequenceCheckpoint(await realpath(cwd), members, Boolean(intent)),
                    completedAt: new Date().toISOString(),
                });
                await writeState("applying");
                prepared = true;
                for (const member of members) {
                    if (member.beforeRevision === member.afterRevision) continue;
                    await writeExactRetainedPlanMarkdown(
                        await retainedSequenceMemberPath(cwd, member.planName),
                        member.after,
                        member.beforeRevision,
                    );
                }
                for (const [index, write] of writes.entries()) write.revision = members[index].afterRevision;
                const updated = await captureRetainedSequenceReview(cwd, parent.planName, names);
                if (!sameSequenceMemberOrder(updated, documents)) {
                    throw new Error("Sequence membership or order changed before acceptance.");
                }
                for (const [index, doc] of updated.entries()) {
                    if (!sameReviewControllerEvidence(doc.frontmatter, writes[index].doc.frontmatter)) {
                        throw new Error(`Workflow evidence changed for ${doc.planName} before acceptance.`);
                    }
                }
                await proveRetainedSequenceMembers(cwd, members, "after");
                const result = await prepareSequenceReviewResult(
                    { ...request, decision },
                    edits,
                    writes,
                    updated.map((document) => ({ document })),
                );
                retainSequenceOperationResult(result);
                const proof = retainedSequenceAccepted(cwd, members, intent?.operationId ?? toolCallId, intent);
                completedEffects.push({
                    effect: "sequence_review_accepted",
                    proof,
                    completedAt: new Date().toISOString(),
                });
                await writeState("applying");
                accepted = true;
                await writeState("committed");
                if (proof.receipt) finishRetainedSequenceReceipt(cwd, proof.receipt, members[0]);
                await retireCommittedTransition(cwd, transitionId, completedEffects);
                return { review: result, commit: { transitionId, operation, planId: parent.planId } };
            } catch (error) {
                if (error instanceof SharedPlanLockError && !members) throw error;
                let recoveryRequired = accepted;
                if (members && prepared && !accepted) {
                    try {
                        await rollbackRetainedSequenceMembers(cwd, members, true);
                    } catch {
                        recoveryRequired = true;
                    }
                }
                if (!recoveryRequired) await removeJournal(cwd, transitionId);
                const feedback = compactError(error);
                return {
                    review: {
                        approved: false,
                        feedback,
                        cancellationReason: "stale_plan_review",
                        ...(recoveryRequired && { recoveryRequired: { message: feedback, entryIds: [transitionId] } }),
                    },
                };
            }
        }),
    );
}

interface SequenceTransitionOutcome {
    status: string;
    message?: string;
    transitionId: string;
}

export function sequenceReviewCommitResult(
    transition: SequenceTransitionOutcome,
    result: SequenceReviewResult,
): SequenceReviewResult {
    if (transition.status === "committed") return result;
    const feedback = transition.message || "Sequence approval could not finish. Review the current Plans again.";
    return {
        approved: false,
        feedback,
        cancellationReason: "stale_plan_review",
        ...(transition.status === "needs_recovery"
            ? { recoveryRequired: { message: feedback, entryIds: [transition.transitionId] } }
            : {}),
    };
}

interface PackageSequenceReviewResult {
    review: SequenceReviewResult;
    commit?: Omit<CommittedCheckoutTransition, "planName">;
}

/** Commit one review against the admitted owner's complete Sequence under its Plan and catalog locks. */
async function commitPackageSequenceReview(request: SequenceReviewCommit): Promise<PackageSequenceReviewResult> {
    const { cwd, documents, toolCallId } = request;
    const checked = checkSequenceReviewCommit(documents, request.decision);
    if ("rejected" in checked) return { review: checked.rejected };
    const { parent, decision, edits } = checked;
    const selection = currentPackageSelection();
    if (!selection) throw new Error("Sequence review requires an admitted Plan.");
    const owner = projectPlanFiles.forOwner(selection.identity);
    const documentsOwner = projectPlanDocuments.forOwner(selection.identity);
    const planNames = documents.map((doc) => doc.planName);
    let result: SequenceReviewResult = { approved: false };
    const transition = await runSequenceReviewTransition({
        projectRoot: cwd,
        planName: parent.planName,
        approved: decision.approved === true,
        planNames,
        decide: async ({ markEffect }) => {
            await validatePackageSequenceReviewDecision(cwd, documents, decision);
            const current = await snapshotPackageSequenceReview(cwd, parent.planName);
            const writes = await prepareSequenceReviewWrites(current, documents, decision, edits, true);
            // The complete before/after set is durable before the first member write.
            await markEffect("sequence_review_prepared", sequenceReviewPreparedProof(writes));
            for (const write of writes) {
                if (decision.conversationTurn && write.markdown === write.doc.plan) continue;
                await documentsOwner.saveReviewedPlanDocument(
                    write.doc.planName,
                    write.doc.plan,
                    write.markdown,
                    selection,
                );
            }
            // Every reviewed document lands before its approval metadata. Permit only these context changes.
            const equivalence: ReviewDocumentEquivalence = {
                kind: "sequence",
                frontMatter: parent.frontmatter,
                editedContexts: writes.map(({ doc, markdown }) => ({ planId: doc.planId, text: markdown })),
            };
            for (const [index, write] of writes.entries()) {
                await owner.assertReviewInput(
                    write.doc.planName,
                    selection,
                    documents[index].packageInput!,
                    equivalence,
                );
            }
            for (const [index, write] of writes.entries()) {
                if (decision.conversationTurn && write.markdown === write.doc.plan) continue;
                const { planName } = write.doc;
                const selected = await selectedPackage(planName);
                const writeRevision = (await owner.readWorkflow(planName, selection)).revision;
                const definition = {
                    ...selected.metadata.definition,
                    status: write.attrs.status,
                    ...(typeof write.attrs.executionAgent === "string"
                        ? { executionAgent: write.attrs.executionAgent }
                        : {}),
                    ...(typeof write.attrs.collaborationRecommendation === "string"
                        ? { collaborationRecommendation: write.attrs.collaborationRecommendation }
                        : {}),
                };
                const input = await owner.captureReviewInput(planName, selection, definition);
                await owner.assertReviewInput(planName, selection, documents[index].packageInput!, equivalence);
                await updatePackageWorkflowMetadata(
                    planName,
                    write.attrs,
                    writeRevision,
                    {
                        review: decision.approved ? input : undefined,
                        readiness: decision.approved ? input : undefined,
                    },
                    decision.approved ? "approved" : undefined,
                );
            }
            // The receipt identifies the stored Plan generation, including when a reply leaves its text untouched.
            for (const write of writes) {
                const { planName } = write.doc;
                const updated = await owner.readActiveWorkflowByName(planName);
                if (updated.kind !== "loaded") throw new Error(`Plan ${planName} disappeared during the review write.`);
                write.revision = updated.revision;
            }
            await markEffect("sequence_review_prepared", {
                plans: writes.map((write) => ({
                    planName: write.doc.planName,
                    beforeRevision: write.doc.revision,
                    afterRevision: write.revision,
                })),
            });
            const approvedDocuments =
                decision.approved && decision.approvalAction === "run"
                    ? await observePackageSequenceApproval(cwd, parent.planName)
                    : [];
            const accepted = await prepareSequenceReviewResult(
                { ...request, decision },
                edits,
                writes,
                approvedDocuments,
            );
            if (decision.approved) {
                const members = await packageSequenceMembers(parent.planName);
                if (
                    members.length !== documents.length ||
                    members.some((member, index) => member.attrs.planId !== documents[index].planId)
                ) {
                    throw new Error("Sequence membership or order changed before approval.");
                }
                for (const write of writes) {
                    const selected = await selectedPackage(write.doc.planName);
                    await owner.assertReviewInput(write.doc.planName, selection, selected.metadata.workflow!.review!);
                }
            }
            result = accepted;
            retainSequenceOperationResult(result);
            const operationId = captureBatchOperation()?.operationId ?? toolCallId;
            await markEffect("sequence_review_accepted", {
                planIds: documents.map((doc) => doc.planId),
                ...(operationId !== undefined && { toolCallId: operationId }),
            });
            return { planNames };
        },
    });
    return {
        review: sequenceReviewCommitResult(transition, result),
        ...(transition.status === "committed" && {
            commit: {
                transitionId: transition.transitionId,
                operation: transition.operation,
                planId: transition.planId,
            },
        }),
    };
}

/** Apply the displayed Sequence decision under its owner and record a new commit before returning its handoff. */
export async function commitSequenceReview(request: SequenceReviewCommit): Promise<SequenceReviewResult> {
    const { cwd, documents } = request;
    if (documents[0] && checkoutPlanAccess.requiresWorkflow(cwd))
        return await checkoutPlanAccess.withWorkflow(cwd, documents[0].planName, () => commitSequenceReview(request));
    const { review, commit } = currentPackageSelection()
        ? await commitPackageSequenceReview(request)
        : await commitRetainedSequenceReview(request);
    if (commit)
        await recordCommittedCheckoutTransition(request.cwd, { ...commit, planName: request.documents[0].planName });
    return review;
}

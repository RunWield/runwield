import { managedReviewSourceStillMatches } from "@runwield/plans/managed-plan-client";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import type { SequenceChildInput, SequenceReviewDecision } from "@runwield/plans/lifecycle";
import { currentPackageSelection } from "@runwield/plans/project-workflow-scope";
import {
    retainedReviewTextRevision,
    sequenceMemberStillMatches,
    sequenceReviewBody,
    sequenceReviewFreshness,
    type SequenceReviewDocument,
    type IndividualReviewSource,
} from "@runwield/plans/live-review";
import { projectPlanFiles, type ReviewDocumentEquivalence } from "@runwield/plans/project-plan-files";
import { prepareManagedSequence, snapshotManagedSequence, applyManagedSequenceDecision } from "./managed.ts";
import {
    captureBatchOperation,
    retainSequenceOperationResult,
    type SequenceReviewResult,
} from "@runwield/plans/operation-receipts";
import { requiresPlanWorkflow } from "./index.ts";

import { withLocalPlanWorkflow } from "./index.ts";
import {
    selectedPackage,
    loadPackageWorkflowPlan,
    capturePackageWorkflowInput,
    assertPackageWorkflowInput,
    updatePackageWorkflowMetadata,
    packageWorkflowLocks,
} from "./workflows.ts";
import { saveReviewedPlanDocument } from "./index.ts";
import { withProjectRuntimeReadScope } from "@runwield/project-runtime/layout";
import { resolvePlanQuestions } from "../shared/plan-questions.ts";
import { loadReviewFeedbackImages } from "../shared/workflow/review-feedback-images.ts";
/** A Sequence review is one decision over an ordinary PROJECT and its complete child set. */
import { join, relative } from "node:path";
import { writePlanMarkdownWithRevision } from "../plan-store.ts";
import { savePlanDefinition } from "./definition.ts";
import {
    getPlanRevisionForText,
    injectFrontMatter,
    parsePlanFrontMatter,
    planDocumentMarkdown,
    resolvePlanExecutionPolicy,
    resolveSiblingChildPlanDependencyStates,
    isSequencePlan,
} from "@runwield/plans/format";
import { ensurePlanIdentity } from "./index.ts";
import { findPlansByParent, loadPlan } from "./queries.ts";
import { assertSharedPlanWriteAllowed } from "@runwield/plans/collaboration-lock";
import { stripRuntimeFields } from "@runwield/plans/controller-state";
import { plans } from "@runwield/plans";
import { buildPlanEventUpdates, reopensReviewOnEdit } from "@runwield/plans/lifecycle";
import { loadPlanActionEvidence } from "../shared/workflow/plan-actions.ts";
import { runSequenceReviewTransition } from "./transitions.ts";
import { reviewSourceStillMatches } from "@runwield/plans/review-markdown";
import { workflowEvents } from "@runwield/workflow/events";
import type { HostedSession } from "@runwield/session-runtime/host";
import type { PlanSequenceDocumentDecision } from "@runwield/plans/lifecycle";

export type SequenceDocumentDecision = PlanSequenceDocumentDecision;

type StoredPlan = NonNullable<Awaited<ReturnType<typeof loadPlan>>> & { name: string };
const UNSTARTED = new Set(["draft", "approved", "ready_for_work", "ready_for_decomposition"]);

async function requirePlan(cwd: string, name: string): Promise<StoredPlan> {
    const plan = await loadPlan(cwd, name);
    if (!plan) throw new Error(`Plan not found: ${name}. Write every child before submitting the Sequence.`);
    assertSharedPlanWriteAllowed(plan.attrs);
    if (!UNSTARTED.has(plan.attrs.status) || plan.attrs.worktreeId) {
        throw new Error(`Plan ${name} has already started or is on hold. Use its ordinary review/recovery flow.`);
    }
    return {
        ...plan,
        name: currentPackageSelection()
            ? name
            : relative(join(cwd, "docs/plans"), plan.path).replace(/\\/g, "/").replace(/\.md$/, ""),
    };
}

async function sequenceMembers(cwd: string, planName: string): Promise<StoredPlan[]> {
    return await withProjectRuntimeReadScope(async () => {
        const parent = await requirePlan(cwd, planName);
        if (!isSequencePlan(parent.attrs)) throw new Error("Grouped review requires PROJECT type: sequence.");
        const children = await findPlansByParent(cwd, planName);
        if (!children.length) {
            throw new Error("Write every child Plan before submitting the Sequence; it has no children.");
        }
        const members = [parent];
        let previousOrder = 0;
        const identities = new Set<string>(parent.attrs.planId ? [parent.attrs.planId] : []);
        for (const child of children) {
            const plan = await requirePlan(cwd, child.name);
            if (plan.attrs.classification !== "PLANNED_CHANGE") {
                throw new Error(`Sequence child ${child.name} must be a PLANNED_CHANGE, not another PROJECT.`);
            }
            const order = plan.attrs.order;
            if (!Number.isInteger(order) || order === undefined || order <= previousOrder) {
                throw new Error(`Sequence child ${child.name} needs a unique positive order matching execution order.`);
            }
            previousOrder = order;
            if (plan.attrs.planId && identities.has(plan.attrs.planId)) {
                throw new Error("Duplicate Plan ID in Sequence.");
            }
            if (plan.attrs.planId) identities.add(plan.attrs.planId);
            const earlier = new Set(members.slice(1).map((member) => member.name));
            const dependencies = resolveSiblingChildPlanDependencyStates(
                planName,
                plan.attrs.dependencies || [],
                children,
            );
            if (dependencies.some((dependency) => !dependency.planName || !earlier.has(dependency.planName))) {
                throw new Error(
                    `Child ${child.name} has a missing, ambiguous or forward dependency. Depend only on earlier children.`,
                );
            }
            members.push(plan);
        }
        return members;
    });
}

/** Materialize missing identities and declared policy, then freeze the whole review set. */
export async function prepareSequenceReview(
    cwd: string,
    planName: string,
    inputs?: SequenceChildInput[],
): Promise<SequenceReviewDocument[]> {
    if (managedPlanStoreActive()) return await prepareManagedSequence(cwd, planName, inputs);
    if (requiresPlanWorkflow(cwd))
        return await withLocalPlanWorkflow(cwd, planName, () => prepareSequenceReview(cwd, planName, inputs));
    const members = await sequenceMembers(cwd, planName);
    if (inputs) {
        if (inputs.length !== members.length - 1) throw new Error("Submit every child of the Sequence exactly once.");
        for (let index = 0; index < inputs.length; index++) {
            const child = await requirePlan(cwd, inputs[index].planName);
            if (child.path !== members[index + 1].path) {
                throw new Error("Submitted children do not match the Sequence's complete execution order.");
            }
            const policy = resolvePlanExecutionPolicy({ ...child.attrs, ...inputs[index] });
            if (!policy.ok) throw new Error(`Invalid policy for ${child.name}: ${policy.error}`);
        }
    }
    const canonical = currentPackageSelection();
    for (const [index, member] of members.entries()) {
        const identified = canonical ? member : await ensurePlanIdentity(cwd, member.name);
        const input = index > 0 ? inputs?.[index - 1] : undefined;
        if (input?.executionAgent || input?.collaborationRecommendation) {
            if (canonical && !member.attrs.planId) throw new Error(`Sequence member ${member.name} has no Plan ID.`);
            await savePlanDefinition(
                cwd,
                member.name,
                {
                    ...(input.executionAgent ? { executionAgent: input.executionAgent } : {}),
                    ...(input.collaborationRecommendation
                        ? { collaborationRecommendation: input.collaborationRecommendation }
                        : {}),
                },
                {
                    expectedRevision: identified.revision,
                    ...(canonical && { expectedPlanId: member.attrs.planId }),
                },
            );
        }
    }
    return await snapshotSequenceReview(cwd, planName);
}

export async function snapshotSequenceReview(cwd: string, planName: string): Promise<SequenceReviewDocument[]> {
    if (managedPlanStoreActive()) return await snapshotManagedSequence(cwd, planName);
    if (requiresPlanWorkflow(cwd))
        return await withLocalPlanWorkflow(cwd, planName, () => snapshotSequenceReview(cwd, planName));
    return await withProjectRuntimeReadScope(async () => {
        const members = await sequenceMembers(cwd, planName);
        const documents: SequenceReviewDocument[] = [];
        for (const member of members) {
            const evidence = await loadPlanActionEvidence(cwd, member.attrs.planId || member.name);
            if (evidence.kind !== "success") throw new Error(evidence.message);
            if (evidence.evidence.worktree.kind !== "none") {
                throw new Error(`Plan ${member.name} has an execution attempt; use recovery.`);
            }
            const policy = resolvePlanExecutionPolicy(member.attrs);
            if (documents.length && !policy.ok) throw new Error(`Invalid child policy: ${policy.error}`);
            const selection = currentPackageSelection();
            const packageInput = selection
                ? await packageWorkflowLocks([member.name], async () => {
                      const owner = projectPlanFiles.forOwner(selection.identity);
                      const input = await capturePackageWorkflowInput(member.name);
                      return {
                          ...input,
                          reviewDocumentsRevision: await owner.reviewInputDocumentsRevision(input),
                          reviewWorkflowRevision: await owner.reviewWorkflowRevision(member.name, selection),
                      };
                  })
                : undefined;
            const plan = selection ? member.markdown : planDocumentMarkdown(member.markdown);
            const document: SequenceReviewDocument = {
                planId: evidence.evidence.planId,
                planName: member.name,
                planPath: member.path,
                plan,
                ...(packageInput && { packageInput }),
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

function sequenceMemberReviewSource(cwd: string, document: SequenceReviewDocument): IndividualReviewSource {
    return {
        cwd,
        packageInput: document.packageInput,
        planName: document.planName,
        planPath: document.planPath,
        planWithFrontMatter: document.plan,
        planRevision: document.revision,
        originalAttrs: document.frontmatter,
        reviewEvidence: {
            planId: document.planId,
            status: document.frontmatter.status,
            worktree: { kind: "none" },
        },
    };
}

async function assertLegacyPackageSequenceMember(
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

/** Prove every legacy tab's displayed bytes and workflow before accepting its historical browser revision. */
export async function legacySequenceReviewStillMatches(
    cwd: string,
    previous: SequenceReviewDocument[],
    current: SequenceReviewDocument[],
): Promise<boolean> {
    if (!previous.length || current.length !== previous.length) return false;
    if (!managedPlanStoreActive() && requiresPlanWorkflow(cwd))
        return await withLocalPlanWorkflow(cwd, previous[0].planName, () =>
            legacySequenceReviewStillMatches(cwd, previous, current),
        );
    try {
        for (const [index, before] of previous.entries()) {
            const latest = current[index];
            if (!sequenceMemberStillMatches(latest, before)) return false;
            if (before.reviewRevision && latest.reviewRevision) {
                if (before.reviewRevision !== latest.reviewRevision) return false;
                continue;
            }
            if (!before.packageInput || !latest.packageInput) {
                if (
                    before.packageInput ||
                    latest.packageInput ||
                    retainedReviewTextRevision(before.plan) !== retainedReviewTextRevision(latest.plan)
                )
                    return false;
                continue;
            }
            if (managedPlanStoreActive()) {
                if (!(await managedReviewSourceStillMatches(sequenceMemberReviewSource(cwd, before)))) return false;
            } else {
                if (!currentPackageSelection()) return false;
                await assertLegacyPackageSequenceMember(before, "exact");
            }
        }
        return true;
    } catch {
        return false;
    }
}

/** Validate trusted snapshots before a transport acknowledges a group decision; commit checks again under locks. */
export async function validateSequenceReviewDecision(
    cwd: string,
    documents: SequenceReviewDocument[],
    decision: SequenceReviewDecision,
): Promise<void> {
    if (requiresPlanWorkflow(cwd))
        return await withLocalPlanWorkflow(cwd, documents[0].planName, () =>
            validateSequenceReviewDecision(cwd, documents, decision),
        );
    const current = await snapshotSequenceReview(cwd, documents[0].planName);
    if (current.length !== documents.length || current.some((doc, index) => doc.planId !== documents[index].planId)) {
        throw new Error("Sequence membership or order changed. Refresh the complete review.");
    }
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
    for (const [index, doc] of current.entries()) {
        const original = documents[index];
        if (currentPackageSelection()) {
            if (!original.packageInput) throw new Error("Sequence review requires complete package inputs.");
            if (!original.packageInput.reviewWorkflowRevision) await assertLegacyPackageSequenceMember(original);
            await assertPackageWorkflowInput(doc.planName, original.packageInput, {
                kind: "sequence",
                frontMatter: original.frontmatter,
            });
        }
        if (!sequenceMemberStillMatches(doc, original)) {
            throw new Error(`Plan ${doc.planName} changed while review was open. Refresh the Sequence review.`);
        }
        const edit = decision.documents.find((item) => item.planId === doc.planId);
        if (!edit || typeof edit.plan !== "string") throw new Error(`Missing decision for ${doc.planName}.`);
        if (!currentPackageSelection() && /^---\r?\n/.test(edit.plan)) {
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
        if (index > 0) {
            const policy = resolvePlanExecutionPolicy({
                ...doc.frontmatter,
                executionAgent: edit.executionAgent ?? doc.executionAgent,
                collaborationRecommendation: edit.collaborationRecommendation ?? doc.collaborationRecommendation,
            });
            if (!policy.ok) throw new Error(`Invalid policy for ${doc.planName}: ${policy.error}`);
        }
    }
}

export interface ApplySequenceReviewOptions {
    cwd: string;
    documents: SequenceReviewDocument[];
    decision: SequenceReviewDecision;
    hostedSession?: HostedSession;
    toolCallId?: string;
    operationId?: string;
}

/** Commit the complete human decision. Tool callers publish a workflow event; direct review continues it inline. */
export async function applySequenceReviewDecision({
    cwd,
    documents,
    decision,
    hostedSession,
    toolCallId,
    operationId,
}: ApplySequenceReviewOptions): Promise<SequenceReviewResult> {
    if (managedPlanStoreActive())
        return await applyManagedSequenceDecision({ cwd, documents, decision, hostedSession, toolCallId, operationId });
    if (documents[0] && requiresPlanWorkflow(cwd))
        return await withLocalPlanWorkflow(cwd, documents[0].planName, () =>
            applySequenceReviewDecision({ cwd, documents, decision, hostedSession, toolCallId, operationId }),
        );
    if (decision.conversationTurn && decision.approved) decision = { ...decision, approved: false };
    const parent = documents[0];
    if (!parent || !isSequencePlan(parent.frontmatter)) throw new Error("Sequence review has no canonical container.");
    if (decision.approved && decision.approvalAction !== "run" && decision.approvalAction !== "later") {
        return {
            approved: false,
            feedback: "Choose Approve & Execute or Approve for Later.",
            cancellationReason: "stale_plan_review",
        };
    }
    const edits = decision.documents;
    if (
        !edits ||
        edits.length !== documents.length ||
        new Set(edits.map((edit) => edit.planId)).size !== documents.length ||
        edits.some((edit) => !documents.some((doc) => doc.planId === edit.planId) || typeof edit.plan !== "string")
    ) {
        return {
            approved: false,
            feedback: "The review must include the Sequence and every child tab.",
            cancellationReason: "stale_plan_review",
        };
    }
    let outcome: SequenceReviewResult["workflowOutcome"];
    let result: SequenceReviewResult = { approved: false };
    const transition = await runSequenceReviewTransition({
        projectRoot: cwd,
        planName: parent.planName,
        approved: decision.approved === true,
        planNames: documents.map((doc) => doc.planName),
        decide: async ({ markEffect, registerRollback }) => {
            await validateSequenceReviewDecision(cwd, documents, decision);
            const current = await snapshotSequenceReview(cwd, parent.planName);
            if (
                current.length !== documents.length ||
                current.some((doc, index) => doc.planId !== documents[index].planId)
            ) {
                throw new Error("Sequence membership or order changed. Review the complete current Sequence again.");
            }
            const writes = await Promise.all(
                current.map(async (doc, index) => {
                    const original = documents[index];
                    const packaged = Boolean(currentPackageSelection());
                    const currentBody = sequenceReviewBody(doc.plan, packaged);
                    if (!sequenceMemberStillMatches(doc, original)) {
                        throw new Error(
                            `Plan ${doc.planName} changed while review was open. Refresh the Sequence review.`,
                        );
                    }
                    const edit = edits.find((item) => item.planId === doc.planId)!;
                    const submittedPlan = edit.plan === original.plan ? doc.plan : edit.plan;
                    const editedPlan = decision.approved
                        ? resolvePlanQuestions(submittedPlan, edit.questionAnswers)
                        : submittedPlan;
                    const edited = packaged
                        ? { body: editedPlan, attrs: doc.frontmatter }
                        : parsePlanFrontMatter(editedPlan);
                    // Only document content and explicit execution-policy controls are editable here.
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
                            collaborationRecommendation:
                                edit.collaborationRecommendation ?? doc.collaborationRecommendation,
                        });
                        if (!policy.ok)
                            throw new Error(`Invalid execution policy for ${doc.planName}: ${policy.error}`);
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
                        attrs = {
                            ...attrs,
                            ...buildPlanEventUpdates("review_reopened", attrs.status, { triageMeta: attrs }),
                        };
                    }
                    if (!decision.conversationTurn)
                        attrs = {
                            ...attrs,
                            ...buildPlanEventUpdates(
                                decision.approved ? "review_approved" : "review_feedback",
                                attrs.status,
                                {
                                    triageMeta: attrs,
                                },
                            ),
                        };
                    if (decision.approved) {
                        if (index === 0) {
                            attrs = {
                                ...attrs,
                                ...buildPlanEventUpdates("epic_readiness_passed", attrs.status, { triageMeta: attrs }),
                            };
                            attrs = {
                                ...attrs,
                                ...buildPlanEventUpdates("decomposition_finalized", attrs.status, {
                                    triageMeta: attrs,
                                }),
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
                            : currentPackageSelection()
                              ? edited.body
                              : planDocumentMarkdown(injectFrontMatter(edited.body, attrs));
                    return { doc, markdown, attrs, revision: await getPlanRevisionForText(markdown) };
                }),
            );
            // The complete before/after set is durable BEFORE the first member write.
            await markEffect("sequence_review_prepared", {
                plans: writes.map(({ doc, markdown, revision }) => ({
                    planName: doc.planName,
                    before: doc.plan,
                    beforeRevision: doc.revision,
                    after: markdown,
                    afterRevision: revision,
                })),
            });
            for (const write of writes) {
                if (decision.conversationTurn && write.markdown === write.doc.plan) continue;
                if (currentPackageSelection()) {
                    await saveReviewedPlanDocument(write.doc.planName, write.doc.plan, write.markdown);
                    continue;
                }
                registerRollback(`Restore ${write.doc.planName}`, async () => {
                    const now = await loadPlan(cwd, write.doc.planName);
                    if (now?.revision === write.doc.revision) return;
                    if (now?.revision !== write.revision) {
                        throw new Error(`New edits in ${write.doc.planName}; preserve them for recovery.`);
                    }
                    await writePlanMarkdownWithRevision(write.doc.planPath, write.doc.plan, write.revision);
                });
                await writePlanMarkdownWithRevision(write.doc.planPath, write.markdown, write.doc.revision);
            }
            if (currentPackageSelection()) {
                // Every intended document edit lands before any approval metadata. Compare
                // against the opened review, permitting only these explicit context edits.
                const equivalence: ReviewDocumentEquivalence = {
                    kind: "sequence",
                    frontMatter: parent.frontmatter,
                    editedContexts: writes.map(({ doc, markdown }) => ({ planId: doc.planId, text: markdown })),
                };
                for (const [index, write] of writes.entries())
                    await assertPackageWorkflowInput(write.doc.planName, documents[index].packageInput!, equivalence);
                for (const write of writes) {
                    if (decision.conversationTurn && write.markdown === write.doc.plan) continue;
                    const selected = await selectedPackage(write.doc.planName);
                    const writeRevision = (await loadPackageWorkflowPlan(write.doc.planName)).revision;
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
                    const input = await capturePackageWorkflowInput(write.doc.planName, definition);
                    const original = documents.find((doc) => doc.planId === write.doc.planId)!;
                    await assertPackageWorkflowInput(write.doc.planName, original.packageInput!, equivalence);
                    await updatePackageWorkflowMetadata(
                        write.doc.planName,
                        write.attrs,
                        writeRevision,
                        {
                            review: decision.approved ? input : undefined,
                            readiness: decision.approved ? input : undefined,
                        },
                        decision.approved ? "approved" : undefined,
                    );
                    write.revision = (await loadPlan(cwd, write.doc.planName))!.revision;
                }
                await markEffect("sequence_review_prepared", {
                    plans: writes.map((write) => ({
                        planName: write.doc.planName,
                        beforeRevision: write.doc.revision,
                        afterRevision: write.revision,
                    })),
                });
            }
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
            const images = (
                await Promise.all(
                    edits.map(async (edit) => {
                        const attachments = await loadReviewFeedbackImages(edit, cwd);
                        return attachments;
                    }),
                )
            ).flat();
            const first = writes[1];
            const execute = decision.approved && decision.approvalAction === "run";
            const childPlanId = plans.identity.parse(first.doc.planId);
            if (execute && !childPlanId) throw new Error("First Sequence child has no saved Plan ID.");
            outcome = {
                outcome: execute
                    ? "approved_execute"
                    : decision.approved
                      ? "saved"
                      : decision.conversationTurn
                        ? "conversation"
                        : "feedback",
                planName: execute ? first.doc.planName : parent.planName,
                triageMeta: execute ? first.attrs : writes[0].attrs,
                ...(execute && childPlanId && { approval: { planId: childPlanId, revision: first.revision } }),
                feedback,
                ...(images.length ? { images } : {}),
            };
            if (currentPackageSelection() && decision.approved) {
                const members = await sequenceMembers(cwd, parent.planName);
                if (
                    members.length !== documents.length ||
                    members.some((member, index) => member.attrs.planId !== documents[index].planId)
                )
                    throw new Error("Sequence membership or order changed before approval.");
                for (const write of writes) {
                    const selected = await selectedPackage(write.doc.planName);
                    await assertPackageWorkflowInput(write.doc.planName, selected.metadata.workflow!.review!);
                }
            }
            result = {
                approved: decision.approved === true,
                ...(decision.conversationTurn && { conversationTurn: true }),
                feedback,
                approvalAction: decision.approvalAction,
                revision: writes[0].revision,
                workflowOutcome: outcome,
            };
            retainSequenceOperationResult(result);
            await markEffect("sequence_review_accepted", {
                planIds: documents.map((doc) => doc.planId),
                toolCallId: captureBatchOperation()?.operationId ?? toolCallId,
            });
            return { planNames: documents.map((doc) => doc.planName) };
        },
    });
    if (transition.status !== "committed") {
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
    // Publication wakes live consumers immediately. Only a committed decision may start a child;
    // acceptance or commit failures above must remain fully compensatable without a Session event.
    if (!hostedSession || !toolCallId) return result;
    if (outcome?.outcome === "approved_execute" && outcome.planName) {
        hostedSession.setWorkflowPlanName(outcome.planName);
    }
    try {
        workflowEvents(hostedSession).publish({ toolCallId, kind: "plan_written", payload: outcome! });
    } catch (error) {
        // The documents are already committed. Preserve them so reopening the saved review can retry.
        return {
            ...result,
            cancellationReason: "sequence_handoff_failed",
            feedback: `The Sequence decision was saved, but its workflow handoff could not be published. Reopen the saved Sequence to retry. ${
                error instanceof Error ? error.message : String(error)
            }`,
        };
    }
    return result;
}

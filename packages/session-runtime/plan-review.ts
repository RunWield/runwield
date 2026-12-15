import { createHash } from "node:crypto";
import { isComplete, type ReviewAnswerReference } from "@runwield/plan-lifecycle";
import { approvalHash, type Plan, type PlanStore, type PlanWriter } from "@runwield/plan-store";
import { planTriage, type TriageMeta } from "@runwield/workflow/state";
import {
    RuntimeInteractionOutcomes,
    RuntimeInteractionTypes,
    isApprovalAcceptedValue,
    type PlanApprovalAction,
    type PlanReviewVersion,
    type RuntimeInteractionResponseMetadata,
    type RuntimeInteractionRequest,
    type RuntimeInteractionResult,
    type RuntimeInteractionRequestMetadata,
    type RuntimeInteractionResponse,
    type SequenceReviewDecision,
} from "./interactions.ts";

export { attachPlanReviewSurface } from "./plan-review-conversation.ts";

export interface PlanConversationRequest {
    planName: string;
    feedback?: string;
}

export function buildPlanConversationRequest({ planName, feedback }: PlanConversationRequest): string {
    return [
        `## Plan review conversation: ${planName}`,
        "",
        feedback || "(no message provided)",
        "",
        "Reply in chat to explain, clarify, or ask a question. If the answer changes the Plan, revise the saved Plan and call plan_written again.",
    ].join("\n");
}

export function buildReReviewRevisionRequest(planName: string, feedback: string | undefined): string {
    return [`## Review feedback for ${planName}`, "", feedback || "(no specific feedback provided)"].join("\n");
}

export interface ReviewImage {
    base64: string;
    mimeType: string;
}

export interface PlanReviewOutcome {
    planReviewChanged?: boolean;
    outcome?: string;
    conversationTurn?: boolean;
    canceled: boolean;
    cancellationReason?: string;
    approved?: boolean;
    feedback?: string;
    approvalAction?: PlanApprovalAction;
    deviationReason?: string;
    plan?: string;
    images?: ReviewImage[];
    revision?: string;
    documentRevision?: string;
    remoteReview?: boolean;
    message?: string;
    sequenceDecision?: SequenceReviewDecision;
    committedPlanReview?: import("@runwield/plan-lifecycle").ReviewAnswerReference;
    exit?: boolean;
}

export interface PlanReviewRequest extends RuntimeInteractionRequestMetadata {
    planName: string;
}

interface PlanReviewInteractionResult extends RuntimeInteractionResult {
    _meta?: RuntimeInteractionResponseMetadata;
}

interface PlanReviewInteractionHost {
    requestInteraction(sessionId: string, request: RuntimeInteractionRequest): Promise<PlanReviewInteractionResult>;
}

export function decodePlanReview(response: PlanReviewInteractionResult): PlanReviewOutcome {
    const meta = response._meta || {};
    const sequenceDecision = meta.sequenceDecision;
    return {
        outcome: response.outcome,
        planReviewChanged: meta.planReviewChanged,
        canceled: response.outcome === RuntimeInteractionOutcomes.CANCELED || meta.canceled === true,
        cancellationReason: meta.cancellationReason,
        conversationTurn: meta.conversationTurn === true || sequenceDecision?.conversationTurn === true,
        approved: meta.approved ?? sequenceDecision?.approved,
        feedback: meta.feedback ?? sequenceDecision?.feedback,
        approvalAction: meta.approvalAction ?? sequenceDecision?.approvalAction,
        deviationReason: meta.deviationReason,
        plan: meta.plan,
        images: meta.images?.flatMap((image) => ("base64" in image ? [image] : [])),
        revision: meta.revision,
        documentRevision: meta.documentRevision ?? sequenceDecision?.documentRevision,
        remoteReview: meta.remoteReview === true,
        committedPlanReview: meta.committedPlanReview,
        sequenceDecision,
        message: response.message,
        exit: meta.exit,
    };
}

export async function requestSessionPlanReview(
    host: PlanReviewInteractionHost,
    sessionId: string,
    cwd: string,
    request: PlanReviewRequest,
): Promise<PlanReviewOutcome> {
    return decodePlanReview(
        await host.requestInteraction(sessionId, {
            type: RuntimeInteractionTypes.PLAN_REVIEW,
            prompt: `Review plan "${request.planName}"`,
            _meta: { cwd, ...request },
        }),
    );
}

type Plans = PlanStore["plans"];
type PlanSnapshot = Awaited<ReturnType<Plans["review"]>>;

export interface PlanReviewSnapshot {
    documents: PlanSnapshot[];
    version: PlanReviewVersion;
}

export class ReviewChanged extends Error {
    constructor() {
        super("The Plan changed during review. Review the current text before continuing.");
    }
}

export { planTriage };

export async function sequenceChildren(plans: Plans, plan: Plan): Promise<Plan[]> {
    if (plan.type !== "sequence") return [];
    const entries = (await plans.list()).filter(({ parentId }) => parentId === plan.id);
    const remaining = new Map(
        (await Promise.all(entries.map(({ id }) => plans.get(id)))).map((child) => [child.id, child]),
    );
    const ordered: Plan[] = [];
    while (remaining.size > 0) {
        const available = [...remaining.values()]
            .filter((child) => child.dependencies.every((dependency) => !remaining.has(dependency)))
            .sort((left, right) => {
                const a = left.initialSettings.order;
                const b = right.initialSettings.order;
                return (
                    (typeof a === "number" ? a : Infinity) - (typeof b === "number" ? b : Infinity) ||
                    left.name.localeCompare(right.name)
                );
            });
        if (!available.length) throw new Error(`The child Plans in "${plan.name}" have circular dependencies.`);
        const next = available[0];
        ordered.push(next);
        remaining.delete(next.id);
    }
    return ordered;
}

export function nextSequenceChild(children: Plan[]) {
    return children.find(({ state }) => !isComplete(state.status));
}

export async function capturePlanReview(plans: Plans, id: string): Promise<PlanReviewSnapshot> {
    const first = await plans.review(id);
    const children = await sequenceChildren(plans, first.plan);
    const documents = [first, ...(await Promise.all(children.map(({ id }) => plans.review(id))))];
    const documentRevision =
        documents.length === 1
            ? first.hash
            : createHash("sha256")
                  .update(JSON.stringify(documents.map(({ plan, hash }) => [plan.id, hash])))
                  .digest("hex");
    return {
        documents,
        version: { planId: first.plan.id, operationId: crypto.randomUUID(), documentRevision },
    };
}

export function reviewRequest(
    snapshot: PlanReviewSnapshot,
    agentName: string,
    cwd: string,
    triageMeta?: TriageMeta,
): PlanReviewRequest {
    const [{ plan, hash, previousBody }] = snapshot.documents;
    const presentation = (document: PlanSnapshot) => ({
        planId: document.plan.id,
        planName: document.plan.name,
        planPath: `plan:${document.plan.id}`,
        body: document.plan.body,
        plan: document.plan.body,
        revision: document.hash,
        previousPlan: document.previousBody,
        changed: document.changed,
        frontmatter: planTriage(document.plan),
    });
    return {
        cwd,
        planId: plan.id,
        planName: plan.name,
        planPath: `plan:${plan.id}`,
        planContent: plan.body,
        previousPlan: previousBody,
        changed: snapshot.documents.some((document) => document.changed),
        expectedRevision: hash,
        expectedStatus: plan.state.status,
        displayedVersion: snapshot.version,
        planningAgentName: agentName,
        triageMeta: planTriage(plan, triageMeta),
        classification: plan.type === "change" ? "PLANNED_CHANGE" : "PROJECT",
        ...(plan.type === "sequence" && { sequenceDocuments: snapshot.documents.map(presentation) }),
    };
}

export function planTakeoverRequest(planName: string, owner: string): RuntimeInteractionRequest {
    return {
        type: RuntimeInteractionTypes.APPROVAL,
        prompt: `"${planName}" is in use by ${owner}. Take over this Plan?`,
        options: [
            { value: "confirm", label: "Take over", _meta: { accepted: true } },
            { value: "cancel", label: "Cancel", _meta: { accepted: false } },
        ],
    };
}

export function acceptedTakeover(request: RuntimeInteractionRequest, response: RuntimeInteractionResponse) {
    return (
        response.outcome === RuntimeInteractionOutcomes.ACCEPTED ||
        (response.outcome === RuntimeInteractionOutcomes.SELECTED &&
            typeof response.value === "string" &&
            isApprovalAcceptedValue(request, response.value))
    );
}

export async function withReviewWriter<T>(
    plans: Plans,
    plan: Pick<Plan, "id" | "name">,
    owner: string,
    confirm: (planName: string, currentOwner: string) => Promise<boolean>,
    operation: (writer: PlanWriter) => Promise<T>,
) {
    const writer = await plans.lock(plan.id, owner, (currentOwner) => confirm(plan.name, currentOwner));
    try {
        return await operation(writer);
    } finally {
        // A confirmed takeover may already have replaced this writer.
        await plans.unlock(writer).catch((error: Error) => {
            if (error.message !== "Plan lock lost") throw error;
        });
    }
}

export async function withSequenceWriters<T>(
    plans: Plans,
    children: Plan[],
    primary: PlanWriter,
    owner: string,
    confirm: (planName: string, currentOwner: string) => Promise<boolean>,
    operation: (writers: Map<string, PlanWriter>) => Promise<T>,
): Promise<T> {
    const writers = new Map([[primary.id, primary]]);
    const sorted = children.filter(({ id }) => id !== primary.id).sort((a, b) => a.id.localeCompare(b.id));
    function acquire(index: number): Promise<T> {
        const child = sorted[index];
        if (!child) return operation(writers);
        return withReviewWriter(plans, child, owner, confirm, (writer) => {
            writers.set(writer.id, writer);
            return acquire(index + 1);
        });
    }
    return acquire(0);
}

export async function saveReviewDecision(
    plans: Plans,
    snapshot: PlanReviewSnapshot,
    answer: PlanReviewOutcome,
    writers: ReadonlyMap<string, PlanWriter>,
): Promise<Plan> {
    const [{ plan: primary }] = snapshot.documents;
    const latest = await capturePlanReview(plans, primary.id);
    // A child may have changed writers while the user was deciding. Check every lock
    // before saving the first document. Each write checks its own lock again.
    for (const { plan } of latest.documents) {
        const writer = writers.get(plan.id);
        if (!writer || writer.id !== plan.id)
            throw new Error("The Sequence gained a child during review. Reopen the Sequence to review every child.");
        await plans.checkWriter(writer);
    }
    if (
        latest.version.documentRevision !== snapshot.version.documentRevision ||
        (answer.documentRevision && answer.documentRevision !== snapshot.version.documentRevision)
    )
        throw new ReviewChanged();

    let result = latest.documents[0].plan;
    for (const current of latest.documents) {
        const original = current.plan;
        const writer = writers.get(original.id);
        const edited =
            answer.sequenceDecision?.documents?.find(({ planId }) => planId === original.id)?.plan ??
            (original.id === primary.id ? answer.plan : undefined);
        let plan = original;
        let expectedHash = current.hash;
        try {
            if (edited !== undefined && edited !== original.body) {
                plan = await plans.write(
                    { id: original.id, body: edited, expectedBody: original.body, review: true },
                    writer,
                );
                expectedHash = approvalHash(plan.body);
            }
            const changed = plan.state.approvedHash !== null && plan.state.approvedHash !== expectedHash;
            if (changed && answer.approved !== undefined) {
                const reason = answer.approved
                    ? answer.deviationReason?.trim() || "User accepted the changed Plan during review."
                    : null;
                plan = await plans.decideDeviation(plan.id, expectedHash, reason, writer);
            } else if (answer.approved) {
                plan = await plans.approve(plan.id, expectedHash, writer);
            }
        } catch (error) {
            if ((await plans.review(plan.id)).hash !== expectedHash) throw new ReviewChanged();
            throw error;
        }
        if (plan.id === primary.id) result = plan;
    }
    if (answer.approved && result.type === "epic" && result.state.status === "approved") {
        const writer = writers.get(result.id);
        if (writer) result = await plans.advance(writer, { type: "set_status", status: "ready_for_decomposition" });
    }
    return result;
}

export function reviewAnswerReference(snapshot: PlanReviewSnapshot, answer: PlanReviewOutcome): ReviewAnswerReference {
    const decisionDigest = createHash("sha256")
        .update(
            JSON.stringify({
                approved: answer.approved,
                approvalAction: answer.approvalAction,
                feedback: answer.feedback,
                plan: answer.plan,
                sequenceDecision: answer.sequenceDecision,
            }),
        )
        .digest("hex");
    return { ...snapshot.version, decisionDigest };
}

export function reviewFeedback(answer: PlanReviewOutcome): string | undefined {
    const feedback = [
        answer.feedback,
        ...(answer.sequenceDecision?.documents?.map(({ feedback }) => feedback) || []),
    ].filter(Boolean);
    return feedback.length ? [...new Set(feedback)].join("\n\n") : undefined;
}

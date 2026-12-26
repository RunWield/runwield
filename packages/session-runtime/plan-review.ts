import { createHash } from "node:crypto";
import { isComplete, type PlanDelivery, type ReviewAnswerReference } from "@runwield/plan-lifecycle";
import {
    PlanReviewConflict,
    planRevision,
    type Plan,
    type PlanStore,
    type PlanWriter,
    type PrototypeListItem,
} from "@runwield/plan-store";
import type { Project } from "@runwield/projects";
import { planTakeoverPrompt, takeoverConfirmed } from "@runwield/workflow/plan-takeover";
import { resolvePlanDelivery } from "@runwield/workflow/plan-target";
import type { PrototypeHandoffAnnotation } from "@runwield/workflow/segment-handoff";
import { planTriage, type TriageMeta } from "@runwield/workflow/state";
import {
    RuntimeInteractionOutcomes,
    RuntimeInteractionTypes,
    isApprovalAcceptedValue,
    type PlanApprovalAction,
    type PlanReviewVersion,
    type ProductReviewDestination,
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
    prototypeAnnotations?: readonly PrototypeHandoffAnnotation[];
}

function formatPrototypeHandoffSummary(items: readonly PrototypeHandoffAnnotation[] | undefined): string {
    if (!items?.length) return "";
    const lines = ["### Prototype Annotations", ""];
    for (const item of items) {
        const ref = `${item.prototypeRef.planId}/${item.prototypeRef.prototypeId}@${item.prototypeRef.revisionId}`;
        const parts = [
            `\`${ref}\``,
            item.screen ? `screen: ${item.screen}` : "",
            item.state ? `state: ${item.state}` : "",
            item.anchor ? `anchor: \`${item.anchor}\`` : "",
            item.originalText ? `text: "${item.originalText}"` : "",
            item.comment ? `comment: ${item.comment}` : "",
        ].filter(Boolean);
        lines.push(`- ${parts.join(" | ")}`);
    }
    return lines.join("\n");
}

export function buildPlanConversationRequest({
    planName,
    feedback,
    prototypeAnnotations,
}: PlanConversationRequest): string {
    const prototypeSummary =
        prototypeAnnotations?.length && !feedback?.includes("## Prototype Feedback")
            ? formatPrototypeHandoffSummary(prototypeAnnotations)
            : "";
    const body = [feedback || "(no message provided)", prototypeSummary].filter(Boolean).join("\n\n");
    return [
        `## Plan review conversation: ${planName}`,
        "",
        body,
        "",
        "Reply in chat to explain, clarify, or ask a question. If the answer changes the Plan, read it with read_plan, revise with write_plan, and submit with write_plan in review mode.",
    ].join("\n");
}

export function buildReReviewRevisionRequest({ id, name }: Pick<Plan, "id" | "name">, feedback?: string): string {
    return [
        `## Review feedback for ${name}`,
        "",
        feedback || "(no specific feedback provided)",
        "",
        `Read this Plan with read_plan using id: "${id}". Revise with write_plan and submit with write_plan using mode: "review".`,
    ].join("\n");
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
    productDestination?: ProductReviewDestination;
    deviationReason?: string;
    plan?: string;
    images?: ReviewImage[];
    prototypeAnnotations?: readonly PrototypeHandoffAnnotation[];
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
        productDestination: meta.productDestination ?? sequenceDecision?.productDestination,
        deviationReason: meta.deviationReason,
        plan: meta.plan,
        images: meta.images?.flatMap((image) => ("base64" in image ? [image] : [])),
        prototypeAnnotations:
            meta.prototypeAnnotations ?? sequenceDecision?.documents?.flatMap((doc) => doc.prototypeAnnotations ?? []),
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
type PlanSnapshot = Awaited<ReturnType<Plans["review"]>> & {
    delivery?: PlanDelivery;
    prototypes?: PrototypeListItem[];
};

export interface PlanReviewSnapshot {
    project?: Project;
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
                const a = left.settings.order;
                const b = right.settings.order;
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

/**
 * Read the Plan, and a Sequence's children, exactly as review will show them. With the Project, each
 * document also carries its saved target and who merges it, read from the same rule execution uses.
 */
export async function capturePlanReview(plans: Plans, id: string, project?: Project): Promise<PlanReviewSnapshot> {
    const first = await plans.review(id);
    const children = await sequenceChildren(plans, first.plan);
    const reviewed = [first, ...(await Promise.all(children.map(({ id }) => plans.review(id))))];
    // A Sequence's children can have different targets, so only each child shows one.
    const documents = await Promise.all(
        reviewed.map(async (document) => {
            const prototypes = await plans.listPrototypes(document.plan.id);
            if (!project || document.plan.type === "sequence") {
                return prototypes.length ? { ...document, prototypes } : document;
            }
            const resolved = await resolvePlanDelivery(project, document.plan);
            const delivery: PlanDelivery =
                resolved.kind === "git"
                    ? { kind: "git", target: resolved.target, merge: resolved.merge }
                    : { kind: "in_place" };
            return { ...document, delivery, ...(prototypes.length ? { prototypes } : {}) };
        }),
    );
    // Include what the user is approving. A changed target, merge policy, or prototype revision invalidates the old decision.
    const hasGitDelivery = documents.some((document: PlanSnapshot) => document.delivery?.kind === "git");
    const hasPrototypes = documents.some((document: PlanSnapshot) => Boolean(document.prototypes?.length));
    const documentRevision =
        documents.length === 1 && !hasGitDelivery && !hasPrototypes
            ? first.hash
            : createHash("sha256")
                  .update(
                      JSON.stringify(
                          documents.map(({ plan, hash, delivery, prototypes }: PlanSnapshot) => {
                              const base = hasGitDelivery ? [plan.id, hash, delivery] : [plan.id, hash];
                              if (!hasPrototypes) return base;
                              return [
                                  ...base,
                                  (prototypes ?? []).map((prototype) => ({
                                      prototypeId: prototype.prototypeId,
                                      retiredAt: prototype.retiredAt ?? null,
                                      latestRevisionId: prototype.latestRevision.revisionId,
                                      latestDigest: prototype.latestRevision.digest,
                                  })),
                              ];
                          }),
                      ),
                  )
                  .digest("hex");
    return {
        project,
        documents,
        version: { planId: first.plan.id, operationId: crypto.randomUUID(), documentRevision },
    };
}

export function isProductReviewSession(plan: Pick<Plan, "productOrigin" | "product">, agentName: string): boolean {
    if (!plan.productOrigin && !plan.product) return false;
    if (agentName === "product-planner") return true;
    if (!plan.product || plan.product.origin !== "product") return true;
    return plan.product.phase === "product";
}

export function reviewRequest(
    snapshot: PlanReviewSnapshot,
    agentName: string,
    cwd: string,
    triageMeta?: TriageMeta,
): PlanReviewRequest & { triageMeta: TriageMeta } {
    const [{ plan, hash, previousBody, delivery, prototypes }] = snapshot.documents;
    const isProductReview = isProductReviewSession(plan, agentName);
    const presentation = (document: PlanSnapshot) => ({
        planId: document.plan.id,
        planName: document.plan.name,
        planPath: `plan:${document.plan.id}`,
        body: document.plan.body,
        plan: document.plan.body,
        revision: document.hash,
        previousPlan: document.previousBody,
        changed: document.changed,
        frontmatter: { ...planTriage(document.plan), ...(document.delivery && { delivery: document.delivery }) },
        ...(document.prototypes?.length ? { prototypes: document.prototypes } : {}),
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
        triageMeta: { ...planTriage(plan, triageMeta), ...(delivery && { delivery }) },
        classification: plan.type === "change" ? "PLANNED_CHANGE" : "PROJECT",
        ...(prototypes?.length ? { prototypes } : {}),
        ...(isProductReview
            ? (() => {
                  const acceptedRev = plan.product?.currentAcceptedRevisionId
                      ? plan.product.acceptedRevisions.find(
                            (rev) => rev.productRevisionId === plan.product?.currentAcceptedRevisionId,
                        )
                      : undefined;
                  return {
                      reviewKind: "product_plan" as const,
                      productReview: {
                          isProductReview: true as const,
                          phase: plan.product?.phase ?? "invalid",
                          ...(plan.product?.destination && { destination: plan.product.destination }),
                          ...(plan.product?.currentAcceptedRevisionId && {
                              acceptedRevisionId: plan.product.currentAcceptedRevisionId,
                          }),
                          ...(acceptedRev?.agreementHash && { agreementHash: acceptedRev.agreementHash }),
                      },
                  };
              })()
            : plan.productOrigin || plan.product
              ? { reviewKind: "plan_written" as const }
              : {}),
        ...(plan.type === "sequence" && { sequenceDocuments: snapshot.documents.map(presentation) }),
    };
}

export function planTakeoverRequest(planName: string, owner: string): RuntimeInteractionRequest {
    const { prompt, options } = planTakeoverPrompt(planName, owner);
    return {
        type: RuntimeInteractionTypes.APPROVAL,
        prompt,
        options: options.map((option) => ({ ...option, _meta: { accepted: takeoverConfirmed(option.value) } })),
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
    operation: (writer: PlanWriter, retain: () => void) => Promise<T>,
    existing?: PlanWriter,
) {
    if (existing) {
        const current = await plans.checkWriter(existing).catch((error: Error) => {
            if (error.message !== "Plan lock lost") throw error;
        });
        if (current) return await operation(existing, () => {});
    }
    const writer = await plans.lock(plan.id, owner, (currentOwner) => confirm(plan.name, currentOwner));
    let retained = false;
    try {
        return await operation(writer, () => {
            retained = true;
        });
    } finally {
        // A confirmed takeover may already have replaced this writer.
        if (!retained)
            await plans.unlock(writer).catch((error: Error) => {
                if (error.message !== "Plan lock lost") throw error;
            });
    }
}

export function withSequenceWriters<T>(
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
    const latest = await capturePlanReview(plans, primary.id, snapshot.project);
    if (
        latest.version.documentRevision !== snapshot.version.documentRevision ||
        (answer.documentRevision && answer.documentRevision !== snapshot.version.documentRevision)
    )
        throw new ReviewChanged();

    const isProductAccept =
        answer.approved === true &&
        (answer.approvalAction === "product_continue" || answer.approvalAction === "product_save");
    if (isProductAccept) {
        const destination = answer.productDestination;
        if (destination !== "planner" && destination !== "architect") {
            throw new Error('Choose "planner" or "architect" as the technical destination.');
        }
        const primaryWriter = writers.get(primary.id);
        if (!primaryWriter || primaryWriter.id !== primary.id) throw new ReviewChanged();
        try {
            let current = await plans.checkWriter(primaryWriter);
            if (answer.plan !== undefined && answer.plan !== current.body) {
                current = await plans.write({ id: current.id, body: answer.plan }, primaryWriter);
            }
            const feedback = reviewFeedback(answer);
            const result = await plans.acceptProductRevision({
                id: primary.id,
                writer: primaryWriter,
                expectedRevision: planRevision(current),
                destination,
                acceptedBy: "owner",
                ...(feedback && {
                    queuedFeedback: [
                        {
                            id: crypto.randomUUID(),
                            text: feedback,
                        },
                    ],
                }),
            });
            return result.plan;
        } catch (error) {
            if (error instanceof PlanReviewConflict) throw new ReviewChanged();
            throw error;
        }
    }

    const documents = latest.documents.map(({ plan, delivery }) => {
        const writer = writers.get(plan.id);
        if (!writer || writer.id !== plan.id) throw new ReviewChanged();
        const body =
            answer.sequenceDecision?.documents?.find(({ planId }) => planId === plan.id)?.plan ??
            (plan.id === primary.id ? answer.plan : undefined);
        return { writer, expectedRevision: planRevision(plan), body, delivery };
    });
    try {
        return await plans.saveReview({
            documents,
            approved: answer.approved,
            deviationReason: answer.deviationReason,
        });
    } catch (error) {
        if (error instanceof PlanReviewConflict) throw new ReviewChanged();
        throw error;
    }
}

export function reviewAnswerReference(snapshot: PlanReviewSnapshot, answer: PlanReviewOutcome): ReviewAnswerReference {
    const decisionDigest = createHash("sha256")
        .update(
            JSON.stringify({
                approved: answer.approved,
                approvalAction: answer.approvalAction,
                productDestination: answer.productDestination,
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

import { createHash } from "node:crypto";
import { Lexer, type MarkedToken, type Token } from "marked";
import { approvalHash, normalizeTokens } from "./approval-hash.ts";
import { PlanStatuses, type PlanStatus } from "./status.ts";

export type ProductPlanningPhase = "product" | "technical" | "submitted";
export type ProductTechnicalDestination = "planner" | "architect";

export interface ProductPrototypeRefInput {
    planId: string;
    prototypeId: string;
    revisionId: string;
}

export interface ProductFeasibilityFinding {
    id: string;
    classification: "supported" | "unavailable_today" | "impossible" | "uncertain";
    summary: string;
    evidence?: string;
    alternatives?: string[];
}

export interface ProductQueuedFeedbackItem {
    id: string;
    text: string;
    prototypeRef?: ProductPrototypeRefInput;
    screen?: string;
    state?: string;
    anchor?: string;
}

export interface ProductRevisionRef {
    productRevisionId: string;
    agreementHash: string;
    acceptedAt: string;
    acceptedBy: string;
    destination: ProductTechnicalDestination;
    snapshotDigest: string;
    prototypeRefs: ProductPrototypeRefInput[];
}

export interface ProductSubmissionRecord {
    productRevisionId: string;
    agreementHash: string;
    submittedAt: string;
    submittedByAgent: ProductTechnicalDestination;
    submittedTurnId: string;
    submittedPlanHash: string;
}

export interface PlanProductHistory {
    version: 1;
    origin: "product";
    phase: ProductPlanningPhase;
    destination?: ProductTechnicalDestination;
    acceptedRevisions: ProductRevisionRef[];
    currentAcceptedRevisionId?: string;
    lastReopenedFromRevisionId?: string;
    lastReopenedReason?: string;
    lastReopenedAt?: string;
    submitted?: ProductSubmissionRecord;
}

export interface ProductAcceptanceEvidence {
    version: 1;
    planId: string;
    productRevisionId: string;
    agreementHash: string;
    agreementText: string;
    prototypeRefs: ProductPrototypeRefInput[];
    feasibilityFindings: ProductFeasibilityFinding[];
    decisions: string[];
    uncertainties: string[];
    acceptedAt: string;
    acceptedBy: string;
    destination: ProductTechnicalDestination;
    queuedFeedback?: ProductQueuedFeedbackItem[];
}

export type ProductAgreementExtraction =
    { kind: "found"; text: string; tokens: Token[] } | { kind: "missing" } | { kind: "multiple"; count: number };

export type ProductEligibilityAction =
    | "technical_review"
    | "manual_advance"
    | "start"
    | "resume"
    | "decompose"
    | "submit_technical"
    | "accept_product"
    | "product_review";

export type ProductEligibilityReason =
    | "invalid_product_history"
    | "missing_product_agreement"
    | "multiple_product_agreements"
    | "product_acceptance_required"
    | "agreement_changed"
    | "technical_submission_required"
    | "submission_mismatch"
    | "wrong_technical_agent"
    | "untrusted_submission_turn"
    | "parent_agreement_changed"
    | "not_product_plan";

export interface ProductEligibilityResult {
    eligible: boolean;
    isProductPlan: boolean;
    reason?: ProductEligibilityReason;
    message?: string;
    currentAgreementHash?: string;
    currentAcceptedRevisionId?: string;
}

function normalizeLineEndings(text: string): string {
    return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function headingPlainText(token: MarkedToken): string {
    if (token.type !== "heading") return "";
    return token.text.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Extract the single top-level `## Product Agreement` section using Markdown-aware token boundaries.
 * Headings inside fenced code blocks, blockquotes, lists, or tables are ignored.
 */
export function extractProductAgreement(body: string): ProductAgreementExtraction {
    const normalized = normalizeLineEndings(body);
    const tokens = Lexer.lex(normalized, { gfm: true });
    const matches: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i] as MarkedToken;
        if (token.type === "heading" && token.depth === 2 && headingPlainText(token) === "product agreement") {
            matches.push(i);
        }
    }
    if (matches.length === 0) return { kind: "missing" };
    if (matches.length > 1) return { kind: "multiple", count: matches.length };

    const start = matches[0];
    let end = tokens.length;
    for (let i = start + 1; i < tokens.length; i += 1) {
        const token = tokens[i] as MarkedToken;
        if (token.type === "heading" && token.depth <= 2) {
            end = i;
            break;
        }
    }
    const sectionTokens = tokens.slice(start, end);
    const rawText = sectionTokens
        .map((token) => token.raw)
        .join("")
        .trimEnd();
    return { kind: "found", text: rawText, tokens: sectionTokens };
}

export function normalizePrototypeRefs(refs: readonly ProductPrototypeRefInput[]): ProductPrototypeRefInput[] {
    return [...refs]
        .map((ref) => ({
            planId: ref.planId,
            prototypeId: ref.prototypeId,
            revisionId: ref.revisionId,
        }))
        .sort(
            (a, b) =>
                a.planId.localeCompare(b.planId) ||
                a.prototypeId.localeCompare(b.prototypeId) ||
                a.revisionId.localeCompare(b.revisionId),
        );
}

/**
 * Compute the product agreement hash from the normalized `## Product Agreement` Markdown structure
 * and the complete, stably ordered set of active prototype revision refs.
 */
export function productAgreementHash(body: string, prototypeRefs: readonly ProductPrototypeRefInput[]): string | null {
    const extracted = extractProductAgreement(body);
    if (extracted.kind !== "found") return null;
    const normalizedRefs = normalizePrototypeRefs(prototypeRefs);
    const payload = JSON.stringify({
        agreement: normalizeTokens(extracted.tokens),
        prototypes: normalizedRefs,
    });
    return createHash("sha256").update(payload).digest("hex");
}

function isNonEmptyString(value: string | undefined): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function isValidHexDigest(value: string | undefined): value is string {
    return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function isValidDestination(value: string | undefined): value is ProductTechnicalDestination {
    return value === "planner" || value === "architect";
}

function isValidPhase(value: string | undefined): value is ProductPlanningPhase {
    return value === "product" || value === "technical" || value === "submitted";
}

function isValidPrototypeRef(ref: ProductPrototypeRefInput | undefined): ref is ProductPrototypeRefInput {
    return Boolean(
        ref &&
        typeof ref === "object" &&
        !Array.isArray(ref) &&
        isNonEmptyString(ref.planId) &&
        isNonEmptyString(ref.prototypeId) &&
        isNonEmptyString(ref.revisionId),
    );
}

export function validateProductHistory(
    productOrigin: boolean | undefined,
    product: PlanProductHistory | undefined,
): { valid: true; history?: PlanProductHistory } | { valid: false; reason: string } {
    if (!productOrigin && product === undefined) {
        return { valid: true };
    }
    if (product === undefined || product === null || typeof product !== "object" || Array.isArray(product)) {
        return { valid: false, reason: "Product-origin Plan is missing its product-planning history." };
    }
    if (product.version !== 1) {
        return { valid: false, reason: `Unsupported product-planning history version: ${String(product.version)}.` };
    }
    if (product.origin !== "product") {
        return { valid: false, reason: "Product-planning history has an invalid origin discriminator." };
    }
    if (!isValidPhase(product.phase)) {
        return { valid: false, reason: `Product-planning history has an invalid phase: ${String(product.phase)}.` };
    }
    if (product.destination !== undefined && !isValidDestination(product.destination)) {
        return { valid: false, reason: "Product-planning history has an invalid technical destination." };
    }
    if (!Array.isArray(product.acceptedRevisions)) {
        return { valid: false, reason: "Product-planning history acceptedRevisions must be an array." };
    }
    const seenIds = new Set<string>();
    for (const rev of product.acceptedRevisions) {
        if (
            !rev ||
            typeof rev !== "object" ||
            Array.isArray(rev) ||
            !isNonEmptyString(rev.productRevisionId) ||
            !isValidHexDigest(rev.agreementHash) ||
            !isNonEmptyString(rev.acceptedAt) ||
            !isNonEmptyString(rev.acceptedBy) ||
            !isValidDestination(rev.destination) ||
            !isValidHexDigest(rev.snapshotDigest) ||
            !Array.isArray(rev.prototypeRefs) ||
            !rev.prototypeRefs.every(isValidPrototypeRef)
        ) {
            return { valid: false, reason: "Product-planning history contains an invalid accepted revision." };
        }
        if (seenIds.has(rev.productRevisionId)) {
            return {
                valid: false,
                reason: `Product-planning history contains duplicate revision "${rev.productRevisionId}".`,
            };
        }
        seenIds.add(rev.productRevisionId);
    }
    if (product.currentAcceptedRevisionId !== undefined && !seenIds.has(product.currentAcceptedRevisionId)) {
        return { valid: false, reason: "Product-planning history references a missing accepted revision." };
    }
    if (product.phase === "technical" || product.phase === "submitted") {
        if (!product.currentAcceptedRevisionId || !product.destination) {
            return {
                valid: false,
                reason: `Product-planning phase "${product.phase}" requires an accepted revision and destination.`,
            };
        }
    }
    if (product.submitted !== undefined) {
        const sub = product.submitted;
        if (
            !sub ||
            typeof sub !== "object" ||
            Array.isArray(sub) ||
            !isNonEmptyString(sub.productRevisionId) ||
            !seenIds.has(sub.productRevisionId) ||
            !isValidHexDigest(sub.agreementHash) ||
            !isNonEmptyString(sub.submittedAt) ||
            !isValidDestination(sub.submittedByAgent) ||
            !isNonEmptyString(sub.submittedTurnId) ||
            !isValidHexDigest(sub.submittedPlanHash)
        ) {
            return { valid: false, reason: "Product-planning history contains an invalid submission record." };
        }
    }
    if (product.phase === "submitted" && !product.submitted) {
        return { valid: false, reason: 'Product-planning phase "submitted" requires a submission record.' };
    }
    return { valid: true, history: product };
}

export function isRunningPlanStatus(status: PlanStatus): boolean {
    return (
        status === PlanStatuses.IN_PROGRESS ||
        status === PlanStatuses.IMPLEMENTED ||
        status === PlanStatuses.REVIEWED ||
        status === PlanStatuses.VERIFIED ||
        status === PlanStatuses.USER_VERIFIED
    );
}

export interface EvaluateProductEligibilityInput {
    productOrigin?: boolean;
    product?: PlanProductHistory;
    body: string;
    prototypeRefs: readonly ProductPrototypeRefInput[];
    action: ProductEligibilityAction;
    status?: PlanStatus;
    heldFromStatus?: PlanStatus | null;
    parentEligibility?: ProductEligibilityResult;
    agentName?: string;
    trustedSubmissionTurn?: boolean;
}

/**
 * Single authoritative product eligibility decision shared by Plan Store, workflows, Connect,
 * direct review, and Epic decomposition.
 */
export function evaluateProductEligibility(input: EvaluateProductEligibilityInput): ProductEligibilityResult {
    const isProductPlan = Boolean(input.productOrigin || input.product !== undefined);
    const parentBlocks =
        input.parentEligibility &&
        !input.parentEligibility.eligible &&
        input.status !== undefined &&
        !isRunningPlanStatus(input.status) &&
        !(input.status === PlanStatuses.ON_HOLD && input.heldFromStatus === PlanStatuses.IN_PROGRESS);

    if (!isProductPlan) {
        if (
            input.action === "accept_product" ||
            input.action === "product_review" ||
            input.action === "submit_technical"
        ) {
            return {
                eligible: false,
                isProductPlan: false,
                reason: "not_product_plan",
                message: "This operation requires a product-origin Plan.",
            };
        }
        if (parentBlocks && input.parentEligibility) {
            return {
                eligible: false,
                isProductPlan: false,
                reason: "parent_agreement_changed",
                message:
                    input.parentEligibility.message ??
                    "The parent Epic's product agreement changed. Renew parent agreement before continuing unstarted children.",
            };
        }
        return { eligible: true, isProductPlan: false };
    }

    const validation = validateProductHistory(input.productOrigin, input.product);
    if (!validation.valid || !validation.history) {
        return {
            eligible: false,
            isProductPlan: true,
            reason: "invalid_product_history",
            message: validation.valid ? "Invalid product-planning history." : validation.reason,
        };
    }

    const history = validation.history;
    const extracted = extractProductAgreement(input.body);
    if (extracted.kind === "missing") {
        if (input.action === "product_review") {
            return {
                eligible: false,
                isProductPlan: true,
                reason: "missing_product_agreement",
                message: "Add a ## Product Agreement section before product review.",
            };
        }
        return {
            eligible: false,
            isProductPlan: true,
            reason: "missing_product_agreement",
            message: "The Plan is missing its ## Product Agreement section.",
        };
    }
    if (extracted.kind === "multiple") {
        return {
            eligible: false,
            isProductPlan: true,
            reason: "multiple_product_agreements",
            message: "Keep exactly one top-level ## Product Agreement section in the Plan body.",
        };
    }

    const currentAgreementHash = productAgreementHash(input.body, input.prototypeRefs) ?? undefined;
    const currentAccepted = history.currentAcceptedRevisionId
        ? history.acceptedRevisions.find((rev) => rev.productRevisionId === history.currentAcceptedRevisionId)
        : undefined;

    if (parentBlocks && input.parentEligibility) {
        return {
            eligible: false,
            isProductPlan: true,
            reason: "parent_agreement_changed",
            message:
                input.parentEligibility.message ??
                "The parent Epic's product agreement changed. Renew parent agreement before continuing unstarted children.",
            currentAgreementHash,
            currentAcceptedRevisionId: currentAccepted?.productRevisionId,
        };
    }

    if (input.action === "product_review" || input.action === "accept_product") {
        return {
            eligible: true,
            isProductPlan: true,
            currentAgreementHash,
            currentAcceptedRevisionId: currentAccepted?.productRevisionId,
        };
    }

    // Running work survives a reopened product agreement; only invalid history (checked above) blocks it.
    if (
        (input.action === "resume" || input.action === "start") &&
        input.status !== undefined &&
        (isRunningPlanStatus(input.status) ||
            (input.status === PlanStatuses.ON_HOLD && input.heldFromStatus === PlanStatuses.IN_PROGRESS))
    ) {
        return {
            eligible: true,
            isProductPlan: true,
            currentAgreementHash,
            currentAcceptedRevisionId: currentAccepted?.productRevisionId,
        };
    }

    if (!currentAccepted || history.phase === "product") {
        return {
            eligible: false,
            isProductPlan: true,
            reason: "product_acceptance_required",
            message: "Accept the current Product Agreement before technical submission, review, or execution.",
            currentAgreementHash,
            currentAcceptedRevisionId: currentAccepted?.productRevisionId,
        };
    }

    if (currentAgreementHash !== currentAccepted.agreementHash) {
        return {
            eligible: false,
            isProductPlan: true,
            reason: "agreement_changed",
            message:
                "The ## Product Agreement section or active prototype revisions changed after product acceptance. Re-accept the product agreement before continuing.",
            currentAgreementHash,
            currentAcceptedRevisionId: currentAccepted.productRevisionId,
        };
    }

    if (input.action === "submit_technical") {
        if (input.agentName !== history.destination) {
            return {
                eligible: false,
                isProductPlan: true,
                reason: "wrong_technical_agent",
                message: `Technical submission must come from the chosen destination Agent (${history.destination}), not "${input.agentName ?? "unknown"}".`,
                currentAgreementHash,
                currentAcceptedRevisionId: currentAccepted.productRevisionId,
            };
        }
        if (!input.trustedSubmissionTurn) {
            return {
                eligible: false,
                isProductPlan: true,
                reason: "untrusted_submission_turn",
                message: "Technical submission requires the chosen Agent's live planning turn.",
                currentAgreementHash,
                currentAcceptedRevisionId: currentAccepted.productRevisionId,
            };
        }
        return {
            eligible: true,
            isProductPlan: true,
            currentAgreementHash,
            currentAcceptedRevisionId: currentAccepted.productRevisionId,
        };
    }

    if (history.phase !== "submitted" || !history.submitted) {
        return {
            eligible: false,
            isProductPlan: true,
            reason: "technical_submission_required",
            message: `Submit the technical Plan explicitly from ${history.destination} before technical review or execution.`,
            currentAgreementHash,
            currentAcceptedRevisionId: currentAccepted.productRevisionId,
        };
    }

    if (
        history.submitted.productRevisionId !== currentAccepted.productRevisionId ||
        history.submitted.agreementHash !== currentAccepted.agreementHash ||
        history.submitted.agreementHash !== currentAgreementHash ||
        history.submitted.submittedByAgent !== history.destination
    ) {
        return {
            eligible: false,
            isProductPlan: true,
            reason: "submission_mismatch",
            message:
                "The technical submission does not match the currently accepted product agreement and destination.",
            currentAgreementHash,
            currentAcceptedRevisionId: currentAccepted.productRevisionId,
        };
    }

    if (
        (input.action === "start" || input.action === "resume" || input.action === "decompose") &&
        input.status === PlanStatuses.DRAFT &&
        history.submitted.submittedPlanHash !== approvalHash(input.body)
    ) {
        return {
            eligible: false,
            isProductPlan: true,
            reason: "submission_mismatch",
            message: "The technical Plan changed after submission. Resubmit before continuing.",
            currentAgreementHash,
            currentAcceptedRevisionId: currentAccepted.productRevisionId,
        };
    }

    return {
        eligible: true,
        isProductPlan: true,
        currentAgreementHash,
        currentAcceptedRevisionId: currentAccepted.productRevisionId,
    };
}

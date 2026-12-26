import { expect, test } from "bun:test";
import {
    approvalHash,
    evaluateProductEligibility,
    extractProductAgreement,
    normalizePrototypeRefs,
    productAgreementHash,
    validateProductHistory,
    type PlanProductHistory,
    type ProductPrototypeRefInput,
} from "./index.ts";

const sampleRefA: ProductPrototypeRefInput = {
    planId: "plan-1",
    prototypeId: "checkout",
    revisionId: "rev-1",
};
const sampleRefB: ProductPrototypeRefInput = {
    planId: "plan-1",
    prototypeId: "banner",
    revisionId: "rev-2",
};

const AGREEMENT_BODY = [
    "# Saved Checkout",
    "",
    "## Product Agreement",
    "",
    "Restore cart after tab close.",
    "",
    "## Technical Plan",
    "",
    "Store locally.",
].join("\n");

const AGREEMENT_HASH = productAgreementHash(AGREEMENT_BODY, [sampleRefA])!;
const SNAPSHOT_DIGEST = "a".repeat(64);

function makeHistory(overrides: Partial<PlanProductHistory> = {}): PlanProductHistory {
    return {
        version: 1,
        origin: "product",
        phase: "product",
        acceptedRevisions: [],
        ...overrides,
    };
}

function makeAcceptedHistory(phase: "technical" | "submitted" | "product" = "technical"): PlanProductHistory {
    const rev = {
        productRevisionId: "prod-rev-1",
        agreementHash: AGREEMENT_HASH,
        acceptedAt: "2026-01-01T00:00:00.000Z",
        acceptedBy: "owner",
        destination: "planner" as const,
        snapshotDigest: SNAPSHOT_DIGEST,
        prototypeRefs: [sampleRefA],
    };
    return {
        version: 1,
        origin: "product",
        phase,
        destination: "planner",
        acceptedRevisions: [rev],
        currentAcceptedRevisionId: rev.productRevisionId,
        ...(phase === "submitted"
            ? {
                  submitted: {
                      productRevisionId: rev.productRevisionId,
                      agreementHash: AGREEMENT_HASH,
                      submittedAt: "2026-01-01T01:00:00.000Z",
                      submittedByAgent: "planner" as const,
                      submittedTurnId: "turn-1",
                      submittedPlanHash: approvalHash(AGREEMENT_BODY),
                  },
              }
            : {}),
    };
}

test("extractProductAgreement finds one editable section and ignores fenced headings", () => {
    const body = [
        "# Draft",
        "```md",
        "## Product Agreement",
        "ignored fenced example",
        "```",
        "",
        "## Product Agreement",
        "Restore cart after tab close.",
        "",
        "## Technical Plan",
        "Store locally.",
    ].join("\n");

    const extracted = extractProductAgreement(body);
    expect(extracted.kind).toBe("found");
    if (extracted.kind === "found") {
        expect(extracted.text).toBe("## Product Agreement\nRestore cart after tab close.");
    }
});

test("extractProductAgreement reports missing and duplicate sections", () => {
    expect(extractProductAgreement("# Plan\n\n## Objective\nShip it.").kind).toBe("missing");

    const dup = ["## Product Agreement", "First", "## Product Agreement", "Second"].join("\n");
    const extracted = extractProductAgreement(dup);
    expect(extracted.kind).toBe("multiple");
    if (extracted.kind === "multiple") {
        expect(extracted.count).toBe(2);
    }
});

test("productAgreementHash is order-stable across prototypes and distinct from approvalHash", () => {
    const bodyA = "# Draft\n\n## Product Agreement\n\nRestore cart\nafter tab close.";
    const bodyB = "# Draft\n\n## Product Agreement\n\nRestore cart after tab close.";
    const refsOne = normalizePrototypeRefs([sampleRefA, sampleRefB]);
    const refsTwo = normalizePrototypeRefs([sampleRefB, sampleRefA]);

    expect(refsOne).toEqual(refsTwo);
    const hashOne = productAgreementHash(bodyA, refsOne)!;
    const hashTwo = productAgreementHash(bodyB, refsTwo)!;
    expect(hashOne).toBe(hashTwo);
    expect(hashOne).not.toBe(approvalHash(bodyA));

    const hashChangedProto = productAgreementHash(bodyA, [{ ...sampleRefA, revisionId: "rev-2" }]);
    expect(hashChangedProto).not.toBe(hashOne);
});

test("validateProductHistory rejects malformed phase/acceptance/submission states", () => {
    expect(validateProductHistory(true, makeHistory()).valid).toBe(true);
    expect(validateProductHistory(true, makeHistory({ phase: "technical" })).valid).toBe(false);
    expect(validateProductHistory(true, makeAcceptedHistory("technical")).valid).toBe(true);
    expect(
        validateProductHistory(
            true,
            makeHistory({
                ...makeAcceptedHistory("technical"),
                phase: "submitted",
                submitted: undefined,
            }),
        ).valid,
    ).toBe(false);
    expect(validateProductHistory(true, makeAcceptedHistory("submitted")).valid).toBe(true);
});

test("evaluateProductEligibility permits ordinary technical Plans and blocks unsubmitted product Plans", () => {
    expect(
        evaluateProductEligibility({
            body: "# Ordinary\n\nBody.",
            prototypeRefs: [],
            status: "draft",
            action: "technical_review",
        }).eligible,
    ).toBe(true);

    expect(
        evaluateProductEligibility({
            productOrigin: true,
            product: makeHistory({ phase: "product" }),
            body: AGREEMENT_BODY,
            prototypeRefs: [sampleRefA],
            status: "draft",
            action: "technical_review",
        }).eligible,
    ).toBe(false);

    expect(
        evaluateProductEligibility({
            productOrigin: true,
            product: makeAcceptedHistory("technical"),
            body: AGREEMENT_BODY,
            prototypeRefs: [sampleRefA],
            status: "draft",
            action: "technical_review",
        }).eligible,
    ).toBe(false);

    expect(
        evaluateProductEligibility({
            productOrigin: true,
            product: makeAcceptedHistory("submitted"),
            body: AGREEMENT_BODY,
            prototypeRefs: [sampleRefA],
            status: "draft",
            action: "technical_review",
        }).eligible,
    ).toBe(true);
});

test("evaluateProductEligibility lets running work survive reopened product agreement unless history is invalid", () => {
    const reopened = makeAcceptedHistory("product");

    expect(
        evaluateProductEligibility({
            productOrigin: true,
            product: reopened,
            body: `${AGREEMENT_BODY}\nChanged`,
            prototypeRefs: [sampleRefA],
            status: "in_progress",
            action: "resume",
        }).eligible,
    ).toBe(true);
    expect(
        evaluateProductEligibility({
            productOrigin: true,
            product: reopened,
            body: `${AGREEMENT_BODY}\nChanged`,
            prototypeRefs: [sampleRefA],
            status: "on_hold",
            heldFromStatus: "in_progress",
            action: "resume",
        }).eligible,
    ).toBe(true);
    expect(
        evaluateProductEligibility({
            productOrigin: true,
            product: reopened,
            body: `${AGREEMENT_BODY}\nChanged`,
            prototypeRefs: [sampleRefA],
            status: "on_hold",
            heldFromStatus: "ready_for_work",
            action: "resume",
        }).eligible,
    ).toBe(false);
    expect(
        evaluateProductEligibility({
            productOrigin: true,
            product: reopened,
            body: AGREEMENT_BODY,
            prototypeRefs: [sampleRefA],
            status: "approved",
            action: "start",
        }).eligible,
    ).toBe(false);

    expect(
        evaluateProductEligibility({
            productOrigin: true,
            product: makeHistory({ phase: "submitted" }),
            body: AGREEMENT_BODY,
            prototypeRefs: [sampleRefA],
            status: "in_progress",
            action: "resume",
        }).eligible,
    ).toBe(false);
});

test("evaluateProductEligibility blocks child approval/start when parent product agreement is reopened", () => {
    const parentEligibility = evaluateProductEligibility({
        productOrigin: true,
        product: makeAcceptedHistory("product"),
        body: AGREEMENT_BODY,
        prototypeRefs: [sampleRefA],
        status: "draft",
        action: "technical_review",
    });
    expect(parentEligibility.eligible).toBe(false);

    expect(
        evaluateProductEligibility({
            body: "# Child Plan\n\nBody.",
            prototypeRefs: [],
            status: "draft",
            action: "technical_review",
            parentEligibility,
        }).eligible,
    ).toBe(false);
});

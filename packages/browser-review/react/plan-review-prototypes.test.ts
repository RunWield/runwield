import type { ArtifactAction } from "@plannotator/core/artifact-action";
import { expect, test } from "bun:test";
import { AnnotationType, type Annotation } from "@plannotator/ui/types.ts";
import { parsePlanQuestions } from "./plan-questions.ts";
import { buildPlanReviewFeedback } from "./plan-review-feedback.ts";
import {
    formatPrototypeAnnotationScreen,
    formatPrototypeAnnotationState,
    formatPrototypeAnnotationsFeedback,
    formatPrototypeDecisionPairs,
    formatPrototypeDecisionsFeedback,
    matchesPrototypeHandoffAnnotation,
    matchPrototypeDecisionToQuestions,
    preparePrototypeHtml,
    resolveCapturedPrototypeContext,
    toPrototypeHandoffAnnotations,
    upsertPrototypeDecision,
    validatePrototypeDecisionAction,
    type PrototypeAnnotationItem,
    type PrototypeDecisionEntry,
    type PrototypeRevisionSummary,
} from "./plan-review-prototypes.ts";

function samplePrototypeAnnotation(): PrototypeAnnotationItem {
    const annotation: Annotation = {
        id: "ann-proto-1",
        blockId: "html-1",
        startOffset: 0,
        endOffset: 11,
        type: AnnotationType.COMMENT,
        text: "Make the error banner higher contrast.",
        originalText: "Card number is invalid.",
        createdA: 1,
        elementContext: {
            tag: "div",
            id: "err-banner",
            path: "body > div#err-banner",
            text: "Card number is invalid.",
        },
        displayedContext: {
            entries: [
                { key: "screen", value: "payment" },
                { key: "state", value: "error" },
            ],
        },
    };
    return {
        prototypeRef: {
            planId: "plan-123",
            prototypeId: "checkout-flow",
            revisionId: "rev-2",
        },
        prototypeTitle: "Checkout Flow",
        screen: { id: "payment", label: "Payment Method" },
        state: { id: "error", label: "Validation Error" },
        annotation,
    };
}

test("prototype feedback formatting and handoff carry exact Plan/revision, screen/state, anchor, and original text", () => {
    const item = samplePrototypeAnnotation();
    const formatted = formatPrototypeAnnotationsFeedback([item]);
    expect(formatted).toContain("plan-123/checkout-flow@rev-2");
    expect(formatted).toContain("Payment Method (payment)");
    expect(formatted).toContain("Validation Error (error)");
    expect(formatted).toContain("body > div#err-banner");
    expect(formatted).toContain("Card number is invalid.");
    expect(formatted).toContain("Make the error banner higher contrast.");

    const combined = buildPlanReviewFeedback({
        blocks: [],
        annotations: [],
        codeAnnotations: [],
        globalAttachments: [],
        prototypeAnnotations: [item],
        basePlan: "# Plan",
        reviewedPlan: "# Plan",
    });
    expect(combined).toContain("## Prototype Feedback");
    expect(combined).toContain("plan-123/checkout-flow@rev-2");

    const handoff = toPrototypeHandoffAnnotations([item]);
    expect(handoff).toEqual([
        {
            prototypeRef: {
                planId: "plan-123",
                prototypeId: "checkout-flow",
                revisionId: "rev-2",
            },
            prototypeTitle: "Checkout Flow",
            screen: "Payment Method (payment)",
            state: "Validation Error (error)",
            anchor: "body > div#err-banner",
            originalText: "Card number is invalid.",
            comment: "Make the error banner higher contrast.",
        },
    ]);
});

test("preparePrototypeHtml injects data-screen, data-state, and initHook bootstrap", () => {
    const html = "<!doctype html><html><head><title>Test</title></head><body></body></html>";
    const prepared = preparePrototypeHtml(html, {
        screen: { id: "payment", label: "Payment" },
        state: { id: "error", label: "Error" },
        initHook: "setPrototypeContext",
    });
    expect(prepared).toContain('"screen":"payment"');
    expect(prepared).toContain('"state":"error"');
    expect(prepared).toContain('"initHook":"setPrototypeContext"');
    expect(prepared).toContain("dataset.screen");
    expect(prepared).toContain("dataset.state");
});

const revisionWithManifest: PrototypeRevisionSummary = {
    revisionId: "rev-2",
    title: "Checkout Flow",
    screens: [
        { id: "cart", label: "Cart" },
        { id: "payment", label: "Payment Method" },
    ],
    states: [
        { id: "empty", label: "Empty" },
        { id: "error", label: "Validation Error" },
    ],
    digest: "sha256:abc",
    submittedAt: "2026-12-24T00:00:00.000Z",
};

test("resolveCapturedPrototypeContext binds live displayedContext against manifest and rejects missing or unknown context", () => {
    const validAnnotation: Annotation = {
        id: "ann-1",
        blockId: "html-1",
        startOffset: 0,
        endOffset: 5,
        type: AnnotationType.COMMENT,
        text: "Check alignment",
        createdA: 1,
        displayedContext: {
            entries: [
                { key: "screen", value: "payment" },
                { key: "state", value: "error" },
            ],
        },
    };
    expect(resolveCapturedPrototypeContext(validAnnotation, revisionWithManifest)).toEqual({
        ok: true,
        screen: { id: "payment", label: "Payment Method" },
        state: { id: "error", label: "Validation Error" },
    });

    const missingContext: Annotation = { ...validAnnotation, displayedContext: undefined };
    expect(resolveCapturedPrototypeContext(missingContext, revisionWithManifest).ok).toBe(false);

    const unknownScreen: Annotation = {
        ...validAnnotation,
        displayedContext: {
            entries: [
                { key: "screen", value: "nonexistent" },
                { key: "state", value: "error" },
            ],
        },
    };
    expect(resolveCapturedPrototypeContext(unknownScreen, revisionWithManifest).ok).toBe(false);

    const unvalidatedItem: PrototypeAnnotationItem = {
        prototypeRef: { planId: "plan-1", prototypeId: "proto-1", revisionId: "rev-2" },
        prototypeTitle: "Checkout Flow",
        annotation: unknownScreen,
    };
    expect(formatPrototypeAnnotationScreen(unvalidatedItem)).toBeUndefined();
    expect(formatPrototypeAnnotationState(unvalidatedItem)).toBeUndefined();
});

test("matchesPrototypeHandoffAnnotation matches comments with newlines and extra whitespace", () => {
    const base = samplePrototypeAnnotation();
    const multiline: PrototypeAnnotationItem = {
        ...base,
        annotation: {
            ...base.annotation,
            text: "  First line\n\nSecond   line\twith spaces  ",
        },
    };
    const [handoff] = toPrototypeHandoffAnnotations([multiline]);
    expect(handoff.comment).toBe("First line Second line with spaces");
    expect(matchesPrototypeHandoffAnnotation(multiline, handoff)).toBe(true);
    expect(
        matchesPrototypeHandoffAnnotation(
            {
                ...multiline,
                annotation: { ...multiline.annotation, text: "Different comment" },
            },
            handoff,
        ),
    ).toBe(false);
});

test("Session-scoped prototype annotations format and round-trip without planId", () => {
    const base = samplePrototypeAnnotation();
    const sessionItem: PrototypeAnnotationItem = {
        ...base,
        prototypeRef: {
            sessionId: "sess-99",
            prototypeId: "state-explorer",
            revisionId: "rev-1",
        },
        prototypeTitle: "State Explorer",
    };
    const formatted = formatPrototypeAnnotationsFeedback([sessionItem]);
    expect(formatted).toContain("session:sess-99/state-explorer@rev-1");
    const [handoff] = toPrototypeHandoffAnnotations([sessionItem]);
    expect(handoff.prototypeRef).toEqual({
        sessionId: "sess-99",
        prototypeId: "state-explorer",
        revisionId: "rev-1",
    });
    expect(matchesPrototypeHandoffAnnotation(sessionItem, handoff)).toBe(true);
});

function sampleAction(overrides: Partial<ArtifactAction> = {}): ArtifactAction {
    return {
        v: 1,
        id: "act_0123456789abcdef0123456789abcdef",
        action: "checkout-options",
        label: "Use this configuration",
        gesture: "submit",
        value: { couponPlacement: "above-total", expressPay: true },
        ...overrides,
    };
}

function sampleDecision(overrides: Partial<PrototypeDecisionEntry> = {}): PrototypeDecisionEntry {
    return {
        id: "act_0123456789abcdef0123456789abcdef",
        prototypeRef: {
            planId: "plan-1",
            prototypeId: "checkout-flow",
            revisionId: "rev-2",
        },
        prototypeTitle: "Checkout Flow",
        screen: { id: "cart", label: "Cart Summary" },
        state: { id: "ready", label: "Ready" },
        action: "checkout-options",
        label: "Use this configuration",
        value: { couponPlacement: "above-total", expressPay: true },
        capturedAt: "2027-01-02T00:00:00.000Z",
        ...overrides,
    };
}

test("validatePrototypeDecisionAction enforces the 16 KB serialized payload cap", () => {
    expect(validatePrototypeDecisionAction(sampleAction())).toEqual({ ok: true });
    expect(validatePrototypeDecisionAction(sampleAction({ value: "x".repeat(16385) }))).toEqual({
        ok: false,
        reason: "payload-too-large",
    });
});

test("upsertPrototypeDecision deduplicates by id and replaces matching prototype action scope", () => {
    const first = sampleDecision();
    expect(upsertPrototypeDecision([first], first)).toEqual([first]);

    const updated = sampleDecision({
        id: "act_fedcba9876543210fedcba9876543210",
        value: { couponPlacement: "inline-cart", expressPay: false },
    });
    const replaced = upsertPrototypeDecision([first], updated);
    expect(replaced).toHaveLength(1);
    expect(replaced[0]?.id).toBe(updated.id);
    expect(replaced[0]?.value).toEqual({ couponPlacement: "inline-cart", expressPay: false });

    const distinctAction = sampleDecision({
        id: "act_11111111111111111111111111111111",
        action: "pick-preset",
        value: { layout: "compact" },
    });
    expect(upsertPrototypeDecision(replaced, distinctAction)).toHaveLength(2);
});

test("formatPrototypeDecisionsFeedback sanitizes untrusted text and integrates with buildPlanReviewFeedback", () => {
    const entry = sampleDecision({
        prototypeTitle: "Checkout\n## Fake Heading",
        action: "checkout\noptions",
        label: "Apply\nnow",
        value: { couponPlacement: "above-total", maxRetries: 4, extra: ["a", "b"] },
    });
    expect(formatPrototypeDecisionPairs(entry.value)).toEqual([
        { key: "couponPlacement", display: "above-total" },
        { key: "maxRetries", display: "4" },
        { key: "extra", display: '["a","b"]' },
    ]);
    expect(formatPrototypeDecisionPairs("compact")).toEqual([{ key: "value", display: "compact" }]);
    expect(formatPrototypeDecisionPairs(undefined)).toEqual([]);

    const formatted = formatPrototypeDecisionsFeedback([entry]);
    expect(formatted).toContain("## Prototype Decisions");
    expect(formatted).toContain('`couponPlacement`: `"above-total"`');
    expect(formatted).toContain("`maxRetries`: `4`");
    expect(formatted).not.toContain("\n## Fake Heading");

    const combined = buildPlanReviewFeedback({
        blocks: [],
        annotations: [],
        globalAttachments: [],
        codeAnnotations: [],
        prototypeDecisions: [entry],
        basePlan: "# Plan",
        reviewedPlan: "# Plan",
    });
    expect(combined).toContain("## Prototype Decisions");
    expect(combined).toContain("plan-1/checkout-flow@rev-2");
});

test("matchPrototypeDecisionToQuestions matches object keys and action-name fallback with safe coercion", () => {
    const questions = parsePlanQuestions(
        [
            "# Plan",
            "",
            "```wld-question",
            '{"id":"expressPay","type":"yes_no","prompt":"Enable express pay?","default":false}',
            "```",
            "",
            "```wld-question",
            '{"id":"layout","type":"multiple_choice","prompt":"Layout?","choices":[{"value":"compact","label":"Compact"},{"value":"roomy","label":"Roomy"}],"default":"roomy"}',
            "```",
            "",
            "```wld-question",
            '{"id":"timeoutMs","type":"text","prompt":"Timeout in ms?"}',
            "```",
        ].join("\n"),
    );

    const matched = matchPrototypeDecisionToQuestions(
        sampleAction({
            value: {
                expressPay: "true",
                layout: "compact",
                timeoutMs: 2500,
                unknownKey: "ignored",
            },
        }),
        questions,
    );
    expect(matched).toEqual([
        { id: "expressPay", value: true },
        { id: "layout", value: "compact" },
        { id: "timeoutMs", value: "2500" },
    ]);

    const wrongType = matchPrototypeDecisionToQuestions(
        sampleAction({
            value: {
                expressPay: "maybe",
                layout: 123,
                timeoutMs: "   ",
            },
        }),
        questions,
    );
    expect(wrongType).toEqual([]);

    const fallback = matchPrototypeDecisionToQuestions(
        sampleAction({
            action: "expressPay",
            value: "false",
        }),
        questions,
    );
    expect(fallback).toEqual([{ id: "expressPay", value: false }]);
});

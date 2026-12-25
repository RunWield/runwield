import { expect, test } from "bun:test";
import { AnnotationType, type Annotation } from "@plannotator/ui/types.ts";
import { buildPlanReviewFeedback } from "./plan-review-feedback.ts";
import {
    formatPrototypeAnnotationsFeedback,
    preparePrototypeHtml,
    toPrototypeHandoffAnnotations,
    type PrototypeAnnotationItem,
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
        htmlElementContext: {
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

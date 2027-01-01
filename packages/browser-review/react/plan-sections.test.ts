import { expect, test } from "bun:test";
import type { Block } from "@plannotator/ui/types.ts";
import { findExecutionSections, findSectionForBlockId } from "./plan-sections.ts";

function heading(id: string, level: number, content: string): Block {
    return { id, type: "heading", level, content, order: 0, startLine: 1 };
}

function paragraph(id: string, content: string): Block {
    return { id, type: "paragraph", content, order: 0, startLine: 1 };
}

function listItem(id: string, content: string): Block {
    return { id, type: "list-item", content, order: 0, startLine: 1 };
}

test("findExecutionSections matches canonical Execution sections in new order and legacy order", () => {
    const newOrder: Block[] = [
        heading("h1", 1, "Plan Title"),
        heading("ctx", 2, "Context"),
        paragraph("ctx-p", "Context body"),
        heading("app", 2, "Approach"),
        paragraph("app-p", "Approach body"),
        heading("edge", 2, "Edge Cases & Considerations"),
        listItem("edge-1", "Risk one"),
        heading("surf", 2, "Expected Change Surface"),
        listItem("surf-1", "file-a.ts"),
        listItem("surf-2", "file-b.ts"),
        heading("reuse", 2, "Reuse Opportunities"),
        listItem("reuse-1", "helper.ts"),
        heading("steps", 2, "Implementation Steps"),
        listItem("step-1", "Step 1"),
        heading("ver", 2, "Verification Plan"),
        listItem("ver-1", "Run test"),
        heading("scen", 3, "Scenarios"),
        listItem("scen-1", "Scenario 1"),
    ];

    const sections = findExecutionSections(newOrder, [
        { blockId: "step-1" },
        { blockId: "scen-1" },
        { blockId: "ctx-p" },
    ]);
    expect(sections.map((section) => section.title)).toEqual([
        "Expected Change Surface",
        "Reuse Opportunities",
        "Implementation Steps",
        "Verification Plan",
    ]);
    expect(sections.map((section) => section.countLabel)).toEqual(["2 boundaries", "1 helper", "1 step", "2 checks"]);
    expect(sections.map((section) => section.annotationCount)).toEqual([0, 0, 1, 1]);
    expect(sections[3]?.bodyBlockIds).toContain("scen");
    expect(sections[3]?.bodyBlockIds).toContain("scen-1");
    expect(findSectionForBlockId(sections, "scen-1")).toBe("verification-plan");
    expect(findSectionForBlockId(sections, "edge-1")).toBeNull();

    // Legacy order with Edge Cases at the bottom still excludes Edge Cases from collapsed sections.
    const legacyOrder: Block[] = [
        heading("h1", 1, "Legacy"),
        heading("steps", 2, "Implementation Steps"),
        listItem("step-1", "Step 1"),
        heading("edge", 2, "Edge Cases & Considerations"),
        listItem("edge-1", "Risk"),
    ];
    const legacySections = findExecutionSections(legacyOrder, []);
    expect(legacySections).toHaveLength(1);
    expect(legacySections[0]?.bodyBlockIds).toEqual(["step-1"]);
});

test("findExecutionSections collapses placeholder Approval Confirmation and keeps real supersedes visible", () => {
    const placeholderPlan: Block[] = [
        heading("steps", 2, "Implementation Steps"),
        listItem("step-1", "Step 1"),
        heading("approval", 2, "Approval Confirmation"),
        paragraph("approval-p", "No `supersedes` Work Record IDs are proposed for this Plan."),
        heading("ver", 2, "Verification Plan"),
        listItem("ver-1", "Check 1"),
    ];
    const placeholderSections = findExecutionSections(placeholderPlan, []);
    expect(placeholderSections.map((section) => [section.title, section.countLabel])).toEqual([
        ["Implementation Steps", "1 step"],
        ["Approval Confirmation", "0 supersedes"],
        ["Verification Plan", "1 check"],
    ]);

    const realSupersedesPlan: Block[] = [
        heading("edge", 2, "Edge Cases & Considerations"),
        listItem("edge-1", "Risk one"),
        heading("approval", 2, "Approval Confirmation"),
        listItem("approval-1", "WR-123 — replaces old auth flow"),
        heading("steps", 2, "Implementation Steps"),
        listItem("step-1", "Step 1"),
    ];
    const realSections = findExecutionSections(realSupersedesPlan, []);
    expect(realSections.map((section) => section.title)).toEqual(["Implementation Steps"]);
});

test("findExecutionSections returns empty list for non-canonical plans", () => {
    const productDraft: Block[] = [
        heading("h1", 1, "Product Draft"),
        heading("pa", 2, "Product Agreement"),
        paragraph("pa-p", "Who does what."),
    ];
    expect(findExecutionSections(productDraft, [])).toEqual([]);
});

import { test } from "node:test";
import { Markdown } from "@earendil-works/pi-tui";
import { getMarkdownTheme, initRunWieldTheme } from "@runwield/terminal-theme";
import stripAnsi from "strip-ansi";
import { assertStringIncludes } from "../../test-support/assertions.ts";
import { buildDeliveryReport } from "@runwield/workflow/delivery-report";
import { deliveryReportMarkdown } from "./delivery-report-markdown.ts";

test("TUI delivery reports show the landing branch and missing check totals", () => {
    const report = buildDeliveryReport({
        planName: "example",
        attrs: { deliveryBranch: "plan/example" },
        guidedReview: "auto",
        codeReview: "always",
        workRecordFailed: false,
        semanticRequired: true,
        scenarioEvidence: {
            resultsSource: "none",
            rows: [{ id: "PLAN-2", result: "tagged; suite passed", matches: ["checks.test.ts"] }],
            duplicateDeclarations: [{ id: "PLAN-2", paths: ["guide.md", "notes.md"] }],
        },
    });
    initRunWieldTheme();
    const text = stripAnsi(
        new Markdown(deliveryReportMarkdown(report), 0, 0, getMarkdownTheme()).render(120).join("\n"),
    );
    assertStringIncludes(text, "Landing branch: plan/example");
    assertStringIncludes(text, "totals unavailable");
    assertStringIncludes(text, "Duplicate declaration of PLAN-2: guide.md, notes.md.");
    assertStringIncludes(text, "│ PLAN-2");
    assertStringIncludes(text, "│ tagged; suite passed │ checks.test.ts");
});

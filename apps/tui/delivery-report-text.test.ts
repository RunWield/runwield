import { test } from "node:test";
import { assertStringIncludes } from "../../test-support/assertions.ts";
import { buildDeliveryReport } from "@runwield/workflow/delivery-report";
import { deliveryReportText } from "./delivery-report-text.ts";

test("TUI delivery reports show the landing branch and missing check totals", () => {
    const report = buildDeliveryReport({
        planName: "example",
        attrs: { deliveryBranch: "plan/example" },
        guidedReview: "auto",
        codeReview: "always",
        workRecordFailed: false,
        semanticRequired: true,
    });
    const text = deliveryReportText(report);
    assertStringIncludes(text, "Landing branch: plan/example");
    assertStringIncludes(text, "totals unavailable");
});

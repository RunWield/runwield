import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildDeliveryReport } from "@runwield/workflow/delivery-report";
import { mergeSessionTimelineItems, reduceSessionEvents, SessionTimeline } from "./components/SessionTimeline.tsx";

test("Plan Branch completion card names the landing and the user's next merge", () => {
    const report = buildDeliveryReport({
        planName: "example",
        attrs: { targetBranch: "release", deliveryBranch: "plan/example" },
        publication: {
            landingBranch: "plan/example",
            validatedCommit: "a".repeat(40),
            publishedCommit: "b".repeat(40),
            verifiedAt: "2026-10-08T10:00:00Z",
        },
        guidedReview: "auto",
        codeReview: "none",
        workRecordFailed: false,
        semanticRequired: true,
    });
    const items = reduceSessionEvents([
        {
            type: "system_status",
            eventId: "off-path",
            message: "Delivered",
            validationProgress: { deliveryReport: report },
        },
    ]);
    const html = renderToStaticMarkup(createElement(SessionTimeline, { items, sessionPath: "/projects/p/sessions/s" }));
    assertStringIncludes(html, "<h3>Ready for your merge/PR</h3>");
    assertStringIncludes(html, "<dt>Landing branch</dt><dd>plan/example</dd>");
    assertStringIncludes(html, "open a PR to release");
});

test("delivery report survives replay as an inline Session card with safe artifact links", () => {
    const report = buildDeliveryReport({
        planName: "<script>fixture</script>",
        attrs: { planId: "fixture", workRecord: { status: "generated", path: "work-records/example-record" } },
        guidedReview: "auto",
        codeReview: "none",
        workRecordFailed: false,
        semanticRequired: true,
    });
    report.scenarios = [
        {
            id: "PLAN-1",
            result: "test passed",
            matches: [{ name: "PLAN-1: checks <sample>", className: "", status: "passed" }],
        },
    ];
    report.artifacts[0].artifactId = "id/with?characters";
    const events = [
        {
            type: "system_status",
            eventId: "receipt-1",
            message: "Delivered",
            validationProgress: { deliveryReport: report },
        },
    ];
    const items = reduceSessionEvents(events);
    assertEquals(items[0].kind, "delivery-report");
    const html = renderToStaticMarkup(createElement(SessionTimeline, { items, sessionPath: "/projects/p/sessions/s" }));
    assertStringIncludes(html, 'aria-label="Delivery evidence"');
    assertStringIncludes(html, "/projects/p/sessions/s/artifacts/id%2Fwith%3Fcharacters");
    assertStringIncludes(html, ">Work Record</a>");
    assertStringIncludes(html, "<caption>Scenario evidence</caption>");
    assertStringIncludes(html, '<th scope="row"><code>PLAN-1</code></th><td>test passed</td>');
    assertStringIncludes(html, "PLAN-1: checks &lt;sample&gt; (passed)");
    assertStringIncludes(html, "Not recorded");
    assertEquals(html.includes("in browser"), false);
    assertEquals(html.includes('aria-label="Delivery artifacts"'), false);
    assertEquals(html.includes("<script>fixture"), false);
});

test("Workspace shows one Delivery Report while the same event is live and saved", () => {
    const report = buildDeliveryReport({
        planName: "example",
        attrs: { planId: "example" },
        guidedReview: "auto",
        codeReview: "none",
        workRecordFailed: false,
        semanticRequired: true,
    });
    const status = {
        type: "system_status",
        messageId: "delivery-message",
        validationProgress: { deliveryReport: report },
    };
    const first = { ...status, timestamp: "2026-12-19T00:00:00.000Z" };
    const committed = reduceSessionEvents([{ ...first, eventId: "saved-delivery-cursor" }]);
    const live = reduceSessionEvents([first], { source: "transient" });
    const timeline = mergeSessionTimelineItems(committed, live);
    assertEquals(
        timeline.filter(({ kind }) => kind === "delivery-report").map(({ source }) => source),
        ["committed"],
    );

    const updatedReport = {
        ...report,
        rows: report.rows.map((row) => (row.label === "Work Record" ? { ...row, outcome: "Created" } : row)),
    };
    const update = {
        ...status,
        timestamp: "2026-12-19T00:00:01.000Z",
        validationProgress: { deliveryReport: updatedReport },
    };
    const updatedLive = reduceSessionEvents([update], { source: "transient" });
    const replayed = reduceSessionEvents([
        { ...first, eventId: "saved-delivery-cursor" },
        { ...update, eventId: "saved-update-cursor" },
    ]);
    for (const items of [
        mergeSessionTimelineItems(committed, updatedLive),
        mergeSessionTimelineItems(replayed, live),
        replayed,
    ]) {
        const cards = items.filter(({ kind }) => kind === "delivery-report");
        assertEquals(
            cards.map(({ report }) => report?.rows),
            [updatedReport.rows],
        );
    }
});

import { test, expect } from "bun:test";
import type { DeliveryReport } from "@runwield/workflow/delivery-report";
import { planCommandFixture } from "./plans-command-test-fixture.ts";

const report: DeliveryReport = {
    version: 1,
    planName: "documentation",
    heading: "Code delivered",
    deliveredCommit: "published",
    rows: [{ label: "Mechanical tests / CI", outcome: "Passed", detail: "1 recorded run.", tone: "success" }],
    scenarios: [
        {
            id: "PLAN-1",
            result: "test passed",
            matches: [
                { name: "PLAN-1: checks the guide", className: "", status: "passed" },
                { name: "PLAN-1: checks the index", className: "", status: "skipped" },
            ],
        },
    ],
    artifacts: [{ kind: "report", path: "delivery/id", title: "Delivery Report", artifactId: "session-only" }],
    settings: "codereview = ask",
    workRecordFailed: false,
};

test("plans report reads stored text and JSON, including after archive", async () => {
    const { plans, run } = await planCommandFixture();
    const plan = await plans.write({ name: report.planName, body: "Update the guide." });
    const writer = await plans.lock(plan.id, "delivery");
    const json = JSON.stringify(report, null, 2);
    await plans.saveDeliveryReport(writer, json);
    await plans.unlock(writer);
    await plans.archive(plan.id);
    const text = await run("report", plan.id);
    expect(text).toContain("Delivered commit: published");
    expect(text).toContain("Mechanical tests / CI: Passed");
    expect(text).toContain(
        "PLAN-1 | test passed | PLAN-1: checks the guide (passed), PLAN-1: checks the index (skipped)",
    );
    expect(text).not.toContain("\x1b");
    expect(text).not.toContain("Click an artifact link");
    expect(await run("report", `archived/${plan.name}`, "--json")).toBe(json);
});

test("plans report exits non-zero and names the Plan when no report exists", async () => {
    const { plans, run } = await planCommandFixture();
    const plan = await plans.write({ name: "older", body: "Previously delivered." });
    await expect(run("report", plan.name)).rejects.toMatchObject({
        code: 1,
        stderr: "No delivery report recorded for older.\n",
    });
});

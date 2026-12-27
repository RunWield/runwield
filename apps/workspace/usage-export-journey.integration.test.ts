import { workflowMetrics } from "@runwield/workflow/metrics";
import process from "node:process";
import { test } from "node:test";
import { setSystemTime } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ok as assert } from "node:assert/strict";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { assertEquals } from "../../test-support/assertions.ts";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { runInstallCommand } from "../cli/cmd/install/index.ts";
import { resolveApprovedMetricsExporters } from "@runwield/workflow/metrics-exporters";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { grantMetricsExportDestination } from "../cli/metrics-export/metrics-export-grants.ts";
import { readMetricsExportStatus, runMetricsExportCycle } from "../cli/metrics-export/metrics-export-scheduler.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import {
    attributes,
    copyProduction,
    metadata,
    native,
    readback,
    span,
    withServer,
    type LangfuseReadback,
} from "../../test-support/langfuse-exporter-fixture.ts";
import {
    configureJourneyModel,
    journeyRows,
    PRIVATE_TEXT,
    readJourneyReport,
    runJourneyCli,
    recordJourneyHistoricalAgyUsage,
    runJourneyGuide,
} from "../../test-support/integration/workflow/testing/usage-export-journey-fixture.ts";
import { makePublicationOutcomeFixture } from "../../test-support/integration/workflow/testing/publication-outcome-fixture.ts";
import {
    runJourneyPublication,
    runJourneyRecovery,
} from "../../test-support/integration/workflow/testing/usage-export-journey-workflows.ts";
import type { OwnerUsageReport } from "./server/owner-usage.ts";

interface IdFilter {
    value: string;
}

function almost(actual: number, expected: number) {
    assert(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
}
async function onDay<T>(day: number, run: () => Promise<T>) {
    setSystemTime(new Date(`2026-09-0${day}T16:00:00Z`));
    try {
        return await run();
    } finally {
        setSystemTime();
    }
}

test("collected producer evidence agrees with the owner report and Langfuse across gaps and restart", async () => {
    await withRuntimeCommandFixture("usage-journey-", async (fixture) => {
        const { homeDir: home, projectRoot: root } = fixture;
        const previousTz = process.env.TZ;
        const previousPrompt = globalThis.prompt;
        process.chdir(root);
        const publication = await makePublicationOutcomeFixture(root);
        const runtime = createSessionRuntime();
        const model = await configureJourneyModel();
        const received = new Map<string, LangfuseReadback>();
        let loseNext = false;
        let lostSpanId = "";
        async function pi() {
            model.respond(fauxAssistantMessage(PRIVATE_TEXT));
            const created = await runtime.createSession({
                cwd: root,
                deferPersistenceUntilFirstMessage: true,
            });
            runtime.markPromptReadyAgent(created.sessionId, { agentName: "router" });
            const result = await runtime.promptUserTurn(created.sessionId, { initialRequest: PRIVATE_TEXT });
            assertEquals(result.ok, true);
            await runtime.closeSessionWhenIdle(created.sessionId);
        }
        process.env.TZ = "America/New_York";
        try {
            await withServer(
                async ({ context, requests }) => {
                    const source = join(home, "langfuse-package");
                    await copyProduction(source);
                    globalThis.prompt = () => "yes";
                    await runInstallCommand([source]);
                    assertEquals(process.exitCode, 0);
                    const [exporter] = await resolveApprovedMetricsExporters();
                    assert(exporter);
                    // This run is local history only. The grant must not upload it.
                    await onDay(1, async () => {
                        await setCustomSetting("workflowMetrics", true, "project", root);
                        await pi();
                    });
                    const beforeGrant = new Set((await journeyRows(root)).map((row) => row.eventId));
                    const grant = await grantMetricsExportDestination({
                        destinationId: "journey",
                        exporterId: "langfuse",
                        exporterSource: exporter.source,
                        endpoint: context.endpoint,
                        externalProject: context.externalProject,
                        allowInsecureLocalEndpoint: true,
                        projectRoots: [root],
                    });
                    assert(grant.projects[0].offset > 0);
                    await workflowMetrics.export.setCredentials("journey", context.credentials);
                    const { ongoingPlanId, abandonedPlanId } = await onDay(1, async () => {
                        await pi();
                        await runJourneyCli(home, root);
                        await recordJourneyHistoricalAgyUsage(root);
                        await runJourneyGuide(root);
                        await runJourneyPublication(root, publication, model.respond);
                        return await runJourneyRecovery(home, root, runtime, model.interruptNext);
                    });
                    await runMetricsExportCycle({ deadlineMs: 5000 });
                    assert(requests.filter((w) => w.method === "POST").length > 0);
                    const beforeDisabled = await journeyRows(root);
                    const postsBeforeDisabled = requests.filter((w) => w.method === "POST").length;
                    await onDay(2, async () => {
                        await setCustomSetting("workflowMetrics", false, "project", root);
                        await pi();
                    });
                    assertEquals(
                        (await journeyRows(root)).filter((row) => row.v === 2).length,
                        beforeDisabled.filter((row) => row.v === 2).length,
                    );
                    await runMetricsExportCycle({ deadlineMs: 5000 });
                    assertEquals(requests.filter((w) => w.method === "POST").length, postsBeforeDisabled);
                    await onDay(3, async () => {
                        await setCustomSetting("workflowMetrics", true, "project", root);
                        await pi();
                    });
                    loseNext = true;
                    await runMetricsExportCycle({ deadlineMs: 5000 });
                    assert(lostSpanId);
                    assertEquals((await readMetricsExportStatus())[0].counts.unconfirmed, 1);
                    const posted = requests.filter((w) => w.method === "POST").map((w) => span(w).spanId);
                    const beforeRestart = await readJourneyReport(home, root);
                    await runMetricsExportCycle({ deadlineMs: 5000 });
                    assertEquals(
                        requests.filter((w) => w.method === "POST").map((w) => span(w).spanId),
                        posted,
                    );
                    await runtime.closeAllSessionsWhenIdle();
                    const driver = join(home, "restart-journey.ts");
                    await writeFile(
                        driver,
                        `import {readJourneyReport} from ${JSON.stringify(new URL("../../test-support/integration/workflow/testing/usage-export-journey-fixture.ts", import.meta.url).href)};
import {runMetricsExportCycle} from ${JSON.stringify(new URL("../cli/metrics-export/metrics-export-scheduler.ts", import.meta.url).href)};
await runMetricsExportCycle({deadlineMs:5000});
console.log("JOURNEY_RESULT:"+JSON.stringify(await readJourneyReport(${JSON.stringify(home)},${JSON.stringify(root)})));`,
                    );
                    const child = await captureForegroundProcess(process.execPath, {
                        args: ["run", "--no-install", driver],
                        cwd: root,
                        env: { HOME: home, WLD_TEST_SANDBOX_HOME: home, TZ: "America/New_York" },
                    });
                    assertEquals(child.code, 0, new TextDecoder().decode(child.stderr));
                    const line = new TextDecoder()
                        .decode(child.stdout)
                        .split("\n")
                        .find((line) => line.startsWith("JOURNEY_RESULT:"));
                    assert(line);
                    const restarted: OwnerUsageReport = JSON.parse(line.slice("JOURNEY_RESULT:".length));
                    for (const key of ["totals", "daily", "backends", "models"] as const)
                        assertEquals(restarted[key], beforeRestart[key]);
                    assertEquals(
                        requests.filter((w) => w.method === "POST").map((w) => span(w).spanId),
                        posted,
                    );
                    assertEquals((await readMetricsExportStatus())[0].counts.unconfirmed, 1);
                    await onDay(3, pi);
                    await runMetricsExportCycle({ deadlineMs: 5000 });
                    const report = await readJourneyReport(home, root);
                    const rows = await journeyRows(root);
                    const spans = requests.filter((w) => w.method === "POST").map(span);
                    const usages = spans.filter((s) => metadata(s).kind === "model_usage");
                    assertEquals(report.timeZone, "America/New_York");
                    // Ten Pi calls include the two repair calls, two Reviewer calls and a Manual QA call.
                    // Each uses 16 tokens. The CLI fixtures use 11871 and 36195 tokens, and the guide uses 30.
                    const piCalls = 10;
                    const exportedPiCalls = piCalls - 1; // The grant excludes the first call.
                    assertEquals(report.totals.tokens.value, piCalls * 16 + 11871 + 36195 + 30);
                    assertEquals(
                        {
                            published: report.totals.publishedChanges,
                            validations: report.totals.validationAttempts,
                            repairs: report.totals.repairRounds,
                            ongoing: report.totals.ongoing,
                            abandoned: report.totals.abandoned,
                        },
                        { published: 1, validations: 2, repairs: 1, ongoing: 1, abandoned: 1 },
                    );
                    assertEquals(report.totals.validationWork, {
                        ciRuns: 2,
                        ciRepairs: 1,
                        fullReviews: 1,
                        shortReviews: 0,
                        aiRepairs: 0,
                        newIssues: 0,
                        stillFailing: 0,
                        reopened: 0,
                        findings: 0,
                        recurring: 0,
                    });
                    assertEquals(report.totals.activeDays, 2);
                    assertEquals(
                        rows.filter((row) => row.event === "validation_attempt").map((row) => row.outcome),
                        ["failed", "succeeded"],
                    );
                    const repair = rows.filter((row) => row.event === "repair_round");
                    const repaired = rows.filter((row) => row.event === "repair_round_finished");
                    assertEquals(repair.length, 1);
                    assertEquals(repaired.length, 1);
                    assertEquals(repaired[0].roundId, repair[0].roundId);
                    assertEquals(
                        report.projects[0].ongoing.map((link) => link.planId),
                        [ongoingPlanId],
                    );
                    assertEquals(rows.find(({ event }) => event === "workflow_abandoned")?.planId, abandonedPlanId);
                    const discussion = rows.find(
                        (row) => row.event === "execution_started" && row.userInitiated === true,
                    )!;
                    assert(discussion);
                    assertEquals(discussion.planId, undefined);
                    const discussionLink = report.projects[0].links.find(
                        (link) => link.eventId === discussion.eventId,
                    )!;
                    assert(discussionLink);
                    assertEquals(discussionLink.planId, undefined);
                    assertEquals(discussionLink.planHref, undefined);
                    assert(discussionLink.sessionHref);
                    assertEquals(
                        spans.reduce<Record<string, number>>((counts, s) => {
                            const kind = String(metadata(s).kind);
                            counts[kind] = (counts[kind] || 0) + 1;
                            return counts;
                        }, {}),
                        {
                            model_usage: exportedPiCalls + 3,
                            execution_finished: 10, // Includes the external guide's auxiliary execution.
                            tool_call_finished: 6,
                            validation_attempt: 2,
                            verification_command_completed: 2,
                            validation_repair_started: 1,
                            validation_review_accepted: 1,
                            repair_round_finished: 1,
                            publication_confirmed: 1,
                            workflow_abandoned: 1,
                        },
                    );
                    const review = spans.map(metadata).find(({ kind }) => kind === "validation_review_accepted");
                    assert(review);
                    assertEquals([review.outcome, review.round, review.reviewScope], ["approved", 1, "full"]);
                    assertEquals([review.newIssueCount, review.stillFailingCount, review.reopenedCount], [0, 0, 0]);
                    assertEquals(
                        report.backends.map((b) => [b.key, b.totals.tokens.value]).sort(),
                        [
                            ["agy-cli", 36195],
                            ["claude-cli", 11871],
                            ["pi", piCalls * 16 + 30],
                        ].sort(),
                    );
                    // agy lacks cache-write coverage; the guide does not state its input/cache basis.
                    assertEquals(report.totals.tokens.exclusions, 2);
                    almost(report.totals.reportedCostUsd.value, 1 + 0.0594932);
                    assertEquals(report.totals.reportedCostUsd.exclusions, 1);
                    const agyCost = (19529 * 0.75 + 155 * 3.75 + 16511 * 0.075) / 1_000_000;
                    almost(report.totals.estimatedCostUsd.value, piCalls * 0.125 + agyCost);
                    assertEquals(report.totals.estimatedCostUsd.exclusions, 0);
                    const gap = report.daily.find((day) => day.date === "2026-09-02")!;
                    assertEquals(gap.tokens, null);
                    assert(gap.gaps.includes("disabled"));
                    assertEquals(usages.length, exportedPiCalls + 3);
                    assertEquals(
                        usages.reduce((sum, s) => {
                            const m = metadata(s);
                            return (
                                sum +
                                Number(m.inputTokens || 0) +
                                Number(m.outputTokens || 0) +
                                Number(m.cacheReadTokens || 0) +
                                Number(m.cacheWriteTokens || 0)
                            );
                        }, 0),
                        exportedPiCalls * 16 + 11871 + 36195 + 30,
                    );
                    const guide = usages.find((s) => metadata(s).provider === "journey-guide")!;
                    assert(guide);
                    assertEquals(metadata(guide).costAvailability, "partial");
                    assertEquals(metadata(guide).costAmount, 1);
                    assertEquals(metadata(guide).cost_complete, false);
                    assertEquals(metadata(guide).inputTokens, 24);
                    assertEquals(metadata(guide).outputTokens, 6);
                    assertEquals(metadata(guide).native_usage_available, false);
                    assertEquals(native(guide, "usage_details"), undefined);
                    assertEquals(native(guide, "cost_details"), undefined);
                    assertEquals(attributes(guide)["langfuse.observation.model.name"], undefined);
                    const agy = usages.find((s) => metadata(s).backend === "agy-cli")!;
                    almost(native(agy, "cost_details")!.total, agyCost);
                    assertEquals(metadata(agy).measurementAvailability, "partial");
                    assertEquals(metadata(agy).costAvailability, "complete");
                    assertEquals(metadata(agy).missing_input_cache_creation, true);
                    assertEquals(native(agy, "usage_details")!.input_cache_creation, undefined);
                    assertEquals(report.totals.cacheWriteTokens.exclusions, 1);
                    assertEquals(
                        usages.reduce(
                            (sum, s) =>
                                sum + Object.values(native(s, "usage_details") || {}).reduce((a, b) => a + b, 0),
                            0,
                        ),
                        exportedPiCalls * 16 + 11871 + 36195,
                    );
                    almost(
                        usages.reduce((sum, s) => sum + (native(s, "cost_details")?.total || 0), 0),
                        exportedPiCalls * 0.125 + 0.0594932 + agyCost,
                    );
                    const ledger = workflowMetrics.export.readDeliveries("journey");
                    assertEquals(
                        ledger.some((item) => beforeGrant.has(item.eventId)),
                        false,
                    );
                    const identity = await workflowMetrics.export.hostIdentity();
                    const eligible = rows.filter(
                        (row) =>
                            row.v === 2 &&
                            !beforeGrant.has(row.eventId) &&
                            row.aggregationBasis !== "alternative" &&
                            [
                                "model_usage",
                                "execution_finished",
                                "tool_call_finished",
                                "validation_attempt",
                                "verification_command_completed",
                                "validation_repair_started",
                                "validation_review_accepted",
                                "repair_round_finished",
                                "publication_confirmed",
                                "workflow_abandoned",
                            ].includes(row.event),
                    );
                    assertEquals(ledger.map((item) => item.eventId).sort(), eligible.map((row) => row.eventId).sort());
                    const expectedIds = await Promise.all(
                        eligible.map(
                            async (row) =>
                                (await workflowMetrics.export.buildObservation(row, root, identity))!.observationId,
                        ),
                    );
                    assertEquals(spans.map((s) => metadata(s).observationId).sort(), expectedIds.sort());
                    assertEquals(new Set(spans.map((s) => s.spanId)).size, spans.length);
                    assertEquals(spans.filter((s) => s.spanId === lostSpanId).length, 1);
                    assertEquals((await readMetricsExportStatus())[0].counts, {
                        pending: 0,
                        accepted: 0,
                        confirmed: eligible.length - 1,
                        unconfirmed: 1,
                        rejected: 0,
                    });
                    const lost = spans.find((s) => s.spanId === lostSpanId)!;
                    assertEquals(metadata(lost).backend, "pi");
                    almost(native(lost, "cost_details")!.total, 0.125);
                    for (const text of [JSON.stringify(report), JSON.stringify(rows), ...requests.map((w) => w.body)]) {
                        for (const forbidden of [
                            PRIVATE_TEXT,
                            root,
                            home,
                            "fixture-key",
                            context.credentials.publicKey,
                            context.credentials.secretKey,
                            "journey-guide-token",
                            "README.md",
                            "/fixture/readme.txt",
                            "readme.txt",
                            publication.executionCwd,
                            "Checking file.",
                            "export const b = 2",
                            "mint",
                        ])
                            assertEquals(text.includes(forbidden), false, forbidden);
                    }
                },
                (wire) => {
                    if (wire.method === "POST") {
                        const s = span(wire);
                        received.set(s.spanId, readback(s));
                        if (loseNext && metadata(s).kind === "model_usage") {
                            loseNext = false;
                            lostSpanId = s.spanId;
                            return new Response(
                                new ReadableStream({
                                    start(controller) {
                                        controller.enqueue(new TextEncoder().encode('{"accepted":'));
                                        setTimeout(() => controller.error(new Error("lost response")), 20);
                                    },
                                }),
                            );
                        }
                        return Response.json({});
                    }
                    const filters: IdFilter[] = JSON.parse(wire.url.searchParams.get("filter")!);
                    const row = received.get(filters[0].value);
                    return Response.json({ data: row && filters[0].value !== lostSpanId ? [row] : [], meta: {} });
                },
            );
        } finally {
            setSystemTime();
            globalThis.prompt = previousPrompt;
            if (previousTz === undefined) delete process.env.TZ;
            else process.env.TZ = previousTz;
            try {
                await runtime.closeAllSessionsWhenIdle();
            } finally {
                await publication.dispose();
                model.dispose();
            }
        }
    });
});

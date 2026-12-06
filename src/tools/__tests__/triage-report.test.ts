import { test } from "node:test";
import { ok as assert, match as assertMatch } from "node:assert/strict";
import { assertEquals, assertRejects } from "../../testing/assertions.ts";
import { HostedSession } from "@runwield/session-runtime/host";
import type { TextContent } from "@earendil-works/pi-ai";
import type { RuntimeSystemStatusEvent } from "@runwield/session-runtime/events";
import { createTriageReportTool } from "@runwield/session-runtime/host/native-tools/triage-report";
import type { ToolParameters, TriageOutcome } from "@runwield/tools";
import { makeToolProjectFixture, withWorkflowMetricsFixture } from "../../testing/workflow-metrics-fixture.ts";

type TriageParameters = ToolParameters<"triage_report">;
type FixtureTriageEvent = Partial<Pick<RuntimeSystemStatusEvent, "message">>;

interface FixtureTriageResult {
    content: TextContent[];
    details: TriageOutcome;
    terminate: boolean;
}

type FixtureExecute = (toolCallId: string, params: TriageParameters) => Promise<FixtureTriageResult>;

const TRIAGE_PROJECT_ROOT = makeToolProjectFixture("runwield-triage-report-");

test("triage_report execute returns canonical routingIntent details for INQUIRY", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const events: FixtureTriageEvent[] = [];
        const hostedSession = new HostedSession({ id: "triage-inquiry", cwd: projectRoot });
        hostedSession.setEventSink((event) => {
            events.push({
                message: "message" in event && typeof event.message === "string" ? event.message : undefined,
            });
        });
        const tool = createTriageReportTool({ hostedSession });

        const params: TriageParameters = {
            routingIntent: "INQUIRY",
            complexity: "LOW",
            summary: "explain routing",
            sessionName: "routing overview",
        };

        const result = await (tool.execute as FixtureExecute)("call-1", params);

        assertEquals(result.terminate, true);
        assertEquals(result.details, params);
        assert(!("classification" in result.details));
        assertMatch(result.content[0].text, /Triage complete/);
        assertEquals(events.length, 2);
        assertEquals(events[1].message, "\n\nRouting Intent: INQUIRY\nComplexity: LOW\nSummary: explain routing");
        const metrics = await readMetrics();
        assertEquals(metrics.length, 1);
        assertEquals(metrics[0].category, "routing");
        assertEquals(metrics[0].event, "triage_reported");
        assertEquals(metrics[0].details?.routingIntent, "INQUIRY");
    });
});

test("triage_report execute records workflow context when a HostedSession is available", async () => {
    const hostedSession = new HostedSession({ id: "triage-context", cwd: TRIAGE_PROJECT_ROOT });
    const tool = createTriageReportTool({ hostedSession });

    await (tool.execute as FixtureExecute)("call-1", {
        routingIntent: "QUICK_FIX",
        complexity: "LOW",
        summary: "fix typo",
        sessionName: "fix typo",
    });

    assertEquals(hostedSession.getWorkflowContext(), {
        routingIntent: "QUICK_FIX",
        complexity: "LOW",
        summary: "fix typo",
    });
});

test("triage_report accepts documentation Work Kind only for planned changes", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const events: FixtureTriageEvent[] = [];
        const hostedSession = new HostedSession({ id: "triage-documentation", cwd: projectRoot });
        hostedSession.setEventSink((event) => {
            events.push({
                message: "message" in event && typeof event.message === "string" ? event.message : undefined,
            });
        });
        const tool = createTriageReportTool({ hostedSession });

        const planned = await (tool.execute as FixtureExecute)("call-1", {
            routingIntent: "PLANNED_CHANGE",
            workKind: "DOCUMENTATION",
            complexity: "MEDIUM",
            summary: "refresh public docs",
            sessionName: "refresh docs",
        });
        const operation = await (tool.execute as FixtureExecute)("call-2", {
            routingIntent: "OPERATION",
            workKind: "DOCUMENTATION",
            complexity: "LOW",
            summary: "read docs",
            sessionName: "read docs",
        });

        assertEquals(planned.details.workKind, "DOCUMENTATION");
        assertEquals(
            events[1].message,
            "\n\nRouting Intent: PLANNED_CHANGE\nWork Kind: DOCUMENTATION\nComplexity: MEDIUM\nSummary: refresh public docs",
        );
        assertEquals(operation.details.routingIntent, "OPERATION");
        assertEquals(operation.details.workKind, undefined);
        const metrics = await readMetrics();
        assertEquals(metrics[0].details?.workKind, "DOCUMENTATION");
        assertEquals(metrics[1].details?.workKind, undefined);
    });
});

test("triage_report execute keeps FEATURE as a Work Kind for a planned change", async () => {
    const tool = createTriageReportTool();

    const feature = await (tool.execute as FixtureExecute)("call-1", {
        routingIntent: "PLANNED_CHANGE",
        workKind: "FEATURE",
        complexity: "MEDIUM",
        summary: "plan feature",
        sessionName: "plan feature",
    });
    const operation = await (tool.execute as FixtureExecute)("call-2", {
        routingIntent: "OPERATION",
        complexity: "LOW",
        summary: "show status",
        sessionName: "show status",
    });
    const quickFix = await (tool.execute as FixtureExecute)("call-3", {
        routingIntent: "QUICK_FIX",
        complexity: "LOW",
        summary: "fix typo",
        sessionName: "fix typo",
    });

    assertEquals(feature.details.routingIntent, "PLANNED_CHANGE");
    assertEquals(feature.details.classification, "PLANNED_CHANGE");
    assertEquals(feature.details.workKind, "FEATURE");
    assertEquals(operation.details.routingIntent, "OPERATION");
    assert(!("classification" in operation.details));
    assertEquals(quickFix.details.routingIntent, "QUICK_FIX");
    assert(!("classification" in quickFix.details));
});

test("triage_report execute normalizes legacy classification params", async () => {
    const tool = createTriageReportTool();

    const result = await (tool.execute as FixtureExecute)("call-1", {
        classification: "PROJECT",
        complexity: "HIGH",
        summary: "legacy project",
        sessionName: "legacy project",
    });

    assertEquals(result.details.routingIntent, "PROJECT");
    assertEquals(result.details.classification, "PROJECT");
});

test("triage_report rejects FEATURE routing before applying session effects", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, readMetrics }) => {
        const events: FixtureTriageEvent[] = [];
        const hostedSession = new HostedSession({ id: "triage-invalid", cwd: projectRoot });
        hostedSession.setEventSink((event) => {
            events.push({
                message: "message" in event && typeof event.message === "string" ? event.message : undefined,
            });
        });
        const tool = createTriageReportTool({ hostedSession });
        await assertRejects(
            () =>
                Reflect.apply(tool.execute, tool, [
                    "call-1",
                    { routingIntent: "FEATURE", complexity: "LOW", summary: "invalid routing" },
                ]),
            TypeError,
            "routingIntent",
        );
        assertEquals(events, []);
        assertEquals(await readMetrics(), []);
        assertEquals(hostedSession.isAgentTransitioning(), false);
    });
});

test("triage_report execute sanitizes sessionName when provided and omits it when absent", async () => {
    const tool = createTriageReportTool();

    const sanitized = await (tool.execute as FixtureExecute)("call-1", {
        routingIntent: "INQUIRY",
        complexity: "LOW",
        summary: "explain routing",
        sessionName: " explain\n\trouting\u0007 ",
    });
    const omitted = await (tool.execute as FixtureExecute)("call-2", {
        routingIntent: "INQUIRY",
        complexity: "LOW",
        summary: "explain routing",
    });

    assertEquals(sanitized.details.sessionName, "explain routing");
    assertEquals(omitted.details.sessionName, undefined);
});

test("triage_report execute rejects params without canonical or legacy intent", async () => {
    const tool = createTriageReportTool();

    await assertRejects(
        () =>
            (tool.execute as FixtureExecute)("call-1", {
                complexity: "LOW",
                summary: "missing intent",
            }),
        TypeError,
        "routingIntent",
    );
});

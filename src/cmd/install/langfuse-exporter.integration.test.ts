import { test } from "node:test";
import { join } from "node:path";
import process from "node:process";
import { DefaultPackageManager } from "@earendil-works/pi-coding-agent";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects } from "../../testing/assertions.ts";

import { runInstallCommand } from "./index.ts";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { buildAgentSession } from "../../shared/session/session.ts";
import {
    listInstalledMetricsExporters,
    readMetricsExporterDeclaration,
    resolveApprovedMetricsExporters,
} from "../../shared/extensions/metrics-exporter.ts";
import { resolveInstalledWldExtensionResources } from "../../shared/extensions/wld-extension-manifest.ts";
import { __resetSettingsForTests, setCustomSetting } from "../../shared/settings.ts";
import { getSettingsDir, getSettingsManager } from "@runwield/pi-ai/settings";
import {
    grantMetricsExportDestination,
    setMetricsExportCredentials,
} from "../../shared/workflow/metrics-export-grants.ts";
import { readMetricsExportLedger } from "../../shared/workflow/metrics-export-ledger.ts";
import { readMetricsExportStatus, runMetricsExportCycle } from "../../shared/workflow/metrics-export-scheduler.ts";
import { recordWorkflowMetric } from "../../shared/workflow/metrics.ts";
import {
    type LangfuseReadback,
    attributes,
    copyProduction,
    metadata,
    native,
    readback,
    span,
    withServer,
} from "../../../test-support/langfuse-exporter-fixture.ts";

test("real absolute-directory install, owner approval, grant, journal, and worker delivery confirm without Pi loading", async () => {
    await withRuntimeCommandFixture("langfuse-install-", async ({ homeDir, projectRoot: project }) => {
        const source = join(homeDir, "package");
        await copyProduction(source);
        const oldPrompt = globalThis.prompt;
        const rows = new Map<string, LangfuseReadback>();
        let proxyFailure = false,
            visible = true;
        try {
            process.chdir(project);
            await withServer(
                async ({ context, requests }) => {
                    assertEquals(await readMetricsExporterDeclaration(source), {
                        contract: 1,
                        id: "langfuse",
                        entry: "./exporter.ts",
                        credentials: [
                            { key: "publicKey", label: "Public key", secret: false },
                            { key: "secretKey", label: "Secret key", secret: true },
                        ],
                    });
                    globalThis.prompt = () => "n";
                    await runInstallCommand([source]);
                    assertEquals(process.exitCode, 0);
                    const settings = getSettingsManager();
                    const manager = new DefaultPackageManager({
                        cwd: project,
                        agentDir: getSettingsDir("global"),
                        settingsManager: settings,
                    });
                    assertEquals(manager.getInstalledPath(source, "user"), source);
                    assertEquals(
                        manager.listConfiguredPackages().map((p) => p.installedPath),
                        [source],
                    );
                    assertEquals(
                        (await listInstalledMetricsExporters()).map((e) => e.approved),
                        [false],
                    );
                    assertEquals(await resolveApprovedMetricsExporters(), []);
                    const grantInput = {
                        destinationId: "langfuse",
                        exporterId: "langfuse",
                        exporterSource: source,
                        endpoint: context.endpoint,
                        externalProject: context.externalProject,
                        allowInsecureLocalEndpoint: true,
                        projectRoots: [project],
                    };
                    await assertRejects(
                        () => grantMetricsExportDestination(grantInput),
                        Error,
                        "not installed and approved",
                    );
                    await runMetricsExportCycle();
                    assertEquals(requests.length, 0);
                    globalThis.prompt = (question = "") => {
                        assert(question.startsWith("Approve metrics exporter langfuse"));
                        return "yes";
                    };
                    await runInstallCommand([source]);
                    assertEquals(process.exitCode, 0);
                    __resetSettingsForTests();
                    const approved = await resolveApprovedMetricsExporters();
                    assertEquals(approved.length, 1);
                    assertEquals(approved[0].entryPath, join(source, "exporter.ts"));
                    assertEquals(await resolveInstalledWldExtensionResources(), []);
                    const { session } = await buildAgentSession({ agentName: "router", cwd: project });
                    try {
                        const { extensions, errors } = session.resourceLoader.getExtensions();
                        assert(extensions.length > 0, "Session startup loads its bundled Pi extensions");
                        assert(
                            !extensions.some((extension) => extension.resolvedPath === approved[0].entryPath),
                            "Approved metrics exporter must stay out of Pi Session startup",
                        );
                        assertEquals(errors, []);
                    } finally {
                        session.dispose();
                    }
                    await setCustomSetting("workflowMetrics", true, "project", project);
                    let seq = 0;
                    const record = async (partial = false) => {
                        const executionId = `local-execution-${seq}`;
                        const started = await recordWorkflowMetric(
                            {
                                v: 2,
                                recorderId: "langfuse-test",
                                seq: seq++,
                                eventId: crypto.randomUUID(),
                                event: "execution_started",
                                category: "execution",
                                sessionId: "local-session",
                                executionId,
                            },
                            project,
                        );
                        assert(started.persisted, started.reason || "Execution start was not persisted");
                        const recorded = await recordWorkflowMetric(
                            {
                                v: 2,
                                recorderId: "langfuse-test",
                                seq: seq++,
                                eventId: crypto.randomUUID(),
                                event: "model_usage",
                                category: "model_usage",
                                sessionId: "local-session",
                                executionId,
                                backend: partial ? "agy-cli" : "pi",
                                provider: "google",
                                model: "gemini-3.8-flash",
                                usageKind: partial ? "turn" : "request",
                                aggregationBasis: partial ? "turn" : "request",
                                inputCacheBasis: "excludes_cache",
                                measurementAvailability: partial ? "partial" : "complete",
                                inputTokens: 100,
                                outputTokens: 20,
                                reasoningTokens: 12,
                                cacheReadTokens: 30,
                                cacheWriteTokens: partial ? null : 0,
                                costAmount: 0.01,
                                costCurrency: "USD",
                                costSource: "calculated",
                                costAvailability: "complete",
                                startedAt: "2026-09-20T12:00:00.100Z",
                                endedAt: "2026-09-20T12:00:02.200Z",
                            },
                            project,
                        );
                        assert(recorded.persisted, recorded.reason || "Metric was not persisted");
                    };
                    await record(); // Before consent: must never be exported.
                    assertEquals(await resolveApprovedMetricsExporters(), approved);
                    grantInput.exporterSource = approved[0].source; // The installer normalizes local source identity.
                    const grant = await grantMetricsExportDestination(grantInput);
                    assert(grant.projects[0].offset > 0);
                    await setMetricsExportCredentials("langfuse", context.credentials);
                    await record();
                    await runMetricsExportCycle({ deadlineMs: 5000 });
                    assertEquals((await readMetricsExportStatus())[0].counts.confirmed, 1);
                    assertEquals(requests.filter((r) => r.method === "POST").length, 1);
                    const first = span(requests.find((r) => r.method === "POST")!);
                    assert(!JSON.stringify(first).includes(project));
                    assert(!JSON.stringify(first).includes("local-session"));
                    assert(!JSON.stringify(first).includes("local-execution"));
                    assertEquals(requests[0].headers.get("authorization"), `Basic ${btoa("pk-fixture:sk-fixture")}`);
                    proxyFailure = true;
                    visible = false;
                    await record(true);
                    await runMetricsExportCycle({ deadlineMs: 5000 });
                    assertEquals((await readMetricsExportStatus())[0].counts.unconfirmed, 1);
                    assertEquals(requests.filter((r) => r.method === "POST").length, 2);
                    const agy = span(requests.filter((r) => r.method === "POST")[1]);
                    assertEquals(metadata(agy).costAvailability, "complete");
                    assertEquals(metadata(agy).measurementAvailability, "partial");
                    assertEquals(native(agy, "cost_details"), { total: 0.01 });
                    assertEquals(attributes(agy)["langfuse.observation.model.name"], "gemini-3.8-flash");
                    visible = true;
                    await runMetricsExportCycle({ deadlineMs: 5000 });
                    assertEquals((await readMetricsExportStatus())[0].counts.confirmed, 2);
                    await runMetricsExportCycle({ deadlineMs: 5000 });
                    assertEquals(requests.filter((r) => r.method === "POST").length, 2);
                    assertEquals(
                        [...readMetricsExportLedger("langfuse").values()].map((item) => item.state),
                        ["confirmed", "confirmed"],
                    );
                },
                (wire) => {
                    if (wire.method === "POST") {
                        assert(
                            [...readMetricsExportLedger("langfuse").values()].some((item) => item.state === "sending"),
                        );
                        const s = span(wire);
                        rows.set(s.spanId, readback(s));
                        return proxyFailure
                            ? new Response("upstream may already have accepted", {
                                  status: 503,
                              })
                            : Response.json({});
                    }
                    const filters: IdFilter[] = JSON.parse(wire.url.searchParams.get("filter")!);
                    const row = rows.get(filters[0].value);
                    return Response.json({ data: visible && row ? [row] : [], meta: {} });
                },
            );
        } finally {
            globalThis.prompt = oldPrompt;
        }
    });
});
interface IdFilter {
    value: string;
}

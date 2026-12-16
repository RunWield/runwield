import { legacyMetricKey } from "../../../test-support/legacy-metric-key.ts";
import { workflowMetrics } from "@runwield/workflow/metrics";
import { test } from "node:test";
import { projects } from "@runwield/projects";
import {
    readFile as fsReadFile,
    writeFile as fsWriteFile,
    mkdir as fsMkdir,
    rename as fsRename,
} from "node:fs/promises";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects } from "../../../test-support/assertions.ts";
import { basename, dirname, join } from "node:path";
import { withMetricsExportFixture } from "../../../test-support/integration/workflow/testing/metrics-export-fixture.ts";
import { setCustomSetting, getCustomSetting } from "@runwield/pi-ai/settings";
import {
    approveMetricsExporter,
    listInstalledMetricsExporters,
    metricsExporterStillApproved,
    removeMetricsExporterApprovals,
} from "@runwield/workflow/metrics-exporters";
import {
    grantMetricsExportDestination,
    readMetricsExportGrants,
    revokeMetricsExportDestination,
    updateMetricsExportProjects,
} from "./metrics-export-grants.ts";
import { readMetricsExportStatus, runMetricsExportCycle } from "./metrics-export-scheduler.ts";
import { clearUsageHistory } from "@runwield/workflow/usage-reporting";
import { sessionExecutionRecording } from "@runwield/session-runtime/execution-recording";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

interface LegacyCursor {
    startedExecutions?: string[];
    excludedExecutions?: string[];
}

test("no exporter authority means no network delivery", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.record();
        await runMetricsExportCycle(); // approved, no grant
        await f.grant("/accept", []);
        await f.record();
        await runMetricsExportCycle(); // empty allowlist
        await f.grant();
        await f.record();
        await removeMetricsExporterApprovals(f.packageRoot);
        await runMetricsExportCycle(); // approval removed
        await setCustomSetting("packages", [], "global");
        await runMetricsExportCycle(); // not installed
        assertEquals(f.requests, []);
        await setCustomSetting("packages", [f.packageRoot], "global");
        await approveMetricsExporter((await listInstalledMetricsExporters())[0]);
        const manifest = join(f.packageRoot, "package.json");
        const saved = JSON.parse(await fsReadFile(manifest, "utf8"));
        saved.version = "2.0.0";
        await fsWriteFile(manifest, JSON.stringify(saved));
        await approveMetricsExporter((await listInstalledMetricsExporters())[0]);
        await runMetricsExportCycle(); // new identity approved, old grant still cannot send
        assertEquals(f.requests, []);
    });
});
test("start boundaries exclude old operations and include only explicitly granted Projects", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.record();
        await f.record("execution_started", "old");
        await f.grant();
        await f.record("execution_finished", "old");
        await f.record("model_usage", "old");
        await f.record("execution_started", "new");
        await f.record("model_usage", "new");
        await f.record("execution_finished", "new");
        const other = join(dirname(f.project), "other");
        await fsMkdir(other);
        await setCustomSetting("workflowMetrics", true, "project", other);
        await f.record("model_usage", undefined, other);
        await runMetricsExportCycle();
        assertEquals(
            f.requests.map((o) => o.kind),
            ["model_usage", "execution_finished"],
        );
        await setCustomSetting("workflowMetrics", false, "project", f.project);
        // A disabled interval has no journal payload to export.
        const { workflowMetrics } = await import("@runwield/workflow/metrics");
        assertEquals(
            (
                await workflowMetrics.recording.record(
                    {
                        v: 2,
                        recorderId: "off",
                        seq: 0,
                        event: "model_usage",
                        category: "model_usage",
                    },
                    f.project,
                )
            ).persisted,
            false,
        );
        await updateMetricsExportProjects("fixture", [f.project, other]);
        await f.record("model_usage", undefined, other);
        await runMetricsExportCycle();
        assertEquals(f.requests.length, 3);
    });
});
test("endpoint and re-enable reset consent; credential rotation preserves it", async () => {
    await withMetricsExportFixture(async (f) => {
        const grant = await f.grant("/503");
        await f.record();
        await runMetricsExportCycle();
        await workflowMetrics.export.setCredentials("fixture", { secretKey: "credential-secret" });
        assertEquals(readMetricsExportGrants()[0].grantId, grant.grantId);
        const changed = await f.grant("/accept");
        assert(changed.grantId !== grant.grantId);
        await runMetricsExportCycle();
        assertEquals(f.requests.length, 1);
        await f.record();
        await revokeMetricsExportDestination("fixture");
        const reenabled = await f.grant();
        assert(reenabled.grantId !== changed.grantId);
        await runMetricsExportCycle();
        assertEquals(f.requests.length, 1);
        await f.record();
        await runMetricsExportCycle();
        assertEquals(f.requests.length, 2);
    });
});
test("an export grant never transfers to a replacement Project at the approved path", async () => {
    await withMetricsExportFixture(async (f) => {
        const original = await f.grant();
        const replacement = `${f.project}-replacement`;
        await fsMkdir(replacement);
        const admitted = projects.openSync(replacement);
        await fsRename(f.project, `${f.project}-moved`);
        await fsRename(replacement, f.project);
        await setCustomSetting("workflowMetrics", true, "project", f.project);
        await f.record();
        await runMetricsExportCycle();
        assertEquals(f.requests, []);

        const approved = await f.grant();
        assertEquals(approved.projects[0].projectId, admitted.id);
        assert(approved.projects[0].projectId !== original.projects[0].projectId);
        await f.record();
        await runMetricsExportCycle();
        assertEquals(f.requests.length, 1);
    });
});
for (const populated of [true, false]) {
    test(`a v10 path-based grant keeps the boundary of its ${populated ? "populated" : "empty"} journal`, async () => {
        await withMetricsExportFixture(async (f) => {
            if (populated) await f.record();
            const grant = await f.grant();
            if (populated) await f.record();
            const path = workflowMetrics.projects.journalPath(f.project);
            const legacy = join(
                dirname(dirname(path)),
                `${basename(f.project)}-${await workflowMetrics.projects.hashRoot(f.project)}`,
            );
            await fsRename(dirname(path), legacy);
            const { projectId: _projectId, ...legacyStart } = grant.projects[0];
            await setCustomSetting(
                "metricsExport",
                { destinations: [{ ...grant, projects: [legacyStart] }] },
                "global",
            );
            if (!populated) await f.record();

            await runMetricsExportCycle();
            assertEquals(f.requests.length, 1);
            assertEquals(readMetricsExportGrants()[0].projects[0], legacyStart);
            await runMetricsExportCycle();
            assertEquals(f.requests.length, 1);
            assertEquals((await clearUsageHistory([f.project]))[0].persisted, true);
            await f.record();
            await runMetricsExportCycle();
            assertEquals(f.requests.length, 2);
        });
    });
}
test("a legacy path-based grant cannot use a replacement Project's collision fence", async () => {
    await withMetricsExportFixture(async (f) => {
        const grant = await f.grant();
        const { projectId: _projectId, ...legacyStart } = grant.projects[0];
        await setCustomSetting("metricsExport", { destinations: [{ ...grant, projects: [legacyStart] }] }, "global");
        const replacement = `${f.project}-replacement`;
        await fsMkdir(replacement);
        projects.openSync(replacement);
        const legacy = join(f.home, ".wld", "workflow-metrics", legacyMetricKey(replacement));
        await fsMkdir(legacy, { recursive: true });
        const rows = await Promise.all(
            [replacement, `${replacement}-other`].map(async (root, index) => ({
                v: 2,
                category: "model_usage",
                event: "model_usage",
                eventId: `legacy-${index}`,
                ts: new Date().toISOString(),
                historyEpoch: legacyStart.historyEpoch,
                cwdHash: await workflowMetrics.projects.hashRoot(root),
                inputTokens: 1,
            })),
        );
        await fsWriteFile(join(legacy, "metrics.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
        const fence = workflowMetrics.journal.legacyAdoption(workflowMetrics.projects.journalPath(replacement));
        assertEquals(fence?.legacyHistoryEpoch, legacyStart.historyEpoch);
        assertEquals(fence?.sourceRootHash, await workflowMetrics.projects.hashRoot(replacement));

        await fsRename(f.project, `${f.project}-moved`);
        await fsRename(replacement, f.project);
        await setCustomSetting("workflowMetrics", true, "project", f.project);
        await f.record();
        await runMetricsExportCycle();
        assertEquals(f.requests, []);
    });
});
test("grant refuses non-HTTPS destinations except explicit loopback and ignores Project settings", async () => {
    await withMetricsExportFixture(async (f) => {
        for (const endpoint of ["http://example.com", "ftp://localhost", "https://user:secret@example.com"]) {
            await assertRejects(() =>
                grantMetricsExportDestination({
                    exporterId: "fixture",
                    exporterSource: f.packageRoot,
                    endpoint,
                    externalProject: "x",
                    projectRoots: [],
                    allowInsecureLocalEndpoint: true,
                }),
            );
        }
        await assertRejects(() =>
            grantMetricsExportDestination({
                exporterId: "fixture",
                exporterSource: f.packageRoot,
                endpoint: f.endpoint(),
                externalProject: "x",
                projectRoots: [],
            }),
        );
        await f.grant();
        const saved = getCustomSetting("metricsExport", "global");
        await revokeMetricsExportDestination("fixture");
        await setCustomSetting("metricsExport", saved, "project", f.project);
        await f.record();
        await runMetricsExportCycle();
        assertEquals(await readMetricsExportStatus(), []);
        assertEquals(f.requests, []);
    });
});
test("clear before authorization removes pending payloads and later history starts fresh", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.grant();
        await f.record();
        assertEquals((await readMetricsExportStatus())[0].counts.pending, 1);
        assert((await clearUsageHistory([f.project]))[0].persisted);
        await runMetricsExportCycle();
        assertEquals(f.requests, []);
        await f.record();
        await runMetricsExportCycle();
        assertEquals(f.requests.length, 1);
    });
});

test("current history after clear rejects usage without a retained execution start", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.grant();
        await f.record("execution_started", "spans-clear");
        await clearUsageHistory([f.project]);
        await f.record("model_usage", "spans-clear");
        await runMetricsExportCycle();
        assertEquals(f.requests.length, 0);
    });
});

test("queued Project edit cannot restore a revoked destination", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.grant();
        // Revocation acquires the free lock before the Project edit starts waiting.
        const revoke = revokeMetricsExportDestination("fixture");
        const update = updateMetricsExportProjects("fixture", [f.project]).then(
            () => true,
            () => false,
        );
        await revoke;
        assertEquals(await update, false);
        assertEquals(readMetricsExportGrants(), []);
    });
});
test("queued Project edit uses the current destination rather than overwriting an endpoint change", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.grant();
        // The endpoint change owns the lock before the Project edit is queued.
        const change = f.grant("/present");
        const update = updateMetricsExportProjects("fixture", [f.project]);
        await change;
        assertEquals((await update).endpoint, f.endpoint("/present"));
        assertEquals(readMetricsExportGrants()[0].endpoint, f.endpoint("/present"));
    });
});

test("post-grant usage without a recorded execution start is neither pending nor exported", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.record("model_usage", "auxiliary-before-grant");
        await f.grant();
        await f.record("model_usage", "vision-fallback");
        assertEquals((await readMetricsExportStatus())[0].counts.pending, 0);
        await runMetricsExportCycle();
        assertEquals(f.requests, []);
        await f.record("model_usage", "external-guided-review");
        assertEquals((await readMetricsExportStatus())[0].counts.pending, 0);
        await runMetricsExportCycle();
        assertEquals(f.requests, []);
    });
});

test("recorded pre-grant execution starts remain excluded across export cycles", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.record("execution_started", "old");
        await f.grant();
        await runMetricsExportCycle();
        await f.record("model_usage", "old");
        await f.record("execution_finished", "old");
        assertEquals((await readMetricsExportStatus())[0].counts.pending, 0);
        await runMetricsExportCycle();
        assertEquals(f.requests, []);
    });
});

test("final authorization refuses a cached exporter identity after approval removal", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.grant();
        const cached = (await listInstalledMetricsExporters())[0];
        assert(metricsExporterStillApproved(cached));
        await removeMetricsExporterApprovals(f.packageRoot);
        assertEquals(metricsExporterStillApproved(cached), false);
        await f.record();
        await runMetricsExportCycle();
        assertEquals(f.requests, []);
    });
});

test("manual compaction started before export approval never exports its later usage", async () => {
    await withMetricsExportFixture(async (f) => {
        const recorder = sessionExecutionRecording.context.create(f.project, "manual", "compact");
        await recorder.start({ samplingPoint: "before_compaction", currentUsage: 100 });
        await f.grant();
        const message = fauxAssistantMessage(fauxText("summary"));
        const entries: SessionEntry[] = [
            {
                type: "compaction",
                id: "compaction",
                parentId: null,
                timestamp: new Date().toISOString(),
                summary: "summary",
                firstKeptEntryId: "entry",
                tokensBefore: 100,
                usage: message.usage,
            },
        ];
        await recorder.finish("success", 100, 50, 1000, entries, new Set());
        await runMetricsExportCycle();
        assertEquals(f.requests, []);
    });
});

test("workflow outcomes without execution IDs remain eligible at their own position", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.record("publication_confirmed");
        await f.grant();
        await f.record("publication_confirmed");
        await runMetricsExportCycle();
        assertEquals(
            f.requests.map((row) => row.kind),
            ["publication_confirmed"],
        );
    });
});

test("legacy cursors rebuild start evidence from the consent boundary without duplicate sends", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.record("execution_started", "before");
        await f.grant();
        await f.record("execution_started", "after");
        await f.record("model_usage", "after");
        await runMetricsExportCycle();
        const path = join(f.home, ".wld", "metrics-export", "destinations", "fixture", "cursor.json");
        const cursors: Record<string, LegacyCursor> = JSON.parse(await fsReadFile(path, "utf8"));
        for (const cursor of Object.values(cursors)) {
            delete cursor.startedExecutions;
            cursor.excludedExecutions = ["before"];
        }
        await fsWriteFile(path, JSON.stringify(cursors));
        await f.record("model_usage", "missing");
        await f.record("model_usage", "before");
        await f.record("execution_finished", "after");
        await runMetricsExportCycle();
        assertEquals(
            f.requests.map((row) => row.kind),
            ["model_usage", "execution_finished"],
        );
    });
});

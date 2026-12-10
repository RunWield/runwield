import {
    workflowMetrics,
    type MetricsDeliveryItem,
    type MetricsExportProjectSource,
    type MetricsJournalRow,
} from "@runwield/workflow/metrics";
import { openNativeFileLock } from "@runwield/resources/fs";
import { test } from "node:test";
import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import process from "node:process";
import { ok as assert, rejects, throws } from "node:assert/strict";
import { assertEquals } from "../../../test-support/assertions.ts";
import { join } from "node:path";
import { withMetricsExportFixture } from "../../../test-support/integration/workflow/testing/metrics-export-fixture.ts";
import { revokeMetricsExportDestination } from "./metrics-export-grants.ts";
import {
    authorizeAndDispatchMetricsExport,
    PreparedMetricsExportRequest,
    readMetricsExportStatus,
    runMetricsExportCycle,
    startMetricsExportScheduler,
} from "./metrics-export-scheduler.ts";
import { listInstalledMetricsExporters } from "@runwield/workflow/metrics-exporters";
import { clearUsageHistory, queryUsageReport } from "@runwield/workflow/usage-reporting";

for (const [path, expected] of [
    ["/accept", "accepted"],
    ["/400", "rejected"],
    ["/401", "rejected"],
    ["/503", "pending"],
] as const) {
    test(`delivery ${path} has ${expected} status without blocking later observations`, async () => {
        await withMetricsExportFixture(async (f) => {
            await f.grant(path);
            await f.record();
            await f.record();
            await runMetricsExportCycle();
            assertEquals(f.requests.length, 2);
            assertEquals((await readMetricsExportStatus())[0].counts[expected], 2);
            if (path === "/503") {
                assert(
                    workflowMetrics.export.readDeliveries("fixture").every((i) => (i.nextAttemptAt ?? 0) > Date.now()),
                );
            }
            await runMetricsExportCycle();
            assertEquals(f.requests.length, 2);
        });
    });
}
test("only needs-correction rejections resume on credential revision", async () => {
    await withMetricsExportFixture(async (f) => {
        const grant = await f.grant("/401");
        await f.record();
        await runMetricsExportCycle();
        await workflowMetrics.export.setCredentials("fixture", { secretKey: "new-secret" });
        assertEquals((await readMetricsExportStatus())[0].counts.pending, 1);
        await runMetricsExportCycle();
        assertEquals(f.requests.length, 2);
        assertEquals((await readMetricsExportStatus())[0].grantId, grant.grantId);
        assertEquals(f.headers.at(-1), "new-secret");
    });
});
test("lost responses are never resent and do not block later rows", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.grant("/drop");
        await f.record();
        await runMetricsExportCycle();
        assertEquals((await readMetricsExportStatus())[0].counts.unconfirmed, 1);
        await runMetricsExportCycle();
        await f.record();
        await runMetricsExportCycle();
        assertEquals(f.requests.length, 2);
        assertEquals(new Set(f.requests.map((o) => o.observationId)).size, 2);
    });
});
for (const path of ["/present", "/drop-present", "/accept", "/mismatch"]) {
    test(`read-back ${path} confirms only proven remote presence and is capped`, async () => {
        await withMetricsExportFixture(async (f) => {
            await f.grant(path);
            await f.record();
            for (let cycle = 0; cycle < 5; cycle++) await runMetricsExportCycle();
            const counts = (await readMetricsExportStatus())[0].counts;
            assertEquals(counts.confirmed, path.includes("present") ? 1 : 0);
            assertEquals(f.requests.length, 1);
            assertEquals(f.confirmations.length, path.includes("present") ? 1 : 3);
        });
    });
}
for (const path of ["/throw", "/hang", "/exit", "/malformed"]) {
    test(`worker ${path} leaves Core running and records an unconfirmed delivery`, async () => {
        await withMetricsExportFixture(async (f) => {
            await f.grant(path);
            await f.record();
            await runMetricsExportCycle({ deadlineMs: 500 });
            assertEquals((await readMetricsExportStatus())[0].counts.unconfirmed, 1);
            await f.record();
            assertEquals((await readMetricsExportStatus())[0].counts.pending, 1);
            assert(!JSON.stringify(await readMetricsExportStatus()).includes("credential-secret"));
        });
    });
}
test("clear during delivery reports in-flight work and settlement restores no measurements", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.grant();
        await f.record();
        f.hold();
        const cycle = runMetricsExportCycle();
        await f.waitForRequest();
        const cleared = await clearUsageHistory([f.project]);
        assertEquals(cleared[0].deliveryInFlight, true);
        f.release();
        await cycle;
        assertEquals((await readMetricsExportStatus())[0].counts.accepted, 0);
        assertEquals(
            queryUsageReport([f.project], { start: "2020-01-01", end: "2100-01-01" }, "America/New_York").totals.tokens
                .value,
            0,
        );
        assertEquals(workflowMetrics.export.readDeliveries("fixture")[0].state, "accepted");
    });
});
test("revoke during delivery reports in-flight work and prevents further authorization", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.grant();
        await f.record();
        await f.record();
        f.hold();
        const cycle = runMetricsExportCycle();
        await f.waitForRequest();
        assertEquals((await revokeMetricsExportDestination("fixture")).deliveryInFlight, true);
        f.release();
        await cycle;
        assertEquals(f.requests.length, 1);
        assertEquals(await readMetricsExportStatus(), []);
    });
});
test("scheduler shutdown is bounded and releases delivery ownership", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.grant();
        await f.record();
        f.hold();
        const stop = startMetricsExportScheduler();
        await f.waitForRequest();
        const start = Date.now();
        await stop();
        assert(Date.now() - start < 2200);
        f.release();
        await runMetricsExportCycle();
        assertEquals(f.requests.length, 1);
        assertEquals((await readMetricsExportStatus())[0].counts.unconfirmed, 1);
    });
});
test("transport context alone contains credentials; observations and local fences are content-free", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.grant();
        await workflowMetrics.export.setCredentials("fixture", { secretKey: "credential-secret" });
        await f.record();
        await runMetricsExportCycle();
        const wire = JSON.stringify(f.requests);
        for (const forbidden of [f.project, "cwdHash", "raw-plan-id", "raw-session-id", "credential-secret", "prompt"])
            assert(!wire.includes(forbidden), forbidden);
        assertEquals(f.headers, ["credential-secret"]);
        const status = JSON.stringify(await readMetricsExportStatus());
        const settings = await fsReadFile(join(f.home, ".wld", "settings.json"), "utf8");
        const ledger = await fsReadFile(
            join(f.home, ".wld", "metrics-export", "destinations", "fixture", "ledger.jsonl"),
            "utf8",
        );
        for (const local of [status, settings, ledger]) assert(!local.includes("credential-secret"));
        for (const file of ["credentials.json", "host.json"]) {
            if ((process.platform === "win32" ? "windows" : process.platform) !== "windows") {
                assertEquals((await fsStat(join(f.home, ".wld", "metrics-export", file))).mode! & 0o777, 0o600);
            }
        }
    });
});

for (const action of ["clear", "revoke"] as const) {
    test(`${action} during confirmation reports in-flight read-back without restoring history`, async () => {
        await withMetricsExportFixture(async (f) => {
            await f.grant("/present");
            await f.record();
            f.holdConfirmation();
            const cycle = runMetricsExportCycle();
            await f.waitForConfirmation();
            const result =
                action === "clear"
                    ? (await clearUsageHistory([f.project]))[0]
                    : await revokeMetricsExportDestination("fixture");
            assertEquals(result.deliveryInFlight, true);
            f.release();
            await cycle;
            await runMetricsExportCycle();
            assertEquals(f.requests.length, 1);
            assertEquals(f.confirmations.length, 1);
            if (action === "clear") assertEquals((await readMetricsExportStatus())[0].counts.confirmed, 0);
            else assertEquals(await readMetricsExportStatus(), []);
        });
    });
}
test("permanent rejection stays final after credential rotation", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.grant("/400");
        await f.record();
        await runMetricsExportCycle();
        await workflowMetrics.export.setCredentials("fixture", { secretKey: "changed" });
        await runMetricsExportCycle();
        assertEquals(f.requests.length, 1);
        assertEquals((await readMetricsExportStatus())[0].counts.rejected, 1);
    });
});

test("exporter response codes cannot retain free text or credential-shaped content", async () => {
    await withMetricsExportFixture(async (f) => {
        await f.grant("/unsafe-code");
        await workflowMetrics.export.setCredentials("fixture", { secretKey: "credential-secret/path" });
        await f.record();
        await runMetricsExportCycle();
        const status = (await readMetricsExportStatus())[0];
        assertEquals(status.counts.accepted, 1);
        assertEquals(status.latestCodes, ["unrecognized"]);
        assert(!JSON.stringify(workflowMetrics.export.readDeliveries("fixture")).includes("credential-secret"));
        if ((process.platform === "win32" ? "windows" : process.platform) !== "windows") {
            assertEquals((await fsStat(join(f.home, ".wld", "metrics-export"))).mode! & 0o777, 0o700);
        }
    });
});

for (const method of ["deliver", "confirm"] as const) {
    for (const boundary of ["clear", "revoke", "abort", "none"] as const) {
        test(`locked ${method} dispatch ${boundary === "none" ? "reaches the exporter before lock release" : `rejects a committed ${boundary}`}`, async () => {
            await withMetricsExportFixture(async (f) => {
                const grant = await f.grant("/present");
                await f.record();
                // Build the wire observation and spawn the worker before authorization, as the cycle does.
                const path = workflowMetrics.projects.journalPath(f.project);
                const bytes = await fsReadFile(path, "utf8");
                const lines = bytes.trimEnd().split("\n");
                const row: MetricsJournalRow = JSON.parse(lines.at(-1)!);
                const offset = Buffer.byteLength(lines.slice(0, -1).join("\n") + (lines.length > 1 ? "\n" : ""));
                const identity = await workflowMetrics.export.hostIdentity();
                const journalRef = await workflowMetrics.export.reference(identity, "journal", path);
                const observation = await workflowMetrics.export.buildObservation(row, f.project, identity);
                assert(observation);
                const exporter = (await listInstalledMetricsExporters())[0];
                const controller = new AbortController();
                const prepared = new PreparedMetricsExportRequest(
                    exporter,
                    method,
                    row,
                    observation,
                    controller.signal,
                );
                const previous: MetricsDeliveryItem | undefined =
                    method === "confirm"
                        ? {
                              eventId: row.eventId,
                              attemptId: crypto.randomUUID(),
                              grantId: grant.grantId,
                              projectRef: observation.projectRef,
                              journalRef,
                              historyEpoch: row.historyEpoch,
                              offset,
                              state: "accepted",
                              at: new Date().toISOString(),
                              credentialsRevision: workflowMetrics.export.readCredentials("fixture").revision,
                              attempts: 1,
                              confirmations: 0,
                          }
                        : undefined;
                const destination = workflowMetrics.export.tryOpenDestination("fixture");
                assert(destination);
                if (previous) destination.appendDelivery(previous);
                try {
                    if (boundary === "clear") await clearUsageHistory([f.project]);
                    if (boundary === "revoke") await revokeMetricsExportDestination("fixture");
                    if (boundary === "abort") controller.abort();
                    const result = await workflowMetrics.export.withConfigurationLock(() =>
                        workflowMetrics.journal.withLock(path, async (epoch) => {
                            const dispatched = authorizeAndDispatchMetricsExport(
                                {
                                    prepared,
                                    destination,
                                    grant,
                                    project: grant.projects[0],
                                    path,
                                    position: { offset, eventId: row.eventId },
                                    historyEpoch: row.historyEpoch,
                                    projectRef: observation.projectRef,
                                    journalRef,
                                    previous,
                                    signal: controller.signal,
                                },
                                epoch,
                            );
                            if (boundary === "none") {
                                assert(dispatched);
                                // Deliberately keep both real guards held until receipt. No deferred dispatch can pass.
                                await Promise.race([
                                    method === "deliver" ? f.waitForRequest() : f.waitForConfirmation(),
                                    new Promise<never>((_, reject) =>
                                        setTimeout(() => reject(new Error("dispatch did not occur under locks")), 1500),
                                    ),
                                ]);
                                const configGuard = openNativeFileLock(
                                    join(f.home, ".wld", "metrics-export", ".config.lock"),
                                );
                                try {
                                    assertEquals(configGuard.tryLockSync(true), false);
                                } finally {
                                    configGuard.close();
                                }
                            } else assertEquals(dispatched, null);
                            return dispatched;
                        }),
                    );
                    if (result) await result.pending;
                    assertEquals(f.requests.length, boundary === "none" && method === "deliver" ? 1 : 0);
                    assertEquals(f.confirmations.length, boundary === "none" && method === "confirm" ? 1 : 0);
                    assertEquals(
                        workflowMetrics.export.readDeliveries("fixture").length,
                        boundary === "none" || previous ? 1 : 0,
                    );
                } finally {
                    prepared.cancel();
                    destination.close();
                }
            });
        });
    }
}

test("a closed or rescanned export handle cannot write Project cursor acknowledgements", async () => {
    await withMetricsExportFixture(async (fixture) => {
        const grant = await fixture.grant();
        await fixture.record();
        const project = grant.projects[0];
        const identity = await workflowMetrics.export.hostIdentity();
        const source: MetricsExportProjectSource = {
            path: workflowMetrics.projects.journalPath(project.projectRoot),
            projectRef: await workflowMetrics.export.reference(identity, "project", project.projectRoot),
            grantId: grant.grantId,
            historyEpoch: project.historyEpoch,
            offset: project.offset,
        };
        const first = workflowMetrics.export.tryOpenDestination(grant.destinationId);
        assert(first);
        const interrupted = first.scanProject(source);
        first.close();
        await rejects(interrupted, /destination is closed/);
        throws(() => first.recover(), /destination is closed/);

        const next = workflowMetrics.export.tryOpenDestination(grant.destinationId);
        assert(next);
        try {
            const previous = await next.scanProject(source);
            const eventId = previous.pending()[0].eventId;
            const current = await next.scanProject(source);
            throws(() => previous.acknowledge(eventId), /project has been rescanned/);
            throws(() => previous.saveAcknowledgements(), /project has been rescanned/);
            assertEquals(
                current.pending().map((position) => position.eventId),
                [eventId],
            );
            current.acknowledge(eventId);
            assertEquals(
                workflowMetrics.export
                    .readDestination(grant.destinationId)
                    .inspectProject(source)
                    .pending.map((position) => position.eventId),
                [eventId],
            );
            current.saveAcknowledgements();
            assertEquals(
                workflowMetrics.export.readDestination(grant.destinationId).inspectProject(source).pending,
                [],
            );
            next.close();
            throws(() => current.saveAcknowledgements(), /destination is closed/);
        } finally {
            next.close();
        }
    });
});

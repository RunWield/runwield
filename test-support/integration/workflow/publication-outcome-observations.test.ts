import { workflowMetrics } from "@runwield/workflow/metrics";
import {
    inspectPlanFixtureController,
    planFixtureControllerPath,
    seedPlanController,
} from "../plans/testing/plan-state-fixture.ts";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { openNativeFileLock } from "@runwield/resources/fs";
import { withRetainedPlanFixture } from "../plans/testing/retained-plan-fixture.ts";
import lockfile from "proper-lockfile";
import type { PublicationAttempt } from "@runwield/workflow/publication";
import { openWorkflow } from "@runwield/workflow/legacy-checkout";
import { getCwd } from "@runwield/resources/home";
import { runtimeSourceArgs } from "../../runtime-source-args.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { test } from "node:test";
import {
    readFile as fsReadFile,
    readdir as fsReaddir,
    mkdir as fsMkdir,
    writeFile as fsWriteFile,
    rename as fsRename,
    rm as fsRm,
} from "node:fs/promises";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { dirname, join } from "node:path";
import { withWorkflowMetricsFixture } from "../tools/testing/tool-metrics-fixture.ts";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { findById, updatePublication } from "@runwield/project-runtime/test-fixtures";

import { UsageReporter } from "@runwield/workflow/usage-reporting";
import { openPublication, type PublicationCleanupResult } from "@runwield/workflow/publication-runtime";
import { makePublicationOutcomeFixture } from "./testing/publication-outcome-fixture.ts";
import { git } from "../../git-test-fixture.ts";

interface CleanupProcessResult {
    complete: boolean;
    attempt: PublicationAttempt;
    elapsedMs: number;
    metadataReads: number;
    injectedFaults: number;
    coverageFaults: number;
    coverageReadBlocked: boolean;
}

function runCleanupProcess(projectRoot: string, attempt: PublicationAttempt, boundary = "resume") {
    return captureForegroundProcess(process.execPath, {
        args: runtimeSourceArgs([
            "run",
            "-A",
            new URL("./testing/publication-outcome-process-driver.ts", import.meta.url).pathname,
            projectRoot,
            boundary,
            JSON.stringify(attempt),
        ]),
        cwd: getCwd(),
        ...(boundary === "coverage-slow" ? { timeoutMs: 15_000 } : {}),
    });
}

for (const tampered of [false, true]) {
    test(`remote recovery proves a locally clean-filtered Work Record (tampered: ${tampered})`, async () => {
        await withWorkflowMetricsFixture(async ({ homeDir, projectRoot }) => {
            const fixture = await makePublicationOutcomeFixture(projectRoot, true, { filteredWorkRecord: true });
            return await withRetainedPlanFixture(projectRoot, async () => {
                try {
                    const publicationConfig = join(homeDir, "publication.gitconfig");
                    await git(projectRoot, [
                        "config",
                        "--file",
                        publicationConfig,
                        "filter.records.clean",
                        `sed 's/^status: "approved"$/status: approved/'`,
                    ]);
                    // Only the original publisher gets the fixture's global driver.
                    // Recovery has only the project checkout's relative driver.
                    const previousConfig = process.env.GIT_CONFIG_GLOBAL;
                    let attempt: PublicationAttempt;
                    try {
                        process.env.GIT_CONFIG_GLOBAL = publicationConfig;
                        attempt = await fixture.confirm({ verify: false });
                    } finally {
                        if (previousConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
                        else process.env.GIT_CONFIG_GLOBAL = previousConfig;
                    }
                    assert(attempt.publishedCommit);
                    await assertRejects(() => fsReadFile(join(attempt.publicationRoot, ".git", "clean-record.sh")));
                    const upstream = await git(projectRoot, ["remote", "get-url", "origin"]);
                    const recordPath = "docs/work-records/demo.md";
                    const record = await git(upstream, ["show", `refs/heads/main:${recordPath}`]);
                    assertStringIncludes(record, "\nstatus: approved\n");
                    if (tampered) {
                        await fsWriteFile(
                            join(attempt.publicationRoot, recordPath),
                            `${record}\n\nUnreviewed claim.\n`,
                        );
                        await git(attempt.publicationRoot, ["add", "--", recordPath]);
                        await git(attempt.publicationRoot, ["commit", "-m", "Change the published Work Record"]);
                        const forged = await git(attempt.publicationRoot, ["rev-parse", "HEAD"]);
                        await git(attempt.publicationRoot, ["push", upstream, "HEAD:refs/heads/main"]);
                        const reported = { ...attempt, integrationCommit: forged, publishedCommit: forged };
                        await updatePublication(projectRoot, attempt.attemptId, attempt, reported);
                        attempt = reported;
                    }
                    const publishedCommit = attempt.publishedCommit!;
                    await fsRm(attempt.publicationRoot, { recursive: true, force: true });
                    await assertRejects(() => git(projectRoot, ["cat-file", "-e", publishedCommit]));
                    const recovery = openPublication(projectRoot).resume(attempt);
                    if (tampered) {
                        await assertRejects(() => recovery.verify(), Error, "Publication could not be verified");
                    } else {
                        assertEquals((await recovery.verify()).phase, "publication_verified");
                    }
                    await assertRejects(() => git(projectRoot, ["cat-file", "-e", publishedCommit]));
                } finally {
                    await fixture.dispose();
                }
            });
        });
    });
}

async function configureRecordedDeliveryRemote(projectRoot: string): Promise<string> {
    await git(projectRoot, ["remote", "rename", "origin", "delivery"]);
    const delivery = await git(projectRoot, ["remote", "get-url", "delivery"]);
    const origin = join(dirname(delivery), "divergent-origin.git");
    await git(projectRoot, ["clone", "--bare", ".", origin]);
    await git(projectRoot, ["remote", "add", "origin", origin]);
    await git(projectRoot, ["config", "branch.main.remote", "delivery"]);
    return delivery;
}

test("a resumed host turn uses its recorded upstream after the target branch configuration changes", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const fixture = await makePublicationOutcomeFixture(projectRoot, true);
        return await withRetainedPlanFixture(projectRoot, async () => {
            try {
                const originalRemote = await configureRecordedDeliveryRemote(projectRoot);
                const published = await fixture.confirm();
                assert(published.publishedCommit);
                assertEquals(published.phase, "publication_verified");
                assertEquals(published.upstreamRemote, "delivery");
                const localHead = await git(projectRoot, ["rev-parse", "main"]);
                await git(projectRoot, ["config", "branch.main.remote", "origin"]);
                const origin = await git(projectRoot, ["remote", "get-url", "origin"]);
                const host = openWorkflow({ cwd: projectRoot, planId: published.planId, planName: published.planName });
                await assertRejects(
                    () => host.resumeAttempt({ attemptId: "different-attempt" }),
                    Error,
                    "durable execution context is missing",
                );
                const resumed = await host.resumeAttempt({ attemptId: published.attemptId });
                assertEquals(await resumed.advanceHostValidation(), {
                    kind: "verified",
                    planName: published.planName,
                    completionMode: "publication",
                    workRecord: undefined,
                });
                assertEquals(await findById(projectRoot, published.attemptId), null);
                assertEquals(await git(projectRoot, ["rev-parse", "main"]), localHead);
                assertEquals(await git(originalRemote, ["rev-parse", "main"]), published.publishedCommit);
                assertEquals(await git(origin, ["rev-parse", "main"]), localHead);
                assertEquals(await git(projectRoot, ["config", "--get", "branch.main.remote"]), "origin");
            } finally {
                await fixture.dispose();
            }
        });
    });
});

test("a resumed host turn keeps its confirmed attempt while the recorded upstream is offline", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const fixture = await makePublicationOutcomeFixture(projectRoot, true);
        return await withRetainedPlanFixture(projectRoot, async () => {
            try {
                const originalRemote = await configureRecordedDeliveryRemote(projectRoot);
                const published = await fixture.confirm();
                assertEquals(published.upstreamRemote, "delivery");
                await git(projectRoot, ["config", "branch.main.remote", "origin"]);
                const parkedRemote = `${originalRemote}-offline`;
                const before = await findById(projectRoot, published.attemptId);
                const executionHead = await git(fixture.executionCwd, ["rev-parse", "HEAD"]);
                const beforePlan = await fsReadFile(join(fixture.executionCwd, "docs/plans/demo.md"), "utf8");
                const host = openWorkflow({ cwd: projectRoot, planId: published.planId, planName: published.planName });
                await fsRename(originalRemote, parkedRemote);
                try {
                    const resumed = await host.resumeAttempt({ attemptId: published.attemptId });
                    const result = await resumed.advanceHostValidation();
                    assert(result.kind === "paused", JSON.stringify(result));
                    assertEquals(result.recovery?.kind, "retry_later");
                    assertEquals(result.recovery?.code, "remote_unavailable");
                    assertEquals(result.recovery?.nextPhase, "delivery");
                    assertEquals(await findById(projectRoot, published.attemptId), before);
                    assertEquals(await git(fixture.executionCwd, ["rev-parse", "HEAD"]), executionHead);
                    assertEquals(
                        await fsReadFile(join(fixture.executionCwd, "docs/plans/demo.md"), "utf8"),
                        beforePlan,
                    );
                } finally {
                    await fsRename(parkedRemote, originalRemote);
                }
                const retry = await host.resumeAttempt({ attemptId: published.attemptId });
                assertEquals((await retry.advanceHostValidation()).kind, "verified");
                assertEquals(await findById(projectRoot, published.attemptId), null);
                assertEquals(await git(originalRemote, ["rev-parse", "main"]), published.publishedCommit);
            } finally {
                await fixture.dispose();
            }
        });
    });
});

for (const early of [false, true]) {
    test(`confirmed publication is counted once through ${early ? "early" : "full"} cleanup`, async () => {
        await withWorkflowMetricsFixture(async (metrics) => {
            const fixture = await makePublicationOutcomeFixture(metrics.projectRoot);
            return await withRetainedPlanFixture(metrics.projectRoot, async () => {
                try {
                    let attempt = await fixture.confirm();
                    if (early) {
                        attempt = await fixture.interruptAfterCleanup(attempt);
                    }
                    const cleanup = await openPublication(metrics.projectRoot).resume(attempt).cleanup();
                    assert(cleanup.complete);
                    assertEquals(await findById(metrics.projectRoot, attempt.attemptId), null);
                    const rows = await metrics.readMetrics();
                    const publications = rows.filter((row) => row.event === "publication_confirmed");
                    assertEquals(publications.length, 1);
                    assertEquals(publications[0].v, 2);
                    assertEquals(
                        publications[0].eventId,
                        workflowMetrics.outcomes.eventId("publication_confirmed", attempt.attemptId),
                    );
                    assertEquals(publications[0].planId, "plan-demo");
                    const before = await fsReadFile(workflowMetrics.projects.journalPath(metrics.projectRoot), "utf8");
                    assert((await openPublication(metrics.projectRoot).resume(cleanup.attempt).cleanup()).complete);
                    assertEquals(
                        await fsReadFile(workflowMetrics.projects.journalPath(metrics.projectRoot), "utf8"),
                        before,
                    );
                } finally {
                    await fixture.dispose();
                }
            });
        });
    });
}

for (const early of [false, true]) {
    for (const failure of ["disabled", "unwritable"]) {
        test(`publication completes with incomplete coverage when measurement is ${failure} through ${early ? "early" : "full"} cleanup`, async () => {
            await withWorkflowMetricsFixture(async (metrics) => {
                const fixture = await makePublicationOutcomeFixture(metrics.projectRoot);
                return await withRetainedPlanFixture(metrics.projectRoot, async () => {
                    try {
                        let attempt = await fixture.confirm();
                        if (early) {
                            attempt = await fixture.interruptAfterCleanup(attempt);
                        }
                        if (failure === "disabled") {
                            await setCustomSetting("workflowMetrics", false, "project", metrics.projectRoot);
                        } else {
                            const file = workflowMetrics.projects.journalPath(metrics.projectRoot);
                            await fsMkdir(dirname(file), { recursive: true });
                            await fsMkdir(file); // A directory at the file path fails on every host, including root.
                        }
                        const cleanup = await openPublication(metrics.projectRoot).resume(attempt).cleanup();
                        assert(cleanup.complete);
                        assertEquals(await findById(metrics.projectRoot, attempt.attemptId), null);
                        const record = await inspectPlanFixtureController(metrics.projectRoot, {
                            planId: "plan-demo",
                            planName: "demo",
                        });
                        assertEquals(record?.state.publicationObservation?.coverage, "incomplete");
                        assertEquals(record?.state.verifiedAt, attempt.verifiedAt);
                        assertEquals(
                            record?.state.publicationObservation?.reason,
                            failure === "disabled" ? "disabled" : "storage_failure",
                        );
                        if (failure === "disabled") {
                            assertEquals((await metrics.readMetrics()).length, 0);
                            await setCustomSetting("workflowMetrics", true, "project", metrics.projectRoot);
                        } else {
                            await fsRm(workflowMetrics.projects.journalPath(metrics.projectRoot), { recursive: true });
                        }
                        assert((await runCleanupProcess(metrics.projectRoot, cleanup.attempt)).success);
                        assertEquals(
                            (await metrics.readMetrics()).filter((row) => row.event === "publication_confirmed").length,
                            0,
                        );
                    } finally {
                        await fixture.dispose();
                    }
                });
            });
        });
    }
}

// Leave the saved coverage marker intact and stop before the journal can write the outcome.
function crashBeforePublicationJournalAppend(projectRoot: string, attemptId: string) {
    const journalPath = workflowMetrics.projects.journalPath(projectRoot);
    return captureForegroundProcess(process.execPath, {
        args: runtimeSourceArgs([
            "eval",
            `
                import { mock } from "bun:test";
                import fs from "node:fs";
                import process from "node:process";

                const [root, attemptId, journalPath] = process.argv.slice(2);
                const openSync = fs.openSync;
                mock.module("node:fs", () => ({
                    ...fs,
                    openSync(path, flags, mode) {
                        if (path === journalPath && flags === "a") {
                            console.error("Publication journal append reached");
                            process.kill(process.pid, "SIGKILL");
                        }
                        return openSync(path, flags, mode);
                    },
                }));
                const { openPublication } = await import("@runwield/workflow/publication-runtime");
                const publication = openPublication(root);
                const attempt = await publication.attempt(attemptId).load();
                if (!attempt) throw new Error("Publication fixture is missing");
                await publication.resume(attempt).cleanup();
            `,
            projectRoot,
            attemptId,
            journalPath,
        ]),
        cwd: getCwd(),
    });
}

for (const boundary of ["before", "after"]) {
    test(`fresh-process death ${boundary} observation preserves only observed publication`, async () => {
        await withWorkflowMetricsFixture(async (metrics) => {
            const fixture = await makePublicationOutcomeFixture(metrics.projectRoot);
            return await withRetainedPlanFixture(metrics.projectRoot, async () => {
                try {
                    const attempt = await fixture.confirm();
                    const output =
                        boundary === "before"
                            ? await crashBeforePublicationJournalAppend(metrics.projectRoot, attempt.attemptId)
                            : await captureForegroundProcess(process.execPath, {
                                  args: runtimeSourceArgs([
                                      "run",
                                      "-A",
                                      new URL("./testing/publication-outcome-process-driver.ts", import.meta.url)
                                          .pathname,
                                      metrics.projectRoot,
                                      boundary,
                                  ]),
                                  cwd: getCwd(),
                              });
                    const stderr = new TextDecoder().decode(output.stderr);
                    assert(!output.success, stderr);
                    if (boundary === "before") assertStringIncludes(stderr, "Publication journal append reached");
                    assert(await findById(metrics.projectRoot, attempt.attemptId));
                    const publications = (await metrics.readMetrics()).filter(
                        (row) => row.event === "publication_confirmed",
                    );
                    assertEquals(publications.length, boundary === "after" ? 1 : 0);
                    const record = await inspectPlanFixtureController(metrics.projectRoot, {
                        planId: "plan-demo",
                        planName: "demo",
                    });
                    assertEquals(
                        record?.state.publicationObservation?.coverage,
                        boundary === "after" ? "complete" : "incomplete",
                    );
                    const resumed = await captureForegroundProcess(process.execPath, {
                        args: runtimeSourceArgs([
                            "run",
                            "-A",
                            new URL("./testing/publication-outcome-process-driver.ts", import.meta.url).pathname,
                            metrics.projectRoot,
                            "resume",
                        ]),
                        cwd: getCwd(),
                    });
                    assert(resumed.success, new TextDecoder().decode(resumed.stderr));
                    assertEquals(
                        (await metrics.readMetrics()).filter((row) => row.event === "publication_confirmed").length,
                        boundary === "after" ? 1 : 0,
                    );
                    assertEquals(await findById(metrics.projectRoot, attempt.attemptId), null);
                } finally {
                    await fixture.dispose();
                }
            });
        });
    });
}

test("confirmed publication is observed even when cleanup keeps user files", async () => {
    await withWorkflowMetricsFixture(async (metrics) => {
        const fixture = await makePublicationOutcomeFixture(metrics.projectRoot);
        return await withRetainedPlanFixture(metrics.projectRoot, async () => {
            try {
                const attempt = await fixture.confirm();
                await fsWriteFile(join(fixture.executionCwd, "feature.txt"), "user edit\n");
                const result = await openPublication(metrics.projectRoot).resume(attempt).cleanup();
                assertEquals(result.complete, false);
                assertEquals(result.worktreeKept, true);
                assertEquals(
                    (await metrics.readMetrics()).filter((row) => row.event === "publication_confirmed").length,
                    1,
                );
            } finally {
                await fixture.dispose();
            }
        });
    });
});

test("repeat cleanup preserves saved publication coverage after collection is disabled", async () => {
    await withWorkflowMetricsFixture(async (metrics) => {
        const fixture = await makePublicationOutcomeFixture(metrics.projectRoot);
        return await withRetainedPlanFixture(metrics.projectRoot, async () => {
            try {
                const attempt = await fixture.confirm();
                const cleanup = await openPublication(metrics.projectRoot).resume(attempt).cleanup();
                assert(cleanup.complete);
                await setCustomSetting("workflowMetrics", false, "project", metrics.projectRoot);
                assert((await openPublication(metrics.projectRoot).resume(cleanup.attempt).cleanup()).complete);
                const record = await inspectPlanFixtureController(metrics.projectRoot, {
                    planId: "plan-demo",
                    planName: "demo",
                });
                assertEquals(record?.state.publicationObservation?.coverage, "complete");
                assertEquals(
                    (await metrics.readMetrics()).filter((row) => row.event === "publication_confirmed").length,
                    1,
                );
            } finally {
                await fixture.dispose();
            }
        });
    });
});

test("a lost journal checkpoint cannot replay retained publication", async () => {
    await withWorkflowMetricsFixture(async (metrics) => {
        const fixture = await makePublicationOutcomeFixture(metrics.projectRoot);
        return await withRetainedPlanFixture(metrics.projectRoot, async () => {
            try {
                const cleanup = await openPublication(metrics.projectRoot)
                    .resume(await fixture.confirm())
                    .cleanup();
                const file = workflowMetrics.projects.journalPath(metrics.projectRoot);
                const before = await fsReadFile(file, "utf8");
                await fsRm(join(dirname(file), "state.json"));
                assert((await openPublication(metrics.projectRoot).resume(cleanup.attempt).cleanup()).complete);
                assertEquals(await fsReadFile(file, "utf8"), before);
            } finally {
                await fixture.dispose();
            }
        });
    });
});

test("restart cleanup cannot restore a publication removed by clear", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot, homeDir }) => {
        const fixture = await makePublicationOutcomeFixture(projectRoot);
        return await withRetainedPlanFixture(projectRoot, async () => {
            try {
                const cleanup = await openPublication(projectRoot)
                    .resume(await fixture.confirm())
                    .cleanup();
                assert(cleanup.complete);
                const reporter = new UsageReporter();
                assert((await reporter.clear([projectRoot]))[0].persisted);
                const path = workflowMetrics.projects.journalPath(projectRoot);
                const cleared = await fsReadFile(path, "utf8");
                const script = join(projectRoot, "restart-cleanup.ts");
                await fsWriteFile(
                    script,
                    `import { openPublication } from ${JSON.stringify(
                        import.meta.resolve("@runwield/workflow/publication-runtime"),
                    )};
const [root, saved] = (await import("node:process")).argv.slice(2);
console.log(JSON.stringify(await openPublication(root).resume(JSON.parse(saved)).cleanup()));`,
                );
                const restarted = await captureForegroundProcess(process.execPath, {
                    args: runtimeSourceArgs([
                        "run",
                        "-A",
                        "--config",
                        new URL("../../../deno.json", import.meta.url).pathname,
                        script,
                        projectRoot,
                        JSON.stringify(cleanup.attempt),
                    ]),
                    env: { HOME: homeDir },
                    cwd: getCwd(),
                });
                assert(restarted.success, new TextDecoder().decode(restarted.stderr));
                assertEquals(await fsReadFile(path, "utf8"), cleared);
            } finally {
                await fixture.dispose();
            }
        });
    });
});

for (const early of [false, true]) {
    for (const fault of ["slow", "throw"]) {
        test(`redundant ${fault} metadata cannot lose remote publication through ${early ? "early" : "full"} cleanup`, async () => {
            await withWorkflowMetricsFixture(async (metrics) => {
                const fixture = await makePublicationOutcomeFixture(metrics.projectRoot, true);
                return await withRetainedPlanFixture(metrics.projectRoot, async () => {
                    try {
                        let attempt = await fixture.confirm();
                        if (early) {
                            attempt = await fixture.interruptAfterCleanup(attempt);
                        }
                        // The first sealed metadata read proves delivery in both cleanup paths.
                        const output = await runCleanupProcess(metrics.projectRoot, attempt, `metadata-${fault}`);
                        assert(output.success, new TextDecoder().decode(output.stderr));
                        const result: CleanupProcessResult = JSON.parse(
                            new TextDecoder().decode(output.stdout).trim().split("\n").at(-1)!,
                        );
                        assert(result.complete);
                        const publications = (await metrics.readMetrics()).filter(
                            (row) => row.event === "publication_confirmed",
                        );
                        assertEquals(publications.length, 1);
                        assertEquals(publications[0].planKind, "PLANNED_CHANGE");
                        assertEquals(result.metadataReads, 1);
                        assertEquals(
                            result.injectedFaults,
                            0,
                            "already verified metadata must not be read again for recording",
                        );
                        assert(
                            result.elapsedMs < 5000,
                            `cleanup exceeded the existing observation budget: ${result.elapsedMs}ms`,
                        );
                        const record = await inspectPlanFixtureController(metrics.projectRoot, {
                            planId: "plan-demo",
                            planName: "demo",
                        });
                        assertEquals(record?.state.publicationObservation?.coverage, "complete");
                        const before = await fsReadFile(
                            workflowMetrics.projects.journalPath(metrics.projectRoot),
                            "utf8",
                        );
                        assert((await runCleanupProcess(metrics.projectRoot, result.attempt)).success);
                        assertEquals(
                            await fsReadFile(workflowMetrics.projects.journalPath(metrics.projectRoot), "utf8"),
                            before,
                        );
                    } finally {
                        await fixture.dispose();
                    }
                });
            });
        });
    }

    test(`journal contention is bounded and is not replayed through ${early ? "early" : "full"} cleanup`, async () => {
        await withWorkflowMetricsFixture(async (metrics) => {
            const fixture = await makePublicationOutcomeFixture(metrics.projectRoot);
            return await withRetainedPlanFixture(metrics.projectRoot, async () => {
                try {
                    let attempt = await fixture.confirm();
                    if (early) {
                        attempt = await fixture.interruptAfterCleanup(attempt);
                    }
                    const directory = dirname(workflowMetrics.projects.journalPath(metrics.projectRoot));
                    await fsMkdir(directory, { recursive: true });
                    const release = lockfile.lockSync(join(directory, ".journal.lock"), { realpath: false });
                    const started = Date.now();
                    let cleanup: PublicationCleanupResult;
                    try {
                        cleanup = await openPublication(metrics.projectRoot).resume(attempt).cleanup();
                    } finally {
                        release();
                    }
                    assert(cleanup.complete);
                    assert(Date.now() - started < 5000, "measurement lock must not hold delivery open");
                    const record = await inspectPlanFixtureController(metrics.projectRoot, {
                        planId: "plan-demo",
                        planName: "demo",
                    });
                    assertEquals(record?.state.publicationObservation?.coverage, "incomplete");
                    assertEquals(record?.state.publicationObservation?.reason, "lock_timeout");
                    assertEquals(
                        (await metrics.readMetrics()).filter((row) => row.event === "publication_confirmed").length,
                        0,
                    );
                    assert((await runCleanupProcess(metrics.projectRoot, cleanup.attempt)).success);
                    assertEquals(
                        (await metrics.readMetrics()).filter((row) => row.event === "publication_confirmed").length,
                        0,
                    );
                    assertEquals(await findById(metrics.projectRoot, attempt.attemptId), null);
                } finally {
                    await fixture.dispose();
                }
            });
        });
    });
}

for (const early of [false, true]) {
    for (const fault of ["slow", "throw"]) {
        test(`coverage ${fault} stays nonfatal and incomplete through ${early ? "early" : "full"} cleanup`, async () => {
            await withWorkflowMetricsFixture(async (metrics) => {
                const fixture = await makePublicationOutcomeFixture(metrics.projectRoot);
                return await withRetainedPlanFixture(metrics.projectRoot, async () => {
                    try {
                        let attempt = await fixture.confirm();
                        if (early) {
                            attempt = await fixture.interruptAfterCleanup(attempt);
                        }
                        const output = await runCleanupProcess(metrics.projectRoot, attempt, `coverage-${fault}`);
                        assert(output.success, new TextDecoder().decode(output.stderr));
                        const result: CleanupProcessResult = JSON.parse(
                            new TextDecoder().decode(output.stdout).trim().split("\n").at(-1)!,
                        );
                        assert(result.complete);
                        assertEquals(result.coverageFaults, 1);
                        assertEquals(
                            result.coverageReadBlocked,
                            fault === "slow",
                            "cleanup must complete while the slow coverage read is still blocked",
                        );
                        const record = await inspectPlanFixtureController(metrics.projectRoot, {
                            planId: "plan-demo",
                            planName: "demo",
                        });
                        assertEquals(record?.state.publicationObservation?.coverage, "incomplete");
                        assertEquals(record?.state.publicationObservation?.reason, "recording_unconfirmed");
                        assertEquals(
                            (await metrics.readMetrics()).filter((row) => row.event === "publication_confirmed").length,
                            1,
                        );
                        const before = await fsReadFile(
                            workflowMetrics.projects.journalPath(metrics.projectRoot),
                            "utf8",
                        );
                        assert((await runCleanupProcess(metrics.projectRoot, result.attempt)).success);
                        assertEquals(
                            await fsReadFile(workflowMetrics.projects.journalPath(metrics.projectRoot), "utf8"),
                            before,
                        );
                        assertEquals(await findById(metrics.projectRoot, attempt.attemptId), null);
                    } finally {
                        await fixture.dispose();
                    }
                });
            });
        });
    }
}

test("legacy unverified coverage is incomplete after restart without backfilling publication", async () => {
    await withWorkflowMetricsFixture(async (metrics) => {
        const fixture = await makePublicationOutcomeFixture(metrics.projectRoot);
        return await withRetainedPlanFixture(metrics.projectRoot, async () => {
            try {
                const attempt = await fixture.confirm();
                await seedPlanController(
                    metrics.projectRoot,
                    { planId: attempt.planId, planName: attempt.planName },
                    {
                        publicationObservation: {
                            attemptId: attempt.attemptId,
                            eventId: workflowMetrics.outcomes.eventId("publication_confirmed", attempt.attemptId),
                            coverage: "unverified",
                        },
                    },
                );
                const output = await runCleanupProcess(metrics.projectRoot, attempt);
                assert(output.success, new TextDecoder().decode(output.stderr));
                assertEquals(
                    (await metrics.readMetrics()).filter((row) => row.event === "publication_confirmed").length,
                    0,
                );
                const record = await inspectPlanFixtureController(metrics.projectRoot, {
                    planId: attempt.planId,
                    planName: attempt.planName,
                });
                assertEquals(record?.state.publicationObservation?.coverage, "incomplete");
                assertEquals(record?.state.publicationObservation?.reason, "recording_unconfirmed");
                assertEquals(await findById(metrics.projectRoot, attempt.attemptId), null);
            } finally {
                await fixture.dispose();
            }
        });
    });
});

test("delayed retention keeps completed coverage, newer attempts, and unrelated controller updates", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const fixture = await makePublicationOutcomeFixture(projectRoot);
        try {
            await withRetainedPlanFixture(projectRoot, async () => {
                const attempt = await fixture.confirm();
                const store = checkoutPlanPublication.retainedCompletion;
                const delayed = await store.open(projectRoot, attempt);
                const initial = await store.open(projectRoot, attempt);
                const concurrent = await store.open(projectRoot, attempt);
                assert(delayed && initial && concurrent);
                const eventId = workflowMetrics.outcomes.eventId("publication_confirmed", attempt.attemptId);
                const pending = { eventId, historyEpoch: "initial-epoch" };
                const retained = await Promise.all([initial.retain(pending), concurrent.retain(pending)]);
                assertEquals(
                    retained.map((result) => result.historyEpoch),
                    ["initial-epoch", "initial-epoch"],
                );
                assertEquals(retained.filter((result) => result.shouldObserve).length, 1);
                await store.settleObservation(
                    projectRoot,
                    attempt,
                    { ...pending, coverage: "complete" },
                    Date.now() + 5000,
                );
                const identity = { planId: attempt.planId, planName: attempt.planName };
                await seedPlanController(projectRoot, identity, { executionReport: "Later implementation report" });
                assertEquals(await delayed.retain({ ...pending, historyEpoch: "later-epoch" }), {
                    shouldObserve: false,
                    historyEpoch: "initial-epoch",
                });
                const settled = await inspectPlanFixtureController(projectRoot, identity);
                assertEquals(settled?.state.publicationObservation, {
                    ...pending,
                    attemptId: attempt.attemptId,
                    coverage: "complete",
                });
                const next = {
                    ...attempt,
                    attemptId: "newer-attempt",
                    verifiedAt: new Date(Date.parse(attempt.verifiedAt!) + 1000).toISOString(),
                };
                const newer = await store.open(projectRoot, next);
                assert(newer);
                assert((await newer.retain({ eventId: "publication_confirmed:newer-attempt" })).shouldObserve);
                const beforeDelayedReuse = await inspectPlanFixtureController(projectRoot, identity);
                assertEquals((await delayed.retain(pending)).shouldObserve, false);
                assertEquals(await inspectPlanFixtureController(projectRoot, identity), beforeDelayedReuse);
                assertEquals(beforeDelayedReuse?.state.executionReport, "Later implementation report");
                assertEquals(beforeDelayedReuse?.state.verifiedAt, next.verifiedAt);
                assertEquals(beforeDelayedReuse?.state.publicationObservation?.attemptId, next.attemptId);
            });
        } finally {
            await fixture.dispose();
        }
    });
});

for (const order of ["older first", "newer first", "same time"] as const) {
    test(`retention keeps the newest proven verification when two attempts open together (${order})`, async () => {
        await withWorkflowMetricsFixture(async ({ projectRoot }) => {
            const fixture = await makePublicationOutcomeFixture(projectRoot);
            try {
                await withRetainedPlanFixture(projectRoot, async () => {
                    await git(fixture.executionCwd, [
                        "commit",
                        "--allow-empty",
                        "-m",
                        "Revise the validated candidate",
                    ]);
                    const attempt = await fixture.confirm();
                    assert(attempt.verifiedAt && attempt.publishedCommit);
                    const olderCommit = attempt.targetHeadAtSeal;
                    assert(olderCommit !== attempt.validatedCommit && olderCommit !== attempt.publishedCommit);
                    const other = {
                        ...attempt,
                        attemptId: "competing-attempt",
                        validatedCommit: olderCommit,
                        publishedCommit: olderCommit,
                        verifiedAt:
                            order === "same time"
                                ? attempt.verifiedAt
                                : new Date(Date.parse(attempt.verifiedAt) - 1000).toISOString(),
                    };
                    const [first, second] = order === "older first" ? [other, attempt] : [attempt, other];
                    const store = checkoutPlanPublication.retainedCompletion;
                    const firstCompletion = await store.open(projectRoot, first);
                    const secondCompletion = await store.open(projectRoot, second);
                    assert(firstCompletion && secondCompletion);

                    const firstEvent = workflowMetrics.outcomes.eventId("publication_confirmed", first.attemptId);
                    const secondEvent = workflowMetrics.outcomes.eventId("publication_confirmed", second.attemptId);
                    assert((await firstCompletion.retain({ eventId: firstEvent })).shouldObserve);
                    assert(await store.hasReceipt(projectRoot, first));
                    assertEquals(
                        (await secondCompletion.retain({ eventId: secondEvent })).shouldObserve,
                        order === "older first",
                    );
                    if (order === "same time") {
                        const retry = await store.open(projectRoot, other);
                        assert(retry);
                        assertEquals((await retry.retain({ eventId: secondEvent })).shouldObserve, false);
                    }
                    if (order === "older first") {
                        const cleanup = await openPublication(projectRoot).resume(attempt).cleanup();
                        assert(cleanup.complete);
                        assertEquals(await findById(projectRoot, attempt.attemptId), null);
                        const recovery = await runCleanupProcess(projectRoot, cleanup.attempt);
                        assert(recovery.success, new TextDecoder().decode(recovery.stderr));
                        const result: CleanupProcessResult = JSON.parse(
                            new TextDecoder().decode(recovery.stdout).trim().split("\n").at(-1)!,
                        );
                        assert(result.complete);
                    }
                    assert(await store.hasReceipt(projectRoot, attempt));
                    assertEquals(await store.hasReceipt(projectRoot, other), false);
                });
            } finally {
                await fixture.dispose();
            }
        });
    });
}

test("publication coverage cannot settle after waiting on the controller write lock past its deadline", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const fixture = await makePublicationOutcomeFixture(projectRoot);
        try {
            await withRetainedPlanFixture(projectRoot, async () => {
                const attempt = await fixture.confirm();
                const store = checkoutPlanPublication.retainedCompletion;
                const completion = await store.open(projectRoot, attempt);
                assert(completion);
                const eventId = workflowMetrics.outcomes.eventId("publication_confirmed", attempt.attemptId);
                await completion.retain({ eventId, historyEpoch: "retained-epoch" });
                const identity = { planId: attempt.planId, planName: attempt.planName };
                const before = await inspectPlanFixtureController(projectRoot, identity);
                const lock = openNativeFileLock(`${planFixtureControllerPath(projectRoot, identity)}.lock`, false);
                await lock.lock(true);
                const deadline = Date.now() + 1000;
                const settlement = store.settleObservation(
                    projectRoot,
                    attempt,
                    { eventId, historyEpoch: "retained-epoch", coverage: "complete" },
                    deadline,
                );
                try {
                    const finishedWhileLocked = await Promise.race([
                        settlement.then(() => true),
                        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1500)),
                    ]);
                    assert(finishedWhileLocked, "coverage settlement waited beyond its deadline");
                } finally {
                    lock.close();
                    await settlement;
                }
                assertEquals(await inspectPlanFixtureController(projectRoot, identity), before);
            });
        } finally {
            await fixture.dispose();
        }
    });
});

test("publication coverage leaves the original controller when its deadline expires after the temporary file is flushed", async () => {
    await withWorkflowMetricsFixture(async ({ projectRoot }) => {
        const fixture = await makePublicationOutcomeFixture(projectRoot);
        try {
            await withRetainedPlanFixture(projectRoot, async () => {
                const attempt = await fixture.confirm();
                const store = checkoutPlanPublication.retainedCompletion;
                const completion = await store.open(projectRoot, attempt);
                assert(completion);
                await completion.retain({
                    eventId: workflowMetrics.outcomes.eventId("publication_confirmed", attempt.attemptId),
                    historyEpoch: "retained-epoch",
                });
                const controllerPath = planFixtureControllerPath(projectRoot, {
                    planId: attempt.planId,
                    planName: attempt.planName,
                });
                const before = await fsReadFile(controllerPath, "utf8");
                const files = await fsReaddir(dirname(controllerPath));
                const output = await runCleanupProcess(projectRoot, attempt, "settlement-after-flush");
                assert(output.success, new TextDecoder().decode(output.stderr));
                assertEquals(await fsReadFile(controllerPath, "utf8"), before);
                assertEquals((await fsReaddir(dirname(controllerPath))).sort(), files.sort());
            });
        } finally {
            await fixture.dispose();
        }
    });
});

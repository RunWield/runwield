import { captureForegroundProcess } from "@runwield/resources/process";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { runHostValidation } from "../../../../test-support/integration/workflow/testing/run-host-validation.ts";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { renamePlan } from "@runwield/plans/checkout-plan-rename";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { withLocalProjectAction } from "@runwield/plans/local-plan-owner";
import { projects } from "@runwield/projects";
import { checkedProjectRuntimeLayout, enterProjectRuntime } from "@runwield/project-runtime/layout";
import { recordPlanEvent, seedPlan } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import process from "node:process";
import { mkdir, readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";

import { workRecords, type WorkRecordFrontMatter } from "@runwield/plans/work-records";
import { inspectWorkRecordIndex } from "@runwield/plans/testing/work-record-index";
import {
    findWorkRecordById,
    listWorkRecords,
    replaceWorkRecord,
    restoreWorkRecordDocument,
} from "@runwield/plans/work-record-store";
import { createWorkRecordMnemotecaFixture } from "../../../../test-support/integration/work-records/test-fixtures/mnemoteca-port.ts";
import { tree } from "../../../../test-support/integration/plans/testing/plan-package-fixture.ts";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { runWorkRecordsCommand, type WorkRecordCommandOptions } from "./index.ts";

const CURRENT_RECORD_ID = "a1111111-1111-4111-8111-111111111111";
const ARCHIVED_RECORD_ID = "b2222222-2222-4222-8222-222222222222";

function recordAttrs(recordId: string, sourcePlan: string, archivedAt?: string): WorkRecordFrontMatter {
    return {
        kind: "work_record",
        recordId,
        status: "approved",
        scope: "planned_change",
        origin: "internal",
        completionMode: "verified",
        createdAt: "2026-07-14T00:00:00.000Z",
        provenance: { sourcePlans: [sourcePlan] },
        ...(archivedAt ? { archivedAt } : {}),
    };
}

async function writeFixtureRecords(projectRoot: string): Promise<void> {
    await restoreWorkRecordDocument(
        projectRoot,
        recordAttrs(CURRENT_RECORD_ID, "plan-current"),
        "# Current Record\n\n## Summary\n\nBuilt the durable current machinery.",
        { fileName: "2026-07-14-current.md" },
    );
    await restoreWorkRecordDocument(
        projectRoot,
        recordAttrs(ARCHIVED_RECORD_ID, "plan-archived", "2026-07-15T00:00:00.000Z"),
        "# Archived Record\n\n## Summary\n\nPreserved the obsolete zephyr history.",
        { fileName: "2026-07-14-archived.md" },
    );
}

async function writeSupersessionFixture(projectRoot: string): Promise<void> {
    await restoreWorkRecordDocument(
        projectRoot,
        recordAttrs(CURRENT_RECORD_ID, "plan-current"),
        "# Current Record\n\n## Summary\n\nOlder implementation.",
        { fileName: "2026-07-14-current.md" },
    );
    await restoreWorkRecordDocument(
        projectRoot,
        {
            ...recordAttrs(ARCHIVED_RECORD_ID, "plan-successor"),
            supersessionProposal: {
                candidates: [{ recordId: CURRENT_RECORD_ID, reason: "The newer outcome replaces the old path." }],
            },
        },
        "# Successor Record\n\n## Summary\n\nNewer implementation.",
        { fileName: "2026-07-15-successor.md" },
    );
}

async function saveVerifiedPlan(projectRoot: string, name = "standalone"): Promise<void> {
    await seedPlan(projectRoot, name, "# Standalone\n\n## Plan\n\nBuild the fixture feature.", {
        planId: "plan-standalone",
        classification: "PLANNED_CHANGE",
        complexity: "LOW",
        summary: "Built the standalone fixture feature.",
        affectedPaths: [],
        createdAt: "2026-07-14T00:00:00.000Z",
        status: "verified",
    });
}

async function deliverPlanWithoutWorkRecord(projectRoot: string, planName: string) {
    await seedPlan(projectRoot, planName, "# Delivered change", {
        planId: "plan-standalone",
        classification: "PLANNED_CHANGE",
        status: "draft",
        executionAgent: "engineer",
        collaborationRecommendation: "autonomous",
    });
    await checkoutPlanAccess.withWorkflow(projectRoot, planName, async () => {
        await recordPlanEvent({ cwd: projectRoot, planName, event: "review_approved", currentStatus: "draft" });
        await recordPlanEvent({ cwd: projectRoot, planName, event: "readiness_passed", currentStatus: "approved" });
    });
    setExactProjectCustomSetting("verification_command", "true", projectRoot);
    setExactProjectCustomSetting("codereview", "none", projectRoot);
    workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
    await workflowExecutionPreferences.update(projectRoot, "project", {
        key: "autoGenerateWorkRecords",
        enabled: false,
    });
    const workflow = await openCheckoutWorkflow({ cwd: projectRoot, planName });
    const attempt = await workflow.startOrResume({ executionCheckout: projectRoot });
    await attempt.acceptCompletion({ executionReport: "Delivered the fixture in place." });
    const delivered = await runHostValidation({ projectRoot, planName });
    assertEquals(delivered.kind, "verified", JSON.stringify(delivered));
}

async function captureCommand(
    argv: string[],
    options: WorkRecordCommandOptions = { mnemotecaPort: createWorkRecordMnemotecaFixture() },
): Promise<string> {
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...values) => logs.push(values.map(String).join(" "));
    try {
        await runWorkRecordsCommand(argv, options);
    } finally {
        console.log = originalLog;
    }
    return logs.join("\n");
}

test("wld wr search reports no matches for an empty admitted Project", async () => {
    await withRuntimeCommandFixture("wr-search-empty-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await enterProjectRuntime(projectRoot);
        const output = await captureCommand(["search", "knowledge"], {
            mnemotecaPort: {
                run: () => {
                    throw new Error("Unexpected Mnemoteca command.");
                },
            },
        });
        assertStringIncludes(output, "No matching current Work Records found.");
    });
});

test("wld wr defaults to current Work Records from the project store", async () => {
    await withRuntimeCommandFixture("wr-list-current-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await writeFixtureRecords(projectRoot);

        await restoreWorkRecordDocument(
            projectRoot,
            {
                ...recordAttrs("c3333333-3333-4333-8333-333333333333", "plan-old"),
                status: "superseded",
                supersededBy: CURRENT_RECORD_ID,
            },
            "# Superseded Record\n\n## Summary\n\nOld work.",
        );
        const output = await captureCommand([]);

        assertStringIncludes(output, "Current Record");
        assertStringIncludes(output, "completionMode: verified");
        assertStringIncludes(output, "sourcePlans: plan-current");
        assertEquals(output.includes("Archived Record"), false);
        assertEquals(output.includes("Superseded Record"), false);
        const all = await captureCommand(["list", "--all"]);
        assertStringIncludes(all, "Superseded Record");
        assertStringIncludes(all, `WARNING: superseded by ${CURRENT_RECORD_ID}.`);
    });
});

test("wld wr list displays the canonical path from an admitted owner scope", async () => {
    await withRuntimeCommandFixture("wr-list-owned-path-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await withLocalProjectAction(projectRoot, async () => {
            const record = await restoreWorkRecordDocument(
                projectRoot,
                recordAttrs(CURRENT_RECORD_ID, "plan-current"),
                "# Current Record\n\n## Summary\n\nCanonical path evidence.",
            );
            assertStringIncludes(await captureCommand(["list"]), `path: ${record.path}`);
        });
    });
});

test("wld wr list --all includes archived project records with warnings", async () => {
    await withRuntimeCommandFixture("wr-list-all-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await writeFixtureRecords(projectRoot);

        const output = await captureCommand(["list", "--all"]);

        assertStringIncludes(output, "Archived Record");
        assertStringIncludes(output, "WARNING: archived at 2026-07-15T00:00:00.000Z.");
    });
});

test("wld wr backfill --dry-run leaves a fresh project unregistered", async () => {
    await withRuntimeCommandFixture("wr-backfill-unregistered-", async ({ projectRoot, homeDir }) => {
        process.chdir(projectRoot);
        const checkoutBefore = await tree(projectRoot);
        const homeBefore = await tree(homeDir);
        const output = await captureCommand(["backfill", "--dry-run"], {
            mnemotecaPort: {
                run: () => {
                    throw new Error("A preview cannot initialize the Work Record index.");
                },
            },
        });

        assertStringIncludes(output, "eligible: 0");
        assertStringIncludes(output, "Dry run only");
        assertEquals(await tree(projectRoot), checkoutBefore);
        assertEquals(await tree(homeDir), homeBefore);
    });
});

test("wld wr backfill --dry-run previews a real completed Plan without writing", async () => {
    await withRuntimeCommandFixture("wr-backfill-preview-", async ({ projectRoot, homeDir }) => {
        process.chdir(projectRoot);
        await saveVerifiedPlan(projectRoot);
        await restoreWorkRecordDocument(
            projectRoot,
            recordAttrs(CURRENT_RECORD_ID, "plan-standalone"),
            "# Current Record\n\n## Summary\n\nLinked by provenance.",
            { fileName: "2026-07-14-existing.md" },
        );
        const checkoutBefore = await tree(projectRoot);
        const homeBefore = await tree(homeDir);
        const output = await captureCommand(["backfill", "--dry-run"]);

        assertStringIncludes(output, "Work Record backfill preview");
        assertStringIncludes(output, "eligible: 1");
        assertStringIncludes(output, "link existing: 1");
        assertStringIncludes(output, "generate new: 0");
        assertStringIncludes(
            output,
            "standalone (active, verified, planned_change) -> link work-records/2026-07-14-existing.md",
        );
        assertStringIncludes(output, "path: docs/plans/standalone.md");
        assertStringIncludes(output, "Dry run only");
        assertEquals(await tree(projectRoot), checkoutBefore);
        assertEquals(await tree(homeDir), homeBefore);
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("standalone"))?.attrs.workRecord, undefined);
    });
});

test("wld wr backfill accepts older Result headings without rewriting records", async () => {
    await withRuntimeCommandFixture("wr-backfill-result-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await saveVerifiedPlan(projectRoot);
        await writeFixtureRecords(projectRoot);
        const path = (await findWorkRecordById(projectRoot, CURRENT_RECORD_ID))!.path;
        const legacy = (await fsReadFile(path, "utf8")).replace("## Summary", "## Result");
        await fsWriteFile(path, legacy);
        const output = await captureCommand(["backfill", "--dry-run"]);
        assertStringIncludes(output, "standalone");
        assertStringIncludes(output, "Dry run only");
        assertEquals(await fsReadFile(path, "utf8"), legacy);
    });
});

test("wld wr backfill names an invalid existing record without crashing or writing", async () => {
    await withRuntimeCommandFixture("wr-backfill-invalid-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await saveVerifiedPlan(projectRoot);
        await writeFixtureRecords(projectRoot);
        const path = (await findWorkRecordById(projectRoot, CURRENT_RECORD_ID))!.path;
        const invalid = (await fsReadFile(path, "utf8")).replace("## Summary", "## Unrelated");
        await fsWriteFile(path, invalid);
        const output = await captureCommand(["backfill", "--yes"]);
        assertStringIncludes(output, "work-records/2026-07-14-current.md");
        assertStringIncludes(output, "Summary");
        assertStringIncludes(output, "No files were changed");
        assertEquals(await fsReadFile(path, "utf8"), invalid);
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("standalone"))?.attrs.workRecord, undefined);
    });
});

for (const selected of [false, true]) {
    test(`wld wr backfill requires retained publication proof (selected scope: ${selected})`, async () => {
        await withRuntimeCommandFixture("wr-backfill-proof-", async ({ projectRoot }) => {
            process.chdir(projectRoot);
            await saveVerifiedPlan(projectRoot);
            const { eligible } = await checkoutWorkRecords.previewBackfill(projectRoot);
            assertEquals(eligible[0].route, "retry");
            const invoke = () => captureCommand(["backfill", "--yes"]);
            const output = selected
                ? await checkoutPlanAccess.withAccess(
                      projectRoot,
                      (await checkoutPlanAccess.select(projectRoot, "standalone"))!,
                      invoke,
                  )
                : await invoke();
            assertStringIncludes(output, "Failed standalone");
            assertStringIncludes(output, "retained publication source");
            assertEquals(await listWorkRecords(projectRoot), []);
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("standalone"))?.attrs.workRecord,
                undefined,
            );
        });
    });
}

async function confirmBackfillAfter(
    projectRoot: string,
    args: string[],
    replaceSource: () => Promise<void>,
): Promise<string> {
    const child = spawn(process.execPath, args, {
        cwd: projectRoot,
        stdio: ["pipe", "pipe", "pipe"],
        signal: AbortSignal.timeout(20_000),
    });
    let output = "";
    let errors = "";
    const prompt = Promise.withResolvers<void>();
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
        if (output.includes("Type BACKFILL to continue")) prompt.resolve();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        errors += chunk;
    });
    const completed = new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
    });
    try {
        await Promise.race([
            prompt.promise,
            completed.then(() => {
                throw new Error(`Backfill exited before confirmation: ${output}${errors}`);
            }),
        ]);
        await replaceSource();
        child.stdin.end("BACKFILL\n");
        assertEquals(await completed, 0, errors);
        return output;
    } finally {
        if (child.exitCode === null) child.kill();
    }
}

test("wld wr backfill confirms only the Plans displayed before the typed answer", async () => {
    await withRuntimeCommandFixture("wr-backfill-confirmation-", async ({ projectRoot }) => {
        await saveVerifiedPlan(projectRoot);
        const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));
        const output = await confirmBackfillAfter(projectRoot, [cli, "wr", "backfill"], async () => {
            const original = (await checkoutPlanDocuments.open(projectRoot).load("standalone"))!;
            await renamePlan(projectRoot, "standalone", "renamed", original.revision);
            await seedPlan(projectRoot, "standalone", "# Replacement", {
                planId: "plan-replacement",
                classification: "PLANNED_CHANGE",
                status: "verified",
            });
        });
        assertStringIncludes(output, "Failed standalone:");
        assertStringIncludes(output, "source changed");
        assertEquals(output.includes("Failed renamed"), false, output);
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("standalone"))?.attrs.workRecord, undefined);
        assertEquals(await listWorkRecords(projectRoot), []);
    });
});

for (const sourceKind of ["active", "archived"] as const) {
    test(`wld wr backfill leaves an anonymous ${sourceKind} replacement untouched after the typed answer`, async () => {
        await withRuntimeCommandFixture("wr-backfill-anonymous-", async ({ projectRoot }) => {
            const plans = join(projectRoot, "docs", "plans");
            const catalog = sourceKind === "archived" ? join(plans, "archived") : plans;
            const path = join(catalog, "unnamed.md");
            const original = "---\nclassification: PLANNED_CHANGE\nstatus: verified\n---\n# Original\n";
            const replacement = original.replace("# Original", "# Replacement");
            await mkdir(catalog, { recursive: true });
            await fsWriteFile(path, original);
            const fixture = new URL(
                "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts",
                import.meta.url,
            ).href;
            const entry = new URL("./index.ts", import.meta.url).href;
            const recorderPort = new URL(
                "../../../../test-support/integration/work-records/test-fixtures/mnemoteca-port.ts",
                import.meta.url,
            ).href;
            const child = `
                import { withRetainedPlanFixture } from ${JSON.stringify(fixture)};
                import { runWorkRecordsCommand } from ${JSON.stringify(entry)};
                import { createWorkRecordMnemotecaFixture } from ${JSON.stringify(recorderPort)};
                await withRetainedPlanFixture(${JSON.stringify(projectRoot)}, () =>
                    runWorkRecordsCommand(["backfill"], { mnemotecaPort: createWorkRecordMnemotecaFixture() }));
            `;
            const output = await confirmBackfillAfter(projectRoot, ["-e", child], () => fsWriteFile(path, replacement));
            assertStringIncludes(output, `unnamed (${sourceKind}, verified, planned_change)`);
            assertStringIncludes(output, "Failed unnamed:");
            assertStringIncludes(output, "source changed");
            assertEquals(await fsReadFile(path, "utf8"), replacement);
            assertEquals(await listWorkRecords(projectRoot), []);
        });
    });
}

test("wld wr index rebuild and search hydrate canonical project records", async () => {
    await withRuntimeCommandFixture("wr-search-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await writeFixtureRecords(projectRoot);

        const mnemotecaPort = createWorkRecordMnemotecaFixture();
        const options = { mnemotecaPort };
        const rebuildOutput = await captureCommand(["index", "rebuild"], options);
        const currentOutput = await captureCommand(["search", "durable current machinery"], options);
        const hiddenOutput = await captureCommand(["search", "obsolete zephyr history"], options);
        const allOutput = await captureCommand(["search", "obsolete zephyr history", "--all"], options);

        assertStringIncludes(rebuildOutput, "canonical records: 2");
        assertStringIncludes(rebuildOutput, "indexed: 2");
        assertStringIncludes(currentOutput, CURRENT_RECORD_ID);
        assertStringIncludes(currentOutput, "Built the durable current machinery.");
        assertStringIncludes(hiddenOutput, "No matching current Work Records found.");
        assertStringIncludes(allOutput, ARCHIVED_RECORD_ID);
        assertStringIncludes(allOutput, "WARNING: archived at 2026-07-15T00:00:00.000Z.");
    });
});

test("wld wr search --all hides a pending Work Record already in an older index until approval", async () => {
    await withRuntimeCommandFixture("wr-search-pending-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await writeFixtureRecords(projectRoot);
        const pending = await restoreWorkRecordDocument(
            projectRoot,
            { ...recordAttrs(crypto.randomUUID(), "plan-pending"), status: "pending_verification" },
            "# Pending result\n\n## Summary\n\nAwaited validation.",
        );
        const mnemotecaPort = createWorkRecordMnemotecaFixture();
        const options = { mnemotecaPort };
        await captureCommand(["index", "rebuild"], options);
        const collection = await inspectWorkRecordIndex.collectionName(projectRoot);
        await mnemotecaPort.run(
            [
                "add",
                "--name",
                collection,
                "--tag",
                `work-record:${pending.attrs.recordId}`,
                "--tag",
                "status:pending_verification",
                pending.markdown,
            ],
            { cwd: projectRoot },
        );
        assertEquals(mnemotecaPort.snapshot().length, 3);

        const args = ["search", "Awaited validation", "--all"];
        const hidden = await captureCommand(args, options);
        assertStringIncludes(hidden, "No matching Work Records found.");
        assertEquals(hidden.includes(pending.attrs.recordId), false);
        assertEquals(hidden.includes("index was empty"), false);

        await replaceWorkRecord(
            projectRoot,
            pending,
            workRecords.documents.format({ ...pending.attrs, status: "approved" }, pending.body),
        );
        const approved = await captureCommand(args, options);
        assertStringIncludes(approved, pending.attrs.recordId);
        assertStringIncludes(approved, "Awaited validation.");
        assertEquals(approved.includes("index was empty"), false);
        assertEquals(mnemotecaPort.snapshot().length, 3);
        assertEquals(mnemotecaPort.snapshot()[2].tags.includes("status:approved"), true);
    });
});

for (const fromCheckout of [true, false]) {
    test(`wld wr read --no-open serves canonical Markdown ${fromCheckout ? "from its checkout" : "by Project ID without a checkout"}`, async () => {
        await withRuntimeCommandFixture("wr-read-", async ({ projectRoot, homeDir }) => {
            process.chdir(projectRoot);
            await writeFixtureRecords(projectRoot);
            const args = ["read", CURRENT_RECORD_ID, "--no-open"];
            if (!fromCheckout) {
                const project = projects.checkout.inspect(projectRoot);
                if (project.kind !== "existing") throw new Error("Expected admitted fixture Project.");
                const outsideCheckout = join(homeDir, "outside-checkout");
                await mkdir(outsideCheckout);
                process.chdir(outsideCheckout);
                args.push("--project", project.identity.projectId);
            }
            const logs: string[] = [];
            const urlReady = Promise.withResolvers<string>();
            const originalLog = console.log;
            console.log = (...values) => {
                const line = values.map(String).join(" ");
                logs.push(line);
                const match = line.match(/Work Record read-only view: (http:\/\/\S+)/);
                if (match) urlReady.resolve(match[1]);
            };

            let readUrl = "";
            const command = runWorkRecordsCommand(args, {
                mnemotecaPort: createWorkRecordMnemotecaFixture(),
            });
            try {
                readUrl = await Promise.race([
                    urlReady.promise,
                    new Promise<string>((_resolve, reject) =>
                        setTimeout(() => reject(new Error("Timed out waiting for Work Record read URL.")), 5_000),
                    ),
                ]);
                const page = await (await fetch(readUrl)).text();
                assertStringIncludes(page, "artifact-read");
                assertStringIncludes(page, "Current Record");
                assertStringIncludes(page, "Built the durable current machinery.");

                const url = new URL(readUrl);
                const token = url.searchParams.get("token");
                if (!token) throw new Error("Work Record read URL did not include a token.");
                const response = await fetch(
                    new URL(`/api/review/exit?token=${encodeURIComponent(token)}`, url.origin),
                    {
                        method: "POST",
                        headers: {
                            "content-type": "application/json",
                            "x-runwield-review-token": token,
                        },
                        body: JSON.stringify({ reviewType: "plan" }),
                    },
                );
                assertEquals(response.status, 200);
                await command;
            } finally {
                console.log = originalLog;
            }

            assertEquals(
                logs.some((line) => line.includes("Could not open your browser automatically")),
                false,
            );
            assertStringIncludes(readUrl, "/review/plan?token=");
        });
    });
}

test("wld wr supersede lists pending reasons and confirms one pending relation", async () => {
    await withRuntimeCommandFixture("wr-supersede-confirm-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await writeSupersessionFixture(projectRoot);
        const options = { mnemotecaPort: createWorkRecordMnemotecaFixture() };

        const pending = await captureCommand(["supersede"], options);
        assertStringIncludes(pending, "The newer outcome replaces the old path.");
        assertStringIncludes(pending, `${ARCHIVED_RECORD_ID} may supersede ${CURRENT_RECORD_ID}`);

        const output = await captureCommand(["supersede", ARCHIVED_RECORD_ID, "--confirm", CURRENT_RECORD_ID], options);
        assertStringIncludes(output, "Confirmed Work Record supersession proposal");
        assertEquals(
            (await findWorkRecordById(projectRoot, CURRENT_RECORD_ID))?.attrs.supersededBy,
            ARCHIVED_RECORD_ID,
        );
        assertEquals((await findWorkRecordById(projectRoot, ARCHIVED_RECORD_ID))?.attrs.supersedes, [
            CURRENT_RECORD_ID,
        ]);
    });
});

test("wld wr supersede matches explicit UUID arguments case-insensitively", async () => {
    await withRuntimeCommandFixture("wr-supersede-case-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await writeSupersessionFixture(projectRoot);

        const output = await captureCommand(
            ["supersede", ARCHIVED_RECORD_ID.toUpperCase(), "--confirm", CURRENT_RECORD_ID.toUpperCase()],
            { mnemotecaPort: createWorkRecordMnemotecaFixture() },
        );

        assertStringIncludes(output, `${CURRENT_RECORD_ID} -> ${ARCHIVED_RECORD_ID}`);
        assertEquals(
            (await findWorkRecordById(projectRoot, CURRENT_RECORD_ID))?.attrs.supersededBy,
            ARCHIVED_RECORD_ID,
        );
    });
});

test("wld wr supersede supports reject and interactive cancel without losing pending state", async () => {
    await withRuntimeCommandFixture("wr-supersede-reject-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await writeSupersessionFixture(projectRoot);
        const mnemotecaPort = createWorkRecordMnemotecaFixture();
        const messages: string[] = [];
        const canceled = await captureCommand(["supersede", ARCHIVED_RECORD_ID], {
            mnemotecaPort,
            uiAPI: {
                appendSystemMessage: (message) => messages.push(message),
                promptSelect: () => Promise.resolve(null),
            },
        });
        assertStringIncludes(canceled, "remains pending");
        assertEquals(
            (await findWorkRecordById(projectRoot, ARCHIVED_RECORD_ID))?.attrs.supersessionProposal?.candidates.length,
            1,
        );

        const rejected = await captureCommand(["supersede", ARCHIVED_RECORD_ID, "--reject", CURRENT_RECORD_ID], {
            mnemotecaPort,
        });
        assertStringIncludes(rejected, "Rejected Work Record supersession proposal");
        assertEquals(
            (await findWorkRecordById(projectRoot, ARCHIVED_RECORD_ID))?.attrs.supersessionProposal,
            undefined,
        );
        assertEquals((await findWorkRecordById(projectRoot, CURRENT_RECORD_ID))?.attrs.supersededBy, undefined);
    });
});

test("wld wr rejects invalid command arguments before touching project state", async () => {
    await withRuntimeCommandFixture("wr-invalid-", async ({ projectRoot }) => {
        process.chdir(projectRoot);

        const before = await tree(projectRoot);
        await assertRejects(
            () =>
                runWorkRecordsCommand(["backfill", "--yes", "--dry-run"], {
                    mnemotecaPort: createWorkRecordMnemotecaFixture(),
                }),
            Error,
            "Cannot combine --yes with --dry-run",
        );
        assertEquals(await tree(projectRoot), before);

        await enterProjectRuntime(projectRoot);
        await assertRejects(
            () =>
                runWorkRecordsCommand(["read", CURRENT_RECORD_ID, "--all"], {
                    mnemotecaPort: createWorkRecordMnemotecaFixture(),
                }),
            Error,
            "Unsupported flag: --all",
        );
        await assertRejects(
            () =>
                runWorkRecordsCommand(["index", "rebuild", "--all"], {
                    mnemotecaPort: createWorkRecordMnemotecaFixture(),
                }),
            Error,
            "Unsupported flag: --all",
        );
        assertEquals(await listWorkRecords(projectRoot), []);
    });
});

test("wld wr retry regenerates only its completed Plan and is idempotent", async () => {
    await withRuntimeCommandFixture("wr-targeted-retry-", async ({ projectRoot, setModelMessages }) => {
        process.chdir(projectRoot);
        await deliverPlanWithoutWorkRecord(projectRoot, "standalone");
        await seedPlan(projectRoot, "unrelated", "# Unrelated", {
            planId: "unrelated",
            classification: "PLANNED_CHANGE",
            status: "verified",
        });
        const unrelated = (await checkoutPlanDocuments.open(projectRoot).load("unrelated"))!.markdown;
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("work_record_completed", {
                    title: "Retried record",
                    summary: "Regenerated the selected record.",
                }),
            ),
        ]);
        const options = { mnemotecaPort: createWorkRecordMnemotecaFixture() };
        assertStringIncludes(await captureCommand(["retry", "standalone"], options), "Work Record generated");
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("standalone"))?.attrs.status, "verified");
        assertEquals((await listWorkRecords(projectRoot)).length, 1);
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("unrelated"))!.markdown, unrelated);
        assertStringIncludes(await captureCommand(["retry", "standalone"], options), "Work Record linked");
        assertEquals((await listWorkRecords(projectRoot)).length, 1);
    });
});

for (const planName of ["-release", "--help", "-h"]) {
    test(`wld wr retry accepts the literal Plan name ${planName} after --`, async () => {
        await withRuntimeCommandFixture("wr-delimited-retry-", async ({ projectRoot, setModelMessages }) => {
            process.chdir(projectRoot);
            await deliverPlanWithoutWorkRecord(projectRoot, planName);
            setModelMessages([
                fauxAssistantMessage(
                    fauxToolCall("work_record_completed", {
                        title: "Retried record",
                        summary: "Regenerated the selected record.",
                    }),
                ),
            ]);
            const options = { mnemotecaPort: createWorkRecordMnemotecaFixture() };
            assertStringIncludes(await captureCommand(["retry", "--help"], options), "wr retry [--] <plan-name>");
            assertEquals(await listWorkRecords(projectRoot), []);
            assertStringIncludes(await captureCommand(["retry", "--", planName], options), "Work Record generated");
            const plan = await checkoutPlanDocuments.open(projectRoot).load(planName);
            const [record] = await listWorkRecords(projectRoot);
            assertEquals(plan?.attrs.workRecord?.recordId, record.attrs.recordId);

            const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));
            const invoke = (...args: string[]) =>
                captureForegroundProcess(process.execPath, {
                    args: [cli, "wr", "retry", ...args],
                    cwd: projectRoot,
                });
            const literal = await invoke("--", planName);
            assertEquals(literal.code, 0, new TextDecoder().decode(literal.stderr));
            assertStringIncludes(new TextDecoder().decode(literal.stdout), "Work Record linked");
            if (planName === "--help") {
                const help = await invoke("--help");
                assertEquals(help.code, 0);
                assertStringIncludes(new TextDecoder().decode(help.stdout), "wr retry [--] <plan-name>");
                const missing = await invoke("--");
                assertEquals(missing.code, 1);
                assertStringIncludes(new TextDecoder().decode(missing.stderr), "Usage: wld wr retry");
            }
        });
    });
}

test("listing, preview and decline preserve an imported record and its committed copy until confirmation", async () => {
    await withRuntimeCommandFixture("wr-prune-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        const { join } = await import("node:path");
        const fs = await import("node:fs/promises");
        const { git } = await import("../../../../test-support/git-test-fixture.ts");
        const { setCustomSetting } = await import("@runwield/pi-ai/settings");
        await git(projectRoot, ["init", "-q"]);
        await projects.checkout.admit(projectRoot);
        await setCustomSetting("workRecords", { retentionDays: 0, retentionKeepLast: 0 }, "project", projectRoot);
        const path = join(projectRoot, "delivered.md");
        const bytes = workRecords.documents.format(
            recordAttrs(CURRENT_RECORD_ID, "old-plan"),
            "# Delivered\n\n## Summary\n\nDistinct outcome.",
        );
        await fs.writeFile(path, bytes);
        await git(projectRoot, ["add", "delivered.md"]);
        await git(projectRoot, [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.test",
            "commit",
            "-m",
            "Record",
        ]);
        const project = projects.checkout.inspect(projectRoot);
        if (project.kind !== "existing") throw new Error("Missing Work Record fixture.");
        const identity = project.identity;
        const { selected } = await checkedProjectRuntimeLayout(projectRoot);
        await fs.mkdir(selected.transitionJournalsDir, { recursive: true });
        const journal = join(selected.transitionJournalsDir, "prune-records.json");
        const binding = JSON.stringify([
            identity.projectId,
            identity.repositoryId,
            identity.checkoutId,
            identity.personalOwner,
        ]);
        const empty = JSON.stringify({ binding, approved: [] });
        await fs.writeFile(journal, empty);

        const options = { mnemotecaPort: createWorkRecordMnemotecaFixture() };
        await captureCommand(["import", path], options);
        assertStringIncludes(await captureCommand([], options), "wld wr prune");
        assertStringIncludes(await captureCommand(["prune", "--dry-run"], options), "Due: 1");
        assertEquals(await fs.readFile(journal, "utf8"), empty);
        const original = globalThis.prompt;
        try {
            globalThis.prompt = () => "no";
            assertStringIncludes(await captureCommand(["prune"], options), "canceled");
        } finally {
            globalThis.prompt = original;
        }
        assertEquals(await fs.readFile(path, "utf8"), bytes);
        assertEquals((await findWorkRecordById(projectRoot, CURRENT_RECORD_ID))?.markdown, bytes);
        assertStringIncludes(await captureCommand(["prune", "--yes"], options), "Pruned 1");
        assertEquals(await fs.stat(journal).catch(() => null), null);
        assertEquals(await findWorkRecordById(projectRoot, CURRENT_RECORD_ID), null);
        assertEquals(await fs.stat(path).catch(() => null), null);
        assertStringIncludes(await git(projectRoot, ["status", "--short", "--", "delivered.md"]), "D delivered.md");
        assertEquals(options.mnemotecaPort.snapshot().length, 0);
        assertEquals((await captureCommand(["search", "Distinct"], options)).includes(CURRENT_RECORD_ID), false);
        await captureCommand(["index", "rebuild"], options);
        assertEquals((await captureCommand(["search", "Distinct"], options)).includes(CURRENT_RECORD_ID), false);
    });
});

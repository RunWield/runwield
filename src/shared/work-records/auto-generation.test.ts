import { ok } from "node:assert/strict";
import { recorderSubmitting } from "./test-fixtures/recording.ts";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";
import { openNativeWorkRecordRecording } from "@runwield/session-runtime/host/work-records";
import { createValidationProgress } from "@runwield/workflow/state";
import { runWorkRecordsCommand } from "../../../apps/cli/cmd/wr/index.ts";
import { runHostValidation } from "../../../test-support/integration/workflow/testing/run-host-validation.ts";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { createHash } from "node:crypto";
import { workflowEpicArtifacts } from "@runwield/plans/workflow-epic-artifacts";
import { HostedSession } from "@runwield/session-runtime/host";
import { createGitPort } from "@runwield/project-runtime/git-port";
import { createEngineValidationArgs } from "@runwield/session-runtime/host/validation";
import { resolvePhaseContext } from "@runwield/workflow/validation-context";
import { sessionMechanicalValidation } from "@runwield/session-runtime/mechanical-validation";
import { buildVerifiedResult, runPublicationPhase } from "@runwield/workflow/validation-publication";
import { attachRecorder, makeUi } from "../../../test-support/integration/workflow/validation-test-helpers.ts";
import {
    hostFixture,
    hostRequest,
} from "../../../test-support/integration/workflow/testing/validation-host-fixture.ts";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { archivePlan } from "@runwield/plans/testing/checkout-archive";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { recordPlanEvent, seedPlanState, seedPlan } from "../testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../testing/retained-plan-fixture.ts";
import process from "node:process";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { assertEquals, assertRejects, assertStringIncludes } from "../../testing/assertions.ts";

import { git } from "../git-test-fixture.ts";
import { addEntry } from "@runwield/project-runtime/test-fixtures";
import { withRuntimeCommandFixture as withBaseRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import {
    deleteWorkRecord,
    listWorkRecords,
    replaceWorkRecord,
    readWorkRecordCreation,
    restoreWorkRecordDocument,
} from "@runwield/plans/work-record-store";
import { createWorkRecordMnemotecaFixture } from "./test-fixtures/mnemoteca-port.ts";

// These cases exercise recording a retained checkout completion, before package delivery receipts existed.
const withRuntimeCommandFixture: typeof withBaseRuntimeCommandFixture = (prefix, run) =>
    withBaseRuntimeCommandFixture(prefix, (fixture) =>
        withRetainedPlanFixture(fixture.projectRoot, () => run(fixture)),
    );

async function saveStandalonePlan(projectRoot: string, supersedes: string[] = []): Promise<void> {
    await seedPlan(projectRoot, "standalone", "# Standalone\n\n## Plan\n\nBuild the fixture feature.", {
        planId: "plan-standalone",
        classification: "PLANNED_CHANGE",
        complexity: "LOW",
        summary: "Built the standalone fixture feature.",
        affectedPaths: [],
        createdAt: "2026-07-14T00:00:00.000Z",
        status: "verified",
        ...(supersedes.length ? { supersedes } : {}),
    });
}

async function savePredecessor(projectRoot: string, recordId: string, title: string): Promise<void> {
    await restoreWorkRecordDocument(
        projectRoot,
        {
            kind: "work_record",
            recordId,
            status: "approved",
            scope: "planned_change",
            origin: "internal",
            completionMode: "verified",
            createdAt: "2026-07-13T00:00:00.000Z",
            provenance: { sourcePlans: [`plan-${recordId}`] },
        },
        `# ${title}\n\n## Summary\n\nEarlier result.`,
    );
}

async function saveEpicWithChild(
    projectRoot: string,
    terminal: boolean,
    child = "epic/01-child",
    epic = "epic",
): Promise<void> {
    await seedPlan(projectRoot, epic, "# Epic\n\n## Plan\n\nCoordinate the fixture project.", {
        planId: "plan-epic",
        classification: "PROJECT",
        complexity: "MEDIUM",
        summary: terminal ? "Epic complete enough." : "Epic still active.",
        affectedPaths: [],
        createdAt: "2026-07-14T00:00:00.000Z",
        status: terminal ? "verified" : "ready_for_work",
        ...(terminal ? { epicCompletionMode: "done_enough" as const } : {}),
    });
    await seedPlan(projectRoot, child, "# Child\n\n## Plan\n\nComplete one fixture slice.", {
        planId: "plan-child",
        classification: "PLANNED_CHANGE",
        complexity: "LOW",
        summary: "Child feature complete.",
        affectedPaths: [],
        createdAt: "2026-07-14T00:00:00.000Z",
        status: "verified",
        parentPlan: epic,
        order: 1,
    });
}

test("automatic Work Record generation writes a canonical record and Plan backlink", async () => {
    await withRuntimeCommandFixture("work-record-auto-", async ({ projectRoot, setModelMessages }) => {
        process.chdir(projectRoot);
        await saveStandalonePlan(projectRoot);
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("work_record_completed", {
                    title: "Standalone Outcome",
                    summary: "Completed through the real automatic generation path.",
                    futurePlanningNotes: "Reuse this fixture-backed flow.",
                }),
            ),
        ]);

        const result = await openNativeWorkRecordRecording(projectRoot, createWorkRecordMnemotecaFixture()).automatic(
            "standalone",
        );

        ok(result.status === "generated", JSON.stringify(result));
        const records = await listWorkRecords(projectRoot);
        assertEquals(records.length, 1);
        assertEquals(records[0].attrs.provenance?.sourcePlans, ["plan-standalone"]);
        assertStringIncludes(records[0].summary, "real automatic generation path");
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("standalone"))?.attrs.workRecord?.recordId,
            records[0].attrs.recordId,
        );
    });
});

test("automatic Work Record generation reads acceptance from the registered worktree", async () => {
    await withRuntimeCommandFixture("work-record-accepted-worktree-", async ({ projectRoot, setModelMessages }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        await git(projectRoot, ["config", "user.email", "tests@example.com"]);
        await git(projectRoot, ["config", "user.name", "RunWield Tests"]);
        await seedPlan(projectRoot, "accepted", "# Accepted\n\nDelivered through the release PR.", {
            planId: "accepted-plan",
            classification: "PLANNED_CHANGE",
            status: "in_progress",
        });
        await git(projectRoot, ["add", "."]);
        await git(projectRoot, ["commit", "-m", "Plan"]);
        const path = `${projectRoot}-execution`;
        await git(projectRoot, ["worktree", "add", "-b", "worktree/accepted", path]);
        try {
            await addEntry(projectRoot, {
                id: "accepted-attempt",
                planId: "accepted-plan",
                planName: "accepted",
                path,
                branch: "worktree/accepted",
                baseBranch: "main",
                baseRef: "main",
                baseCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                status: "active",
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
            });
            const plan = await checkoutPlanDocuments.open(path).load("accepted");
            if (!plan) throw new Error("Missing fixture Plan");
            await seedPlanState(
                path,
                "accepted",
                {
                    status: "user_verified",
                    userVerificationNote: "Shipped through the release PR.",
                    userVerifiedAt: new Date().toISOString(),
                },
                {},
                { expectedRevision: plan.revision },
            );
            setModelMessages([
                fauxAssistantMessage(
                    fauxToolCall("work_record_completed", {
                        title: "Accepted release",
                        summary: "The user confirmed the release shipped.",
                    }),
                ),
            ]);
            const result = await openNativeWorkRecordRecording(
                projectRoot,
                createWorkRecordMnemotecaFixture(),
            ).automatic("accepted");
            ok(result.status === "generated", result.message);
            const records = await listWorkRecords(path);
            assertEquals(records.length, 1);
            assertEquals(records[0].attrs.completionMode, "user_verified");
            assertStringIncludes(records[0].summary, "Shipped through the release PR.");
            assertEquals(
                (await checkoutPlanDocuments.open(path).load("accepted"))?.attrs.workRecord?.recordId,
                records[0].attrs.recordId,
            );
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("accepted"))?.attrs.status, "in_progress");
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("accepted"))?.attrs.workRecord, undefined);
        } finally {
            await git(projectRoot, ["worktree", "remove", "--force", path]);
        }
    });
});

test("automatic child completion generates only the terminal parent Epic record", async () => {
    await withRuntimeCommandFixture("work-record-auto-epic-", async ({ projectRoot, setModelMessages }) => {
        process.chdir(projectRoot);
        await saveEpicWithChild(projectRoot, true);
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("work_record_completed", {
                    title: "Epic Outcome",
                    summary: "Completed the parent Epic with its fixture child.",
                }),
            ),
        ]);

        const result = await openNativeWorkRecordRecording(projectRoot, createWorkRecordMnemotecaFixture()).automatic(
            "epic/01-child",
        );

        ok(result.status === "generated", JSON.stringify(result));
        assertEquals(result.targetPlanName, "epic");
        const records = await listWorkRecords(projectRoot);
        assertEquals(records.length, 1);
        assertEquals(records[0].attrs.provenance?.sourcePlans, ["plan-epic"]);
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("epic/01-child"))?.attrs.workRecord,
            undefined,
        );
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("epic"))?.attrs.workRecord?.recordId,
            records[0].attrs.recordId,
        );
    });
});

test("automatic child completion waits for its real parent Epic to become terminal", async () => {
    await withRuntimeCommandFixture("work-record-auto-wait-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await saveEpicWithChild(projectRoot, false);

        const result = await openNativeWorkRecordRecording(projectRoot, createWorkRecordMnemotecaFixture()).automatic(
            "epic/01-child",
        );

        ok(result.status === "skipped", JSON.stringify(result));
        assertEquals(result.reason, "parent_not_terminal");
        assertEquals(await listWorkRecords(projectRoot, { createDir: false }), []);
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic"))?.attrs.workRecord, undefined);
    });
});

test("automatic generation honors the project Work Record setting", async () => {
    await withRuntimeCommandFixture("work-record-auto-disabled-", async ({ projectRoot }) => {
        process.chdir(projectRoot);
        await saveStandalonePlan(projectRoot);
        await setCustomSetting("workRecords", { autoGenerateOnPlanCompletion: false }, "project");

        const result = await openNativeWorkRecordRecording(projectRoot, createWorkRecordMnemotecaFixture()).automatic(
            "standalone",
        );

        assertEquals(result.status, "disabled");
        assertEquals(await listWorkRecords(projectRoot, { createDir: false }), []);
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("standalone"))?.attrs.workRecord, undefined);
    });
});

test("automatic generation persists normalized pending supersession proposals", async () => {
    await withRuntimeCommandFixture("work-record-auto-proposal-", async ({ projectRoot, setModelMessages }) => {
        process.chdir(projectRoot);
        const predecessorId = "11111111-1111-4111-8111-111111111111";
        await savePredecessor(projectRoot, predecessorId, "Earlier Outcome");
        await saveStandalonePlan(projectRoot);
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("work_record_completed", {
                    title: "Standalone Outcome",
                    summary: "Completed with a possible replacement.",
                    supersessionProposals: [
                        { recordId: ` ${predecessorId} `, reason: " More complete evidence. " },
                        { recordId: predecessorId, reason: "Duplicate must be removed." },
                    ],
                }),
            ),
        ]);

        const result = await openNativeWorkRecordRecording(projectRoot, createWorkRecordMnemotecaFixture()).automatic(
            "standalone",
        );

        ok(result.status === "generated", JSON.stringify(result));
        assertEquals(result.supersessionProposals, [{ recordId: predecessorId, reason: "More complete evidence." }]);
        assertStringIncludes(result.message, `${predecessorId} (More complete evidence.)`);
        assertStringIncludes(result.message, `Run wld wr supersede ${result.recordId}.`);
        const successor = (await listWorkRecords(projectRoot)).find(
            (record) => record.attrs.recordId === result.recordId,
        );
        assertEquals(successor?.attrs.supersessionProposal?.candidates, result.supersessionProposals);
        assertEquals(
            (await listWorkRecords(projectRoot)).find((record) => record.attrs.recordId === predecessorId)?.attrs
                .status,
            "approved",
        );
    });
});

test("automatic generation settles Plan declarations and keeps only undeclared proposals pending", async () => {
    await withRuntimeCommandFixture("work-record-auto-declared-", async ({ projectRoot, setModelMessages }) => {
        process.chdir(projectRoot);
        const declaredId = "22222222-2222-4222-8222-222222222222";
        const proposedId = "33333333-3333-4333-8333-333333333333";
        await savePredecessor(projectRoot, declaredId, "Declared Earlier Outcome");
        await savePredecessor(projectRoot, proposedId, "Possible Earlier Outcome");
        await saveStandalonePlan(projectRoot, [declaredId]);
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("work_record_completed", {
                    title: "Settled Outcome",
                    summary: "Completed and reconciled.",
                    supersessionProposals: [
                        { recordId: declaredId, reason: "The Plan already settled this relation." },
                        { recordId: proposedId, reason: "A separate possible replacement." },
                    ],
                }),
            ),
        ]);

        const result = await openNativeWorkRecordRecording(projectRoot, createWorkRecordMnemotecaFixture()).automatic(
            "standalone",
        );
        ok(result.status === "generated", result.message);
        const records = await listWorkRecords(projectRoot);
        const successor = records.find((record) => record.attrs.recordId === result.recordId);

        assertEquals(successor?.attrs.supersedes, [declaredId]);
        assertEquals(
            records.find((record) => record.attrs.recordId === declaredId)?.attrs.supersededBy,
            result.recordId,
        );
        assertEquals(successor?.attrs.supersessionProposal?.candidates, [
            {
                recordId: proposedId,
                reason: "A separate possible replacement.",
            },
        ]);
        assertEquals(result.supersessionProposals, successor?.attrs.supersessionProposal?.candidates);
    });
});

test("automatic generation preserves terminal Plan state when Recorder fails", async () => {
    await withRuntimeCommandFixture("work-record-auto-failure-", async ({ projectRoot, setModelResponseFactories }) => {
        process.chdir(projectRoot);
        await saveStandalonePlan(projectRoot);
        let calls = 0;
        const respond = () => {
            calls++;
            return fauxAssistantMessage(fauxText("Recorder returned private fixture output."));
        };
        setModelResponseFactories([respond, respond]);

        const result = await openNativeWorkRecordRecording(projectRoot, createWorkRecordMnemotecaFixture()).automatic(
            "standalone",
        );

        ok(result.status === "failed", JSON.stringify(result));
        assertStringIncludes(result.message, "wld wr retry");
        assertStringIncludes(result.message, "wld wr backfill command regenerates");
        assertEquals(await listWorkRecords(projectRoot), []);
        const plan = await checkoutPlanDocuments.open(projectRoot).load("standalone");
        assertEquals(plan?.attrs.status, "verified");
        assertEquals(plan?.attrs.workRecord?.status, "failed");
        assertEquals(calls, 2);
        assertStringIncludes(plan?.attrs.workRecord?.error || "", "after 2 attempt(s)");
        assertStringIncludes(plan?.attrs.workRecord?.error || "", "without an accepted work_record_completed call");
        assertEquals(plan?.attrs.workRecord?.error?.includes("private fixture output"), false);
    });
});

test("Recorder corrects a text-only response once using the original source context", async () => {
    await withRuntimeCommandFixture("work-record-retry-", async ({ projectRoot, setModelResponseFactories }) => {
        process.chdir(projectRoot);
        await saveStandalonePlan(projectRoot);
        let calls = 0;
        setModelResponseFactories([
            () => {
                calls++;
                return fauxAssistantMessage(fauxText('{"title":"Outcome","summary":"Text is not acceptance."}'));
            },
            (context) => {
                calls++;
                assertStringIncludes(JSON.stringify(context), "Build the fixture feature.");
                assertStringIncludes(JSON.stringify(context), "No work_record_completed submission was accepted");
                return fauxAssistantMessage(
                    fauxToolCall("work_record_completed", {
                        title: "Recovered Outcome",
                        summary: "Recorded after the corrective turn.",
                    }),
                );
            },
        ]);
        const result = await openNativeWorkRecordRecording(projectRoot, createWorkRecordMnemotecaFixture()).automatic(
            "standalone",
        );
        ok(result.status === "generated", JSON.stringify(result));
        assertEquals(calls, 2);
        assertEquals((await listWorkRecords(projectRoot)).length, 1);
        assertEquals(
            (await checkoutPlanDocuments.open(projectRoot).load("standalone"))?.attrs.workRecord?.status,
            "generated",
        );
    });
});

test("Recorder continues after a rejected completion tool and persists only the accepted sections", async () => {
    await withRuntimeCommandFixture(
        "work-record-tool-rejection-",
        async ({ projectRoot, setModelResponseFactories }) => {
            process.chdir(projectRoot);
            await saveStandalonePlan(projectRoot);
            setModelResponseFactories([
                () =>
                    fauxAssistantMessage(fauxToolCall("work_record_completed", { title: "  ", summary: "Rejected." })),
                (context) => {
                    const history = JSON.stringify(context);
                    assertStringIncludes(history, "Provide a non-empty title and summary.");
                    assertEquals(history.includes("No work_record_completed submission was accepted"), false);
                    return fauxAssistantMessage(
                        fauxToolCall("work_record_completed", { title: "Accepted Outcome", summary: "Accepted." }),
                    );
                },
            ]);

            const result = await openNativeWorkRecordRecording(
                projectRoot,
                createWorkRecordMnemotecaFixture(),
            ).automatic("standalone");
            ok(result.status === "generated", JSON.stringify(result));
            const records = await listWorkRecords(projectRoot);
            assertEquals(
                records.map((record) => [record.title, record.summary]),
                [["Accepted Outcome", "Accepted."]],
            );
        },
    );
});

for (const stopReason of ["error", "aborted"] as const) {
    test(`Recorder does not retry a ${stopReason} turn as a missing-tool correction`, async () => {
        await withRuntimeCommandFixture("work-record-stop-", async ({ projectRoot, setModelResponseFactories }) => {
            process.chdir(projectRoot);
            await saveStandalonePlan(projectRoot);
            let calls = 0;
            const respond = () => {
                calls++;
                return { ...fauxAssistantMessage(fauxText("")), stopReason, errorMessage: "Fixture provider stopped." };
            };
            setModelResponseFactories([respond, respond]);
            const result = await openNativeWorkRecordRecording(
                projectRoot,
                createWorkRecordMnemotecaFixture(),
            ).automatic("standalone");
            ok(result.status === "failed", JSON.stringify(result));
            assertEquals(calls, 1);
            assertEquals(await listWorkRecords(projectRoot), []);
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("standalone"))?.attrs.status, "verified");
        });
    });
}

async function seedInPlaceState(cwd: string, name: string, updates: Parameters<typeof seedPlanState>[2]) {
    const plan = await checkoutPlanDocuments.open(cwd).load(name);
    if (!plan) throw new Error("Missing fixture Plan.");
    await seedPlanState(cwd, name, updates, {}, { expectedRevision: plan.revision });
}

test("in-place child delivery indexes the Epic's one approved Work Record on retry", async () => {
    await withRuntimeCommandFixture("work-record-in-place-epic-", async ({ projectRoot }) => {
        await saveEpicWithChild(projectRoot, true);
        await seedPlan(projectRoot, "epic/02-old", "# Archived child", {
            planId: "old-child",
            classification: "PLANNED_CHANGE",
            status: "verified",
            parentPlan: "epic",
            order: 2,
        });
        await archivePlan(projectRoot, "epic/02-old");
        const recordId = crypto.randomUUID();
        await seedInPlaceState(projectRoot, "epic/01-child", {
            deliveryEvidence: {
                version: 1,
                mode: "non_git_in_place",
                workRecordSource: { planId: "plan-epic", recordId },
            },
        });
        const record = await restoreWorkRecordDocument(
            projectRoot,
            {
                kind: "work_record",
                recordId,
                status: "pending_verification",
                scope: "epic",
                origin: "internal",
                completionMode: "done_enough",
                createdAt: "2026-07-14T00:00:00.000Z",
                provenance: { sourcePlans: ["plan-epic"] },
            },
            "# In-place Epic\n\n## Summary\n\nThe accepted Recorder body.",
        );
        const backlink = { status: "generated", recordId, path: record.relativePath } as const;
        await seedInPlaceState(projectRoot, "epic", { workRecord: backlink });
        const { source } = await checkoutWorkRecords.resolveSource(projectRoot, "epic/01-child");
        assertEquals(source?.planId, "plan-epic");
        assertEquals(
            source?.children?.map((child) => [child.planId, child.sourceKind]),
            [
                ["plan-child", "active"],
                ["old-child", "archived"],
            ],
        );
        const index = createWorkRecordMnemotecaFixture();
        await assertRejects(
            () =>
                checkoutWorkRecords.settleInPlace(projectRoot, "epic/01-child", {
                    run: () => Promise.reject(new Error("Mnemoteca interrupted")),
                }),
            Error,
            "Mnemoteca interrupted",
        );
        const [approved] = await listWorkRecords(projectRoot);
        assertEquals(approved.attrs.status, "approved");
        assertEquals(approved.body, record.body);
        assertEquals(
            await checkoutWorkRecords.settleInPlace(projectRoot, "epic/01-child", index, {
                expectedPlanId: "plan-child",
            }),
            backlink,
        );
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const approval = checkoutWorkRecords.settleInPlace(projectRoot, "epic/01-child", {
            async run(args, options) {
                if (args[0] === "update" && args[1] !== "--help") {
                    started.resolve();
                    await release.promise;
                }
                return await index.run(args, options);
            },
        });
        await Promise.race([started.promise, approval]);
        let writerFinished = false;
        const writer = assertRejects(
            () => replaceWorkRecord(projectRoot, record, record.markdown),
            Error,
            "reload before replacing",
        ).finally(() => {
            writerFinished = true;
        });
        try {
            await Bun.sleep(35);
            assertEquals(writerFinished, false);
        } finally {
            release.resolve();
            await Promise.all([approval, writer]);
        }
        await assertRejects(() => deleteWorkRecord(projectRoot, record), Error, "reload before deleting");
        assertEquals(await listWorkRecords(projectRoot), [approved]);
        assertEquals(index.snapshot().length, 1);
    });
});

test("in-place settlement preserves a foreign record and requires the selected Plan ID", async () => {
    await withRuntimeCommandFixture("work-record-in-place-owner-", async ({ projectRoot }) => {
        await saveStandalonePlan(projectRoot);
        const recordId = crypto.randomUUID();
        const record = await restoreWorkRecordDocument(
            projectRoot,
            {
                kind: "work_record",
                recordId,
                status: "pending_verification",
                scope: "planned_change",
                origin: "internal",
                completionMode: "verified",
                createdAt: "2026-07-14T00:00:00.000Z",
                provenance: { sourcePlans: ["a-foreign-plan"] },
            },
            "# Other Plan's record\n\n## Summary\n\nMust stay pending.",
        );
        await seedInPlaceState(projectRoot, "standalone", {
            deliveryEvidence: { version: 1, mode: "non_git_in_place" },
            workRecord: { status: "generated", recordId, path: record.relativePath },
        });
        const index = createWorkRecordMnemotecaFixture();
        await assertRejects(
            () =>
                checkoutWorkRecords.settleInPlace(projectRoot, "standalone", index, { expectedPlanId: "former-plan" }),
            Error,
            "belongs to another Plan",
        );
        await assertRejects(
            () => checkoutWorkRecords.settleInPlace(projectRoot, "standalone", index),
            Error,
            "does not belong to this Plan",
        );
        assertEquals(await listWorkRecords(projectRoot), [record]);
        assertEquals(index.commands(), []);
    });
});

test("retained in-place child recovery does not approve a same-name replacement Epic", async () => {
    await withRuntimeCommandFixture("work-record-replaced-epic-", async ({ projectRoot }) => {
        await saveEpicWithChild(projectRoot, true);
        const originalRecordId = crypto.randomUUID();
        await seedInPlaceState(projectRoot, "epic/01-child", {
            inPlaceAttemptId: "original-child-attempt",
            status: "reviewed",
        });
        const source = { planId: "plan-epic", recordId: originalRecordId };
        await recordPlanEvent({
            cwd: projectRoot,
            planName: "epic/01-child",
            event: "validation_passed",
            currentStatus: "reviewed",
            details: {
                executionMode: "non_git_in_place",
                deliveryEvidence: { version: 1, mode: "non_git_in_place", workRecordSource: source },
            },
        });
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic/01-child"))?.attrs.deliveryEvidence, {
            version: 1,
            mode: "non_git_in_place",
            workRecordSource: source,
        });
        await archivePlan(projectRoot, "epic");
        await seedPlan(projectRoot, "epic", "# Replacement Epic", {
            planId: "replacement-epic",
            classification: "PROJECT",
            status: "verified",
            epicCompletionMode: "done_enough",
        });
        const recordId = crypto.randomUUID();
        const record = await restoreWorkRecordDocument(
            projectRoot,
            {
                kind: "work_record",
                recordId,
                status: "pending_verification",
                scope: "epic",
                origin: "internal",
                completionMode: "done_enough",
                createdAt: "2026-07-14T00:00:00.000Z",
                provenance: { sourcePlans: ["replacement-epic"] },
            },
            "# Replacement result\n\n## Summary\n\nMust stay pending.",
        );
        await seedInPlaceState(projectRoot, "epic", {
            workRecord: { status: "generated", recordId, path: record.relativePath },
        });
        const index = createWorkRecordMnemotecaFixture();
        const settle = () =>
            checkoutWorkRecords.settleInPlace(projectRoot, "epic/01-child", index, {
                expectedPlanId: "plan-child",
                expectedAttemptId: "original-child-attempt",
            });
        assertEquals(await settle(), undefined);
        const refused = await openWorkRecordRecording(projectRoot, {
            localIndexProcess: index,
            runRecorder: recorderSubmitting(() => {
                throw new Error("A replacement Epic cannot reuse the original child's Recorder.");
            }),
        }).retry("epic/01-child");
        ok(refused.status === "failed", JSON.stringify(refused));
        assertStringIncludes(refused.error, "parent Plan identity changed");
        await seedInPlaceState(projectRoot, "epic/01-child", {
            deliveryEvidence: { version: 1, mode: "non_git_in_place" },
        });
        assertEquals(await settle(), undefined);
        assertEquals(await listWorkRecords(projectRoot), [record]);
        assertEquals(index.commands(), []);

        // A historical child that carried the matching record ID can still finish its linked Epic.
        await seedInPlaceState(projectRoot, "epic/01-child", { workRecord: { status: "generated", recordId } });
        assertEquals((await settle())?.recordId, recordId);
        assertEquals((await listWorkRecords(projectRoot))[0].attrs.status, "approved");
    });
});

for (const fails of [false, true]) {
    test(`retained in-place host verification saves the original Epic record identity (Recorder fails: ${fails})`, async () => {
        const fixture = await hostFixture({
            nonGit: true,
            retained: true,
            attrs: { parentPlan: "epic", humanReviewMode: "none" },
        });
        try {
            await withRetainedPlanFixture(fixture.root, async () => {
                await seedInPlaceState(fixture.root, "epic", { status: "verified", epicCompletionMode: "done_enough" });
                await writeFile(join(fixture.cwd, "marker"), "pass");
                const original = hostRequest(await fixture.turn(), "recorder");
                const reservedId = original.identity.generation.split(":").at(-2);
                const resume = (identity: typeof original.identity) =>
                    fixture.turn({
                        kind: "recorder",
                        identity,
                        sections: fails
                            ? "{}"
                            : JSON.stringify({
                                  title: "Integrated Epic",
                                  summary: "Verified the in-place child.",
                              }),
                    });
                const first = await resume(original.identity);
                const result = fails ? await resume(hostRequest(first, "recorder").identity) : first;
                assertEquals(result.kind, "verified");
                const child = await fixture.plan();
                assertEquals(child.attrs.workRecord, undefined);
                assertEquals(child.attrs.deliveryEvidence, {
                    version: 1,
                    mode: "non_git_in_place",
                    workRecordSource: { planId: "plan-epic", recordId: reservedId },
                });
                if (fails) {
                    assertEquals(await listWorkRecords(fixture.root), []);
                    assertEquals(
                        (await checkoutPlanDocuments.open(fixture.root).load("epic"))?.attrs.workRecord?.status,
                        "failed",
                    );
                    const retried = await openWorkRecordRecording(fixture.root, {
                        localIndexProcess: createWorkRecordMnemotecaFixture(),
                        runRecorder: recorderSubmitting(() =>
                            Promise.resolve({
                                title: "Recovered Epic",
                                summary: "Recorded the original Epic after verification.",
                            }),
                        ),
                    }).retry("p");
                    ok(retried.status === "generated", retried.message);
                    assertEquals(retried.recordId, reservedId);
                    assertEquals(
                        (await listWorkRecords(fixture.root)).map(({ attrs }) => attrs.recordId),
                        [retried.recordId],
                        retried.message,
                    );
                    const reopened = await fixture.turn();
                    assertEquals(reopened.kind, "verified");
                    if (reopened.kind === "verified") assertEquals(reopened.workRecord?.recordId, reservedId);
                    const after = await fixture.plan();
                    assertEquals(after.revision, child.revision);
                    assertEquals(after.attrs.deliveryEvidence, child.attrs.deliveryEvidence);
                }
                const [record] = await listWorkRecords(fixture.root);
                assertEquals(record.attrs.recordId, reservedId);
                assertEquals(record.attrs.provenance?.sourcePlans, ["plan-epic"]);
            });
        } finally {
            await fixture.close();
        }
    });
}

for (const scenario of ["original", "replacement Epic", "different record"]) {
    test(`ordinary in-place validation keeps its original Epic reservation (${scenario})`, async () => {
        await withRuntimeCommandFixture("ordinary-retained-epic-", async ({ projectRoot: root, setModelMessages }) => {
            const epic = scenario === "original" ? "-epic" : "epic";
            const planName = scenario === "original" ? `${epic}/01-Child's $value; results` : `${epic}/01-child`;
            workflowExecutionPreferences.rememberNonGitConsent(root, "featurePlan");
            await saveEpicWithChild(root, true, planName, epic);
            await seedInPlaceState(root, planName, {
                status: "reviewed",
                executionMode: "non_git_in_place",
                inPlaceAttemptId: "original-ordinary-run",
            });
            const loadChild = async () => {
                const child = await checkoutPlanDocuments.open(root).load(planName);
                if (!child) throw new Error("Missing child Plan.");
                return child;
            };
            const ui = makeUi();
            const hostedSession = attachRecorder(new HostedSession({ id: crypto.randomUUID(), cwd: root }), ui);
            try {
                await seedInPlaceState(root, epic, { status: "verified", epicCompletionMode: "done_enough" });
                await (
                    await workflowEpicArtifacts(root, epic)
                ).appendManualQaSection(planName, {
                    childHeading: "Approved Plan",
                    checklistMarkdown: `Manual verification steps for ${planName}\n- [ ] Check the delivered child.`,
                });
                setModelMessages([
                    fauxAssistantMessage(fauxText("I did not submit the record.")),
                    fauxAssistantMessage(fauxText("The record was still omitted.")),
                ]);
                const plan = await loadChild();
                const index = createWorkRecordMnemotecaFixture();
                const args = createEngineValidationArgs({
                    hostedSession,
                    planName,
                    planContent: plan.markdown,
                    triageMeta: plan.attrs,
                    git: createGitPort(),
                    localCI: sessionMechanicalValidation,
                    workRecordMnemotecaPort: index,
                });
                const resolved = await resolvePhaseContext(args);
                if (resolved.kind !== "ok") throw new Error(JSON.stringify(resolved.result));
                const outcome = await runPublicationPhase(args, resolved.context, {
                    humanReviewMode: "none",
                    humanReviewDecision: "not_required",
                    humanReviewedAt: null,
                });
                assertEquals(outcome.result.kind, "verified");
                const verified = await loadChild();
                assertEquals(verified.attrs.deliveryEvidence, {
                    version: 1,
                    mode: "non_git_in_place",
                    workRecordSource: { planId: "plan-epic" },
                });
                const originalKey = createHash("sha256")
                    .update(JSON.stringify(["plan-epic", "in-place:plan-child:original-ordinary-run"]))
                    .digest("hex");
                const reservedId = await readWorkRecordCreation(root, originalKey);
                if (!reservedId) throw new Error("The ordinary Recorder did not reserve its identity.");
                assertEquals(await listWorkRecords(root), []);
                if (scenario === "replacement Epic") {
                    await archivePlan(root, "epic");
                    await seedPlan(root, "epic", "# Different Epic", {
                        planId: "replacement-epic",
                        classification: "PROJECT",
                        status: "verified",
                        epicCompletionMode: "done_enough",
                    });
                }
                if (scenario === "different record") {
                    const differentId = crypto.randomUUID();
                    const different = await restoreWorkRecordDocument(
                        root,
                        {
                            kind: "work_record",
                            recordId: differentId,
                            origin: "internal",
                            status: "approved",
                            scope: "epic",
                            completionMode: "done_enough",
                            createdAt: "2026-07-14T00:00:00.000Z",
                            provenance: { sourcePlans: ["plan-epic"] },
                        },
                        "# Another Epic result\n\n## Summary\n\nBelongs to a different delivery.",
                    );
                    await seedInPlaceState(root, epic, {
                        workRecord: {
                            status: "generated",
                            recordId: differentId,
                            path: different.relativePath,
                        },
                    });
                    assertEquals((await buildVerifiedResult(args, root)).workRecord, undefined);
                    const reopened = await runHostValidation({ projectRoot: root, planName });
                    assertEquals(reopened.kind, "verified");
                    if (reopened.kind === "verified") assertEquals(reopened.workRecord, undefined);
                    assertEquals(index.commands(), []);
                }
                if (scenario !== "original") {
                    let recorderCalls = 0;
                    const retried = await openWorkRecordRecording(root, {
                        localIndexProcess: index,
                        runRecorder: recorderSubmitting(() => {
                            recorderCalls++;
                            return Promise.resolve({ title: "Unexpected Recorder", summary: "Wrong owner." });
                        }),
                    }).retry(planName);
                    ok(retried.status === "failed", retried.message);
                    assertStringIncludes(
                        retried.error,
                        scenario === "replacement Epic"
                            ? "parent Plan identity changed"
                            : "Work Record identity changed",
                    );
                    assertEquals(retried.recordId, undefined);
                    assertEquals(recorderCalls, 0);
                    assertEquals((await listWorkRecords(root)).length, scenario === "replacement Epic" ? 0 : 1);
                } else {
                    args.session.setCurrentProgress(
                        createValidationProgress({
                            kind: "workflow",
                            stage: "merge",
                            cycle: 1,
                            maxCycles: 1,
                            totalCycle: 1,
                        }),
                    );
                    await buildVerifiedResult(args, root);
                    const warnings = ui.systemCalls.filter(
                        ({ level, message }) => level === "warning" && message.includes("wld wr retry"),
                    );
                    assertEquals(warnings.length, 2);
                    // Decode only literal POSIX shell tokens. The fixture never executes a shell or expands the command.
                    const argv = warnings.map(({ message }) => {
                        const command = message.match(/wld wr retry -- (.+?)\.(?: |$)/)?.[1] || "";
                        if (!/^(?:'[^']*'|\\')+$/.test(command))
                            throw new Error(`Expected a quoted command: ${message}`);
                        const name = [...command.matchAll(/'([^']*)'|(\\')/g)].map((part) => part[1] ?? "'").join("");
                        return ["retry", "--", name];
                    });
                    assertEquals(argv, [
                        ["retry", "--", planName],
                        ["retry", "--", planName],
                    ]);
                    setModelMessages([
                        fauxAssistantMessage(
                            fauxToolCall("work_record_completed", {
                                title: "Recovered Record",
                                summary: "Recorded only the original Epic.",
                            }),
                        ),
                    ]);
                    process.chdir(root);
                    await runWorkRecordsCommand(argv[0], { mnemotecaPort: index });
                    assertEquals(
                        (await listWorkRecords(root)).map((record) => record.attrs.recordId),
                        [reservedId],
                    );
                    const reopened = await runHostValidation({ projectRoot: root, planName });
                    assertEquals(reopened.kind, "verified");
                    if (reopened.kind === "verified") assertEquals(reopened.workRecord?.recordId, reservedId);
                }
                const after = await loadChild();
                assertEquals(after.revision, verified.revision);
                assertEquals(after.attrs.deliveryEvidence, verified.attrs.deliveryEvidence);
            } finally {
                hostedSession.dispose();
            }
        });
    });
}

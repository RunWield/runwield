import { deepEqual, equal, match, ok } from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { PlanFrontMatter } from "@runwield/plans";
import { projects, type ProjectStoreIdentity } from "@runwield/projects";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { openProjectPlanStore } from "@runwield/plans/store";
import { listWorkRecords, replaceWorkRecord, restoreWorkRecordDocument } from "@runwield/plans/work-record-store";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";
import { defineGitFixture, git } from "../git-test-fixture.ts";
import { create, packageFixture, read } from "../testing/plan-package-fixture.ts";
import { recordPlanEvent } from "../testing/plan-state-fixture.ts";
import { recordingFixture } from "../../../test-support/integration/workflow/testing/package-recording-fixture.ts";
import { withRetainedPlanFixture } from "../testing/retained-plan-fixture.ts";
import { createWorkRecordMnemotecaFixture } from "./test-fixtures/mnemoteca-port.ts";
import { captureScriptProcess } from "../../../scripts/script-process.ts";

interface RetainedRecordingCrash {
    acceptedRecord?: { text: string };
}

async function simulateBacklinkChange(identity: ProjectStoreIdentity, workRecord: PlanFrontMatter["workRecord"]) {
    const plan = await read(identity);
    await writeFile(
        join(plan.path, "plan.wld.json"),
        JSON.stringify({ ...plan.metadata, workflow: { ...plan.metadata.workflow, workRecord } }),
    );
}

async function setFixtureEpicStatus(identity: ProjectStoreIdentity, status: PlanFrontMatter["status"]) {
    const parent = await read(identity, "parent");
    await writeFile(
        join(parent.path, "plan.wld.json"),
        JSON.stringify({
            ...parent.metadata,
            definition: { ...parent.metadata.definition, status, epicCompletionMode: "done_enough" },
        }),
    );
}

const fixture = defineGitFixture(async (root) => {
    const directory = join(root, "docs", "plans", "archived");
    await mkdir(directory, { recursive: true });
    await writeFile(
        join(directory, "delivery.md"),
        "---\nplanId: delivered-plan\nclassification: PLANNED_CHANGE\nstatus: verified\n---\n# Delivered Plan\n\n## Work Record Requirements\n\nRetain the original evidence.\n",
    );
    await git(root, ["add", "docs/plans"]);
    await git(root, ["commit", "-m", "Retain the delivered Plan"]);
});

test("retry on the mounted personal store survives detachment and publishes a portable backlink and fresh index", async () => {
    const f = await recordingFixture();
    const remoteHome = await realpath(await mkdtemp(join(tmpdir(), "runwield-recording-remote-home-")));
    try {
        const delivery = await f.validate({ failRecorder: true });
        equal(delivery.outcome?.kind, "verified", delivery.text);
        const [reserved] = await f.recorderIds();
        ok(reserved);
        equal((await listWorkRecords(f.root)).length, 0);
        await writeFile(join(f.p.path, "context.md"), "# Live Plan edited after delivery\n");
        const seed = await restoreWorkRecordDocument(
            f.root,
            {
                kind: "work_record",
                recordId: crypto.randomUUID(),
                status: "approved",
                scope: "planned_change",
                origin: "internal",
                completionMode: "verified",
                provenance: { sourcePlans: [crypto.randomUUID()] },
                createdAt: new Date().toISOString(),
            },
            "# Prior Work\n\n## Summary\n\nOriginal index content.\n",
        );
        const index = createWorkRecordMnemotecaFixture();
        const search = (query: string) => workRecordIndex.search(f.root, query, { mnemotecaPort: index });
        equal((await search("Original index content")).records[0]?.recordId, seed.attrs.recordId);

        const mount = join(remoteHome, "plan-store");
        const personalRoot = projects.home.personalRoot(f.identity);
        await symlink(personalRoot, mount, process.platform === "win32" ? "junction" : "dir");
        const retry = async (mode: "disconnect" | "connected") => {
            const remote = await captureScriptProcess(process.execPath, {
                cwd: f.root,
                env: { HOME: remoteHome, WLD_TEST_SANDBOX_HOME: remoteHome },
                args: [
                    new URL("./test-fixtures/mounted-recording-process.ts", import.meta.url).pathname,
                    f.root,
                    mount,
                    f.identity.personalOwner.identity,
                    f.identity.projectId,
                    reserved,
                    seed.attrs.recordId,
                    mode,
                ],
            });
            equal(remote.code, 0, new TextDecoder().decode(remote.stderr));
        };
        await retry("disconnect");
        deepEqual(await listWorkRecords(f.root), [seed]);
        const failed = await checkoutPlanDocuments.open(f.root).load("one");
        equal(failed?.attrs.workRecord?.status, "failed");
        await retry("connected");

        const records = await listWorkRecords(f.root);
        equal(records.length, 2);
        const record = records.find((item) => item.attrs.recordId === reserved);
        ok(record);
        equal(record.attrs.status, "approved");
        deepEqual(record.attrs.provenance?.sourcePlans, [f.p.metadata.planId]);
        match(record.markdown, /Recorded through the shared personal store\./);
        const plan = await checkoutPlanDocuments.open(f.root).load("one");
        equal(plan?.attrs.workRecord?.recordId, reserved);
        equal(plan?.attrs.workRecord?.path, record.relativePath);
        equal(await checkoutWorkRecords.resolveBacklinkPath(f.root, plan?.attrs.workRecord), record.path);
        equal(
            await checkoutWorkRecords.resolveBacklinkPath(f.root, {
                ...plan?.attrs.workRecord!,
                path: "/old/mount.md",
            }),
            record.path,
        );
        const added = await search("Recorded through the shared personal store.");
        equal(added.bootstrapped, false);
        equal(added.records[0]?.recordId, reserved);
        equal((await search("Updated remotely")).records[0]?.recordId, seed.attrs.recordId);
        equal((await search("Original index content")).records.length, 0);
    } finally {
        await rm(remoteHome, { recursive: true, force: true });
        await f.cleanup();
    }
});

test("independently closed Plans and done-enough Epics recover failed recording without publication", async () => {
    const f = await packageFixture();
    try {
        const cases = [
            {
                name: "deliberate-closure",
                classification: "PLANNED_CHANGE",
                event: "manual_closed_without_verification",
                details: { closedWithoutVerificationReason: "The remaining work is unnecessary." },
                mode: "closed_without_verification",
            },
            {
                name: "epic",
                classification: "PROJECT",
                event: "epic_done_enough",
                details: { epicDoneEnoughSummary: "The delivered work meets the goal." },
                mode: "done_enough",
            },
        ] as const;
        for (const { name, classification, event, details, mode } of cases) {
            const plan = await create(f.identity, {
                planId: name,
                name,
                definition: {
                    classification,
                    status: "ready_for_work",
                    ...(name === "epic" ? { type: "sequence" } : {}),
                },
            });
            await recordPlanEvent({
                cwd: f.root,
                planName: name,
                event,
                currentStatus: "ready_for_work",
                details,
            });
            const reservations: string[] = [];
            const recording = openWorkRecordRecording(f.root, {
                localIndexProcess: createWorkRecordMnemotecaFixture(),
                runRecorder(task) {
                    equal(task.source.planId, plan.metadata.planId);
                    equal(task.source.completionMode, mode);
                    reservations.push(task.recordId);
                    return Promise.resolve(
                        reservations.length === 1
                            ? { kind: "failed", error: "Recorder interrupted." }
                            : { kind: "submitted", sections: { title: name, summary: "Recorded the completion." } },
                    );
                },
            });
            const failed = await recording.automatic(name);
            equal(failed.status, "failed", failed.message);
            const retry = await recording.retry(name);
            equal(retry.status, "generated", retry.message);
            deepEqual(reservations, [reservations[0], reservations[0]]);
        }
    } finally {
        await f.cleanup();
    }
});

test("an independently user-verified Plan can retry recording and keeps its original record identity", async () => {
    const f = await packageFixture();
    try {
        const store = openProjectPlanStore(f.identity.projectId, { admitted: f.identity });
        for (const initialFailure of [false, true]) {
            const planName = initialFailure ? "failed-attestation-record" : "attested-change";
            const plan = await store.create({
                planName,
                contextMarkdown: "# Accepted change\n",
                definition: { classification: "PLANNED_CHANGE" },
            });
            await recordPlanEvent({
                cwd: f.root,
                planName,
                event: "manual_user_verified",
                currentStatus: "draft",
                details: { userVerificationNote: "I verified the completed change." },
            });
            const reservations: string[] = [];
            const recording = openWorkRecordRecording(f.root, {
                localIndexProcess: createWorkRecordMnemotecaFixture(),
                runRecorder(task) {
                    equal(task.source.planId, plan.planId);
                    equal(task.source.completionMode, "user_verified");
                    equal(task.source.userVerificationNote, "I verified the completed change.");
                    reservations.push(task.recordId);
                    return Promise.resolve(
                        initialFailure && reservations.length === 1
                            ? { kind: "failed", error: "Recorder interrupted." }
                            : {
                                  kind: "submitted",
                                  sections: { title: planName, summary: "User accepted the result." },
                              },
                    );
                },
            });
            const automatic = await recording.automatic(planName);
            equal(automatic.status, initialFailure ? "failed" : "generated", automatic.message);
            if (initialFailure) {
                const retry = await recording.retry(planName);
                equal(retry.status, "generated", retry.message);
                deepEqual(reservations, [reservations[0], reservations[0]]);
            }

            const replay = await recording.retry(planName);
            ok(replay.status === "skipped" && replay.reason === "existing_backlink", replay.message);
            equal(replay.recordId, reservations[0]);
            equal(reservations.length, initialFailure ? 2 : 1);
            const matches = (await listWorkRecords(f.root)).filter(
                (record) => record.attrs.recordId === replay.recordId,
            );
            equal(matches.length, 1);
            equal(matches[0].attrs.completionMode, "user_verified");
            const current = await checkoutPlanDocuments.open(f.root).load(planName);
            equal(current?.attrs.workRecord?.recordId, matches[0].attrs.recordId);
            equal(current?.attrs.deliveryEvidence, undefined);
        }
    } finally {
        await f.cleanup();
    }
});

test("overlapping Recorder turns share one reservation and preserve the first accepted sections", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const [reviewed] = (await checkoutWorkRecords.previewBackfill(root)).eligible;
            ok(reviewed);
            const localIndexProcess = createWorkRecordMnemotecaFixture();
            const started = Promise.withResolvers<string>();
            const release = Promise.withResolvers<void>();
            const late = openWorkRecordRecording(root, {
                localIndexProcess,
                async runRecorder(task) {
                    started.resolve(task.recordId);
                    await release.promise;
                    return { kind: "submitted", sections: { title: "Late title", summary: "Late sections." } };
                },
            }).backfill(reviewed);
            try {
                const recordId = await Promise.race([
                    started.promise,
                    late.then((result) => {
                        throw new Error(`The first turn never started. ${result.message}`);
                    }),
                ]);
                let timeout: ReturnType<typeof setTimeout> | undefined;
                const deadline = new Promise<never>((_, reject) => {
                    timeout = setTimeout(
                        () => reject(new Error("The second turn could not acquire the writer.")),
                        10000,
                    );
                });
                const winner = openWorkRecordRecording(root, {
                    localIndexProcess,
                    runRecorder(task) {
                        equal(task.recordId, recordId);
                        equal(task.source.planId, reviewed.planId);
                        return Promise.resolve({
                            kind: "submitted",
                            sections: { title: "Accepted title", summary: "The first accepted sections." },
                        });
                    },
                }).backfill(reviewed);
                try {
                    const accepted = await Promise.race([winner, deadline]);
                    ok(accepted.status === "generated", accepted.message);
                    equal(accepted.recordId, recordId);
                    const [original] = await listWorkRecords(root, { createDir: false });
                    ok(original);
                    match(original.markdown, /The first accepted sections\./);
                    release.resolve();
                    const replay = await late;
                    ok(replay.status === "linked", replay.message);
                    equal(replay.recordId, accepted.recordId);
                    deepEqual(await listWorkRecords(root, { createDir: false }), [original]);
                    const plan = await checkoutPlanDocuments.open(root).archived("delivered-plan", true);
                    equal(plan?.attrs.workRecord?.recordId, accepted.recordId);
                    equal(localIndexProcess.snapshot().length, 1);
                } finally {
                    clearTimeout(timeout);
                    release.resolve();
                    await winner;
                }
            } finally {
                release.resolve();
                await late;
            }
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("retry reuses accepted sections after canonical Markdown persistence fails", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const [reviewed] = (await checkoutWorkRecords.previewBackfill(root)).eligible;
            ok(reviewed);
            const localIndexProcess = createWorkRecordMnemotecaFixture();
            const obstruction = join(root, "docs", "work-records");
            const failed = await openWorkRecordRecording(root, {
                localIndexProcess,
                async runRecorder() {
                    await writeFile(obstruction, "The record directory could not be created.");
                    return { kind: "submitted", sections: { title: "Original title", summary: "Retained sections." } };
                },
            }).backfill(reviewed);
            ok(failed.status === "failed", failed.message);
            ok(failed.recordId);
            const failure = (await checkoutPlanDocuments.open(root).archived("delivered-plan", true))?.attrs.workRecord;
            equal(failure?.status, "failed");
            const acceptedAt = failure?.lastAttemptAt;
            ok(acceptedAt);
            await rm(obstruction);
            const archive = join(root, "docs", "plans", "archived", "delivery.md");
            await writeFile(
                archive,
                (await readFile(archive, "utf8")).replace("Retain the original evidence.", "Use the edited evidence."),
            );
            await new Promise<void>((resolve) => setTimeout(resolve, 5));
            ok(Date.now() > Date.parse(acceptedAt));
            const retried = await openWorkRecordRecording(root, {
                localIndexProcess,
                runRecorder() {
                    throw new Error("The first turn already supplied the retained sections.");
                },
            }).backfill(reviewed);
            ok(retried.status === "generated", retried.message);
            equal(retried.recordId, failed.recordId);
            const [record] = await listWorkRecords(root, { createDir: false });
            equal(record.attrs.createdAt, acceptedAt);
            match(record.markdown, /Retained sections\./);
            match(record.markdown, /Retain the original evidence\./);
            equal(record.markdown.includes("Use the edited evidence."), false);
            equal(localIndexProcess.snapshot().length, 1);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("published preparation refuses a conflicting backlink and repairs a missing backlink before settlement", async () => {
    const f = await recordingFixture({ plans: false, workRecords: false });
    try {
        const stopped = await f.validate({ boundary: "before_approval" });
        equal(stopped.code, 86, stopped.text);
        await f.scope(async () => {
            const localIndexProcess = createWorkRecordMnemotecaFixture();
            const recording = openWorkRecordRecording(f.root, {
                localIndexProcess,
                runRecorder() {
                    throw new Error("The sealed preparation already contains a recording.");
                },
            });
            const [pending] = await listWorkRecords(f.root);
            equal(pending.attrs.status, "pending_verification");
            const conflictingId = crypto.randomUUID();
            await simulateBacklinkChange(f.identity, {
                status: "generated",
                recordId: conflictingId,
                path: "conflicting",
            });
            const conflict = await recording.retry("one");
            ok(conflict.status === "failed", JSON.stringify(conflict));
            match(conflict.error, /links a different record/);
            equal((await listWorkRecords(f.root))[0].attrs.status, "pending_verification");
            equal(localIndexProcess.snapshot().length, 0);
            await simulateBacklinkChange(f.identity, undefined);
            const linked = await recording.retry("one");
            equal(linked.status, "linked", JSON.stringify(linked));
            equal(
                (await checkoutPlanDocuments.open(f.root).load("one"))?.attrs.workRecord?.recordId,
                pending.attrs.recordId,
            );
            equal((await listWorkRecords(f.root))[0].attrs.status, "approved");
            equal(localIndexProcess.snapshot().length, 1);
        });
    } finally {
        await f.cleanup();
    }
});

test("retry of an already linked late recording restores its index without another turn", async () => {
    const f = await recordingFixture({ plans: false, workRecords: false });
    try {
        const delivered = await f.validate({ failRecorder: true });
        equal(delivered.code, 0, delivered.text);
        await f.scope(async () => {
            const index = createWorkRecordMnemotecaFixture();
            const first = await openWorkRecordRecording(f.root, {
                localIndexProcess: {
                    run(args, options) {
                        return args[0] === "add"
                            ? Promise.reject(new Error("Index temporarily offline"))
                            : index.run(args, options);
                    },
                },
                runRecorder: () =>
                    Promise.resolve({ kind: "submitted", sections: { title: "Late", summary: "Verified late." } }),
            }).retry("one");
            ok(first.status === "generated", JSON.stringify(first));
            match(first.indexWarning ?? "", /Index temporarily offline/);
            equal(index.snapshot().length, 0);
            const replay = await openWorkRecordRecording(f.root, {
                localIndexProcess: index,
                runRecorder() {
                    throw new Error("The late recording is already linked.");
                },
            }).retry("one");
            ok(replay.status === "linked", JSON.stringify(replay));
            equal(replay.recordId, first.recordId);
            equal(replay.indexWarning, undefined);
            equal(index.snapshot().length, 1);

            const attemptId = (await read(f.identity)).metadata.workflow?.delivery?.source.attemptId;
            ok(attemptId);
            const [approved] = await listWorkRecords(f.root);
            const preparationPath = join(
                dirname(approved.path),
                "..",
                "internal",
                "work-records",
                "preparations",
                `${attemptId}.json`,
            );
            const saved: RetainedRecordingCrash = JSON.parse(await readFile(preparationPath, "utf8"));
            ok(saved?.acceptedRecord);
            // Recreate the durable files after canonical creation and before backlink or approval.
            const occupant = await replaceWorkRecord(
                f.root,
                approved,
                saved.acceptedRecord.text.replace("Verified late.", "Unexpected occupant."),
            );
            await writeFile(preparationPath, JSON.stringify({ ...saved, record: undefined, settled: undefined }));
            await simulateBacklinkChange(f.identity, undefined);
            const recoveredIndex = createWorkRecordMnemotecaFixture();
            const recovery = openWorkRecordRecording(f.root, {
                localIndexProcess: recoveredIndex,
                runRecorder() {
                    throw new Error("Recovery must use the accepted document.");
                },
            });
            const refused = await recovery.retry("one");
            ok(refused.status === "failed", JSON.stringify(refused));
            match(refused.error, /identity belongs to a different recording/);
            equal(recoveredIndex.snapshot().length, 0);
            await replaceWorkRecord(f.root, occupant, saved.acceptedRecord.text);
            const recovered = await recovery.retry("one");
            ok(recovered.status === "linked", JSON.stringify(recovered));
            equal(recovered.recordId, first.recordId);
            equal((await listWorkRecords(f.root))[0].attrs.status, "approved");
            equal(recoveredIndex.snapshot().length, 1);
        });
    } finally {
        await f.cleanup();
    }
});

test("a selected child cannot request another Plan or use an Epic completed after its sealed delivery", async () => {
    const f = await recordingFixture({ plans: false, workRecords: false }, "child");
    try {
        await setFixtureEpicStatus(f.identity, "ready_for_work");
        const delivered = await f.validate();
        equal(delivered.code, 0, delivered.text);
        await setFixtureEpicStatus(f.identity, "verified");
        await f.scope(async () => {
            const recording = openWorkRecordRecording(f.root, {
                localIndexProcess: createWorkRecordMnemotecaFixture(),
                runRecorder() {
                    throw new Error("The sealed delivery had no terminal recording owner.");
                },
            });
            const mismatch = await recording.retry("parent");
            ok(mismatch.status === "failed", JSON.stringify(mismatch));
            match(mismatch.error, /requested Plan does not match the selected Plan/);
            const skipped = await recording.retry("one");
            ok(skipped.status === "skipped", JSON.stringify(skipped));
            equal(skipped.reason, "parent_not_terminal");
            equal((await listWorkRecords(f.root)).length, 0);
        });
    } finally {
        await f.cleanup();
    }
});

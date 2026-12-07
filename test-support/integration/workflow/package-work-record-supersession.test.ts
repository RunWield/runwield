import { recorderSubmitting } from "../../../src/shared/work-records/test-fixtures/recording.ts";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { workRecords } from "@runwield/plans/work-records";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { recordingFixture } from "./testing/package-recording-fixture.ts";
import { listWorkRecords } from "@runwield/plans/work-record-store";
import { git } from "../../../src/shared/git-test-fixture.ts";
import { filterWorkRecordsForList } from "../../../src/shared/work-records/list.ts";
import { createWorkRecordMnemotecaFixture } from "../../../src/shared/work-records/test-fixtures/mnemoteca-port.ts";
import { restoreWorkRecordDocument, findWorkRecordById } from "@runwield/plans/work-record-store";
import { recordAttrs, recordBody } from "../../../src/shared/work-records/test-fixtures/package-records.ts";
import { readWorkRecordLocations } from "@runwield/plans/work-record-store";

for (const boundary of ["locations", "supersession", "before_approval", "approval"]) {
    test(`interrupted ${boundary} never exposes a successor before all declared relationships settle`, async () => {
        const predecessors: string[] = [crypto.randomUUID(), crypto.randomUUID()];
        const f = await recordingFixture(undefined, undefined, false, predecessors);
        try {
            await f.scope(async () => {
                for (const recordId of predecessors)
                    await restoreWorkRecordDocument(f.root, recordAttrs({ recordId }), recordBody);
            });
            const stopped = await f.validate({ boundary });
            equal(stopped.code, 86, stopped.text);
            const target = await git(f.remote, ["rev-parse", "main"]);
            const [successorId] = await f.recorderIds();
            await f.scope(async () => {
                const records = await listWorkRecords(f.root);
                const predecessorRecords = records.filter((record) => predecessors.includes(record.attrs.recordId));
                const relationshipsSettled = predecessorRecords.every(
                    (record) => record.attrs.status === "superseded" && record.attrs.supersededBy === successorId,
                );
                const current = filterWorkRecordsForList(records);
                const found = await workRecordIndex.search(f.root, "outcome", {
                    mnemotecaPort: createWorkRecordMnemotecaFixture(),
                });
                equal(found.bootstrapped, true);
                if (!relationshipsSettled) {
                    equal(
                        current.some((record) => record.attrs.recordId === successorId),
                        false,
                    );
                    equal(
                        found.records.some((record) => record.recordId === successorId),
                        false,
                    );
                }
                if (current.some((record) => record.attrs.recordId === successorId)) {
                    ok(relationshipsSettled);
                    equal((await readWorkRecordLocations(successorId))?.locations.length, 1);
                }
            });
            const resumed = await f.validate();
            equal(resumed.code, 0, resumed.text);
            equal(resumed.outcome?.kind, "verified", resumed.text);
            await f.scope(async () => {
                const records = filterWorkRecordsForList(await listWorkRecords(f.root));
                equal(records.length, 1);
                equal(records[0].attrs.recordId, successorId);
                for (const id of predecessors)
                    equal((await findWorkRecordById(f.root, id))?.attrs.supersededBy, successorId);
                const found = await workRecordIndex.search(f.root, "outcome", {
                    mnemotecaPort: createWorkRecordMnemotecaFixture(),
                });
                equal(found.records.length, 1);
                equal(found.records[0].recordId, successorId);
            });
            equal(await f.turns(), 1);
            equal(await git(f.remote, ["rev-parse", "main"]), target);
        } finally {
            await f.cleanup();
        }
    });
}

test("interrupted declared supersession preserves a later explicit relationship and editor body", async () => {
    const predecessorId = crypto.randomUUID();
    const f = await recordingFixture(undefined, undefined, false, [predecessorId]);
    try {
        await f.scope(async () => {
            const { restoreWorkRecordDocument } = await import("@runwield/plans/work-record-store");
            const { recordAttrs, recordBody } =
                await import("../../../src/shared/work-records/test-fixtures/package-records.ts");
            await restoreWorkRecordDocument(f.root, recordAttrs({ recordId: predecessorId }), recordBody);
        });
        const stopped = await f.validate({ boundary: "supersession" });
        equal(stopped.code, 86, stopped.text);
        const head = await git(f.remote, ["rev-parse", "main"]);
        await f.scope(async () => {
            const { restoreWorkRecordDocument, replaceWorkRecord, findWorkRecordById } =
                await import("@runwield/plans/work-record-store");
            const { recordAttrs, recordBody } =
                await import("../../../src/shared/work-records/test-fixtures/package-records.ts");
            const later = await restoreWorkRecordDocument(f.root, recordAttrs(), recordBody);
            const predecessor = await findWorkRecordById(f.root, predecessorId);
            ok(predecessor);
            await replaceWorkRecord(
                f.root,
                predecessor,
                workRecords.documents.format(
                    { ...predecessor.attrs, supersededBy: later.attrs.recordId },
                    predecessor.body + "\nLater editor note.\n",
                ),
            );

            const { createWorkRecordMnemotecaFixture } =
                await import("../../../src/shared/work-records/test-fixtures/mnemoteca-port.ts");
            const result = await openWorkRecordRecording(f.root, {
                localIndexProcess: createWorkRecordMnemotecaFixture(),
                runRecorder: recorderSubmitting(() =>
                    Promise.reject(new Error("Settlement must reuse accepted output")),
                ),
            }).retry("one");
            equal(result.status, "linked", JSON.stringify(result));
            const preserved = await findWorkRecordById(f.root, predecessorId);
            equal(preserved?.attrs.supersededBy, later.attrs.recordId);
            ok(preserved?.body.includes("Later editor note."));
            equal((await listWorkRecords(f.root)).length, 3);
        });
        equal(await git(f.remote, ["rev-parse", "main"]), head);
        equal(await f.turns(), 1);
    } finally {
        await f.cleanup();
    }
});

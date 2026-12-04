import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { workRecords } from "@runwield/plans/work-records";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { recordingFixture } from "./testing/package-recording-fixture.ts";
import { read } from "../testing/plan-package-fixture.ts";
import { readPlanPackagePublication } from "@runwield/plans/package-storage";
import { listWorkRecords } from "@runwield/plans/work-record-store";
import { withWorkRecordOwner } from "@runwield/plans/work-record-files";
import { git } from "../git-test-fixture.ts";

test("a failed Recorder leaves no copy and backfill after cleanup uses retained source without Git changes", async () => {
    const f = await recordingFixture();
    try {
        const result = await f.validate({ failRecorder: true });
        equal(result.code, 0, result.text);
        equal(result.outcome?.kind, "verified", result.text);
        const receipt = (await read(f.identity)).metadata.workflow!.delivery!;
        const manifest = await readPlanPackagePublication(f.identity, receipt.source);
        equal(manifest.preparedRecord, undefined);
        equal(manifest.copies.length, 0);
        const head = await git(f.remote, ["rev-parse", "main"]);
        await fs.writeFile(join(f.p.path, "context.md"), "# New live Plan\n");
        await f.scope(async () => {
            const { runWorkRecordBackfill } = await import("../work-records/generation.ts");
            const { createWorkRecordMnemotecaFixture } =
                await import("../work-records/test-fixtures/mnemoteca-port.ts");
            const backfill = await runWorkRecordBackfill(f.root, {
                mnemotecaPort: createWorkRecordMnemotecaFixture(),
                runRecorderStep: (prompt) => {
                    ok(prompt.includes("Prose — 世界"));
                    return Promise.resolve({ title: "Late outcome", summary: "Retained delivery." });
                },
            });
            equal(backfill.outcomes.length, 1);
            equal(backfill.outcomes[0].status, "generated", JSON.stringify(backfill.outcomes));
            equal((await listWorkRecords(f.root))[0].attrs.status, "approved");
        });
        equal(await git(f.remote, ["rev-parse", "main"]), head);
    } finally {
        await f.cleanup();
    }
});

test("pending records require proof and no-copy recovery survives execution cleanup and later edits", async () => {
    const f = await recordingFixture({ plans: false, workRecords: false });
    try {
        const pending = await f.validate({ boundary: "pending" });
        equal(pending.code, 86, pending.text);
        await withWorkRecordOwner(f.root, f.identity, async () => {
            const records = await listWorkRecords(f.root);
            equal(records.length, 1);
            equal(records[0].attrs.status, "pending_verification");
            const { createWorkRecordMnemotecaFixture } =
                await import("../work-records/test-fixtures/mnemoteca-port.ts");
            equal(
                (
                    await workRecordIndex.search(f.root, "Recorded", {
                        mnemotecaPort: createWorkRecordMnemotecaFixture(),
                    })
                ).records.length,
                0,
            );
        });
        const stopped = await f.validate({ boundary: "approval" });
        equal(stopped.code, 86, stopped.text);
        const head = await git(f.remote, ["rev-parse", "main"]);
        await git(f.root, ["worktree", "remove", "--force", f.workflow.executionCwd!]);
        await f.scope(async () => {
            const { replaceWorkRecord } = await import("@runwield/plans/work-record-store");
            const record = (await listWorkRecords(f.root))[0];
            await replaceWorkRecord(
                f.root,
                record,
                workRecords.documents.format(
                    { ...record.attrs, archivedAt: "2026-11-03" },
                    record.body + "\nEditor note.\n",
                ),
            );
            const { recordPlanEvent } = await import("../testing/plan-state-fixture.ts");
            await recordPlanEvent({
                cwd: f.root,
                planName: "one",
                event: "review_reopened",
                currentStatus: "verified",
            });
        });
        // Explicit recording retry follows the retained receipt even though the Plan was reopened.
        await f.scope(async () => {
            const { retryWorkRecordForPlan } = await import("../work-records/auto-generation.ts");
            const { createWorkRecordMnemotecaFixture } =
                await import("../work-records/test-fixtures/mnemoteca-port.ts");
            const result = await retryWorkRecordForPlan({
                cwd: f.root,
                planName: "one",
                mnemotecaPort: createWorkRecordMnemotecaFixture(),
                runRecorderStep: () => Promise.reject(new Error("Accepted Recorder output must be reused")),
            });
            equal(result.status, "linked", JSON.stringify(result));
            const record = (await listWorkRecords(f.root))[0];
            equal(record.attrs.archivedAt, "2026-11-03");
            ok(record.body.includes("Editor note."));
        });
        equal((await read(f.identity)).metadata.definition.status, "draft");
        equal(await git(f.remote, ["rev-parse", "main"]), head);
    } finally {
        await f.cleanup();
    }
});

test("pending retry refuses lost target proof and damaged retained input, then recovers from restored evidence", async () => {
    const f = await recordingFixture({ plans: false, workRecords: false });
    try {
        const original = await git(f.remote, ["rev-parse", "main"]);
        const stopped = await f.validate({ boundary: "before_approval" });
        equal(stopped.code, 86, stopped.text);
        const delivered = await git(f.remote, ["rev-parse", "main"]);
        await f.scope(async () => {
            const { retryWorkRecordForPlan } = await import("../work-records/auto-generation.ts");
            const { createWorkRecordMnemotecaFixture } =
                await import("../work-records/test-fixtures/mnemoteca-port.ts");
            const args = {
                cwd: f.root,
                planName: "one",
                mnemotecaPort: createWorkRecordMnemotecaFixture(),
                runRecorderStep: () => Promise.reject(new Error("Accepted output must be reused")),
            };
            equal((await listWorkRecords(f.root))[0].attrs.status, "pending_verification");
            await git(f.remote, ["update-ref", "refs/heads/main", original]);
            const refused = await retryWorkRecordForPlan(args);
            equal(refused.status, "failed", JSON.stringify(refused));
            equal((await listWorkRecords(f.root))[0].attrs.status, "pending_verification");
            await git(f.remote, ["update-ref", "refs/heads/main", delivered]);
            const source = await checkoutWorkRecords.preparePublishedSource(f.root, "one");
            ok(source);
            const bytes = await fs.readFile(source.path);
            await fs.writeFile(source.path, "damaged retained input");
            equal((await retryWorkRecordForPlan(args)).status, "failed");
            equal((await listWorkRecords(f.root))[0].attrs.status, "pending_verification");
            await fs.writeFile(source.path, bytes);
            const recovered = await retryWorkRecordForPlan(args);
            equal(recovered.status, "linked", JSON.stringify(recovered));
            const records = await listWorkRecords(f.root);
            equal(records.length, 1);
            equal(records[0].attrs.status, "approved");
            equal(recovered.path, records[0].path);
        });
        equal(await git(f.remote, ["rev-parse", "main"]), delivered);
        equal(await f.turns(), 1);
    } finally {
        await f.cleanup();
    }
});

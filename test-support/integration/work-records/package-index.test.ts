import { inspectWorkRecordIndex } from "@runwield/plans/testing/work-record-index";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { workRecords } from "@runwield/plans/work-records";
import { projects } from "@runwield/projects";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { packageFixture } from "../plans/testing/plan-package-fixture.ts";
import { withWorkRecordOwner } from "@runwield/plans/work-record-files";
import { restoreWorkRecordDocument, replaceWorkRecord } from "@runwield/plans/work-record-store";
import { recordAttrs, recordBody } from "./test-fixtures/package-records.ts";
import { createWorkRecordMnemotecaFixture } from "./test-fixtures/mnemoteca-port.ts";

test("index rebuild and stale candidates hydrate canonical status and absolute paths after a Project move", async () => {
    const f = await packageFixture();
    const moved = `${f.root}-renamed`;
    try {
        const port = createWorkRecordMnemotecaFixture();
        const options = { mnemotecaPort: port };
        let collection = "";
        let recordId = "";
        await withWorkRecordOwner(f.root, f.identity, async () => {
            const record = await restoreWorkRecordDocument(f.root, recordAttrs(), recordBody);
            recordId = record.attrs.recordId;
            collection = await inspectWorkRecordIndex.collectionName(f.root);
            await workRecordIndex.rebuild(f.root, options);
            const found = await workRecordIndex.search(f.root, "Canonical", options);
            equal(found.records[0].path, record.path);
            await replaceWorkRecord(
                f.root,
                record,
                workRecords.documents.format({ ...record.attrs, archivedAt: "2026-11-02" }, record.body),
            );
            equal((await workRecordIndex.search(f.root, "Canonical", options)).records.length, 0);
        });
        await fs.rename(f.root, moved);
        const admitted = await projects.checkout.admit(moved);
        ok(admitted.kind === "existing");
        await withWorkRecordOwner(moved, admitted.identity, async () => {
            equal(await inspectWorkRecordIndex.collectionName(moved), collection);
            const fresh = { mnemotecaPort: createWorkRecordMnemotecaFixture() };
            const rebuilt = await workRecordIndex.rebuild(moved, fresh);
            equal(rebuilt.added, 1);
            equal(rebuilt.failed, 0);
            const result = await workRecordIndex.search(moved, "Canonical", { ...fresh, accessMode: "all" });
            equal(result.bootstrapped, false);
            equal(result.records[0].recordId, recordId);
            ok(result.records[0].notices.length);
            ok(!result.records[0].path.startsWith(join(moved, "docs")));
        });
    } finally {
        await fs.rm(moved, { recursive: true, force: true });
        await f.cleanup();
    }
});

test("accepted linked clones share record identity while unrelated Projects stay isolated", async () => {
    const f = await packageFixture();
    const clone = `${f.root}-clone`;
    const unrelated = await packageFixture();
    try {
        const { git } = await import("../../git-test-fixture.ts");
        await git(f.root, ["remote", "add", "origin", "https://example.test/shared/project.git"]);
        await projects.checkout.admit(f.root);
        await git(f.root, ["clone", f.root, clone]);
        await git(clone, ["remote", "set-url", "origin", "https://example.test/shared/project.git"]);
        const pending = await projects.checkout.admit(clone);
        ok(pending.kind === "pending");
        const admitted = await projects.checkout.admit(clone, {
            choice: { kind: "link", candidates: pending.candidates, projectId: f.identity.projectId },
        });
        ok(admitted.kind === "existing");
        let recordId = "";
        let collection = "";
        await withWorkRecordOwner(f.root, f.identity, async () => {
            recordId = (await restoreWorkRecordDocument(f.root, recordAttrs(), recordBody)).attrs.recordId;
            collection = await inspectWorkRecordIndex.collectionName(f.root);
        });
        await withWorkRecordOwner(clone, admitted.identity, async () => {
            equal(await inspectWorkRecordIndex.collectionName(clone), collection);
            const { findWorkRecordById } = await import("@runwield/plans/work-record-store");
            equal((await findWorkRecordById(clone, recordId))?.attrs.recordId, recordId);
            await git(clone, ["remote", "set-url", "origin", "https://example.test/changed.git"]);
            equal(await inspectWorkRecordIndex.collectionName(clone), collection);
        });
        await withWorkRecordOwner(unrelated.root, unrelated.identity, async () => {
            ok((await inspectWorkRecordIndex.collectionName(unrelated.root)) !== collection);
            const { findWorkRecordById } = await import("@runwield/plans/work-record-store");
            equal(await findWorkRecordById(unrelated.root, recordId), null);
        });
    } finally {
        await fs.rm(clone, { recursive: true, force: true });
        await unrelated.cleanup();
        await f.cleanup();
    }
});

test("direct index sync skips pending Work Records before calling Mnemoteca", async () => {
    const f = await packageFixture();
    try {
        const index = createWorkRecordMnemotecaFixture();
        const record = await restoreWorkRecordDocument(
            f.root,
            { ...recordAttrs(), status: "pending_verification" },
            recordBody,
        );
        deepEqual(await workRecordIndex.sync(f.root, record, { mnemotecaPort: index }), {
            action: "skipped",
            recordId: record.attrs.recordId,
        });
        deepEqual(index.commands(), []);
        deepEqual(index.snapshot(), []);
    } finally {
        await f.cleanup();
    }
});

test("bootstrap and populated index refresh hide pending verification until approval, even with all statuses", async () => {
    const f = await packageFixture();
    try {
        const index = createWorkRecordMnemotecaFixture();
        const options = { mnemotecaPort: index, accessMode: "all" } as const;
        const approved = await restoreWorkRecordDocument(f.root, recordAttrs(), recordBody);
        await workRecordIndex.sync(f.root, approved, options);
        const pending = await restoreWorkRecordDocument(
            f.root,
            { ...recordAttrs(), status: "pending_verification" },
            "# Pending result\n\n## Summary\n\nAwaited validation.\n",
        );
        const hidden = await workRecordIndex.search(f.root, "Awaited validation", options);
        equal(hidden.bootstrapped, false);
        equal(hidden.records.length, 0);
        equal(index.snapshot().length, 1);
        const freshIndex = createWorkRecordMnemotecaFixture();
        const bootstrapped = await workRecordIndex.search(f.root, "Awaited validation", {
            ...options,
            mnemotecaPort: freshIndex,
        });
        equal(bootstrapped.bootstrapped, true);
        equal(bootstrapped.records.length, 0);
        equal(freshIndex.snapshot().length, 1);
        equal((await workRecordIndex.read(f.root, pending.attrs.recordId)).status, "pending_verification");

        await replaceWorkRecord(
            f.root,
            pending,
            workRecords.documents.format({ ...pending.attrs, status: "approved" }, pending.body),
        );
        const visible = await workRecordIndex.search(f.root, "Awaited validation", options);
        equal(visible.bootstrapped, false);
        equal(visible.records[0]?.recordId, pending.attrs.recordId);
        equal(index.snapshot().length, 2);
    } finally {
        await f.cleanup();
    }
});

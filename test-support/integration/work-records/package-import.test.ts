import { projects } from "@runwield/projects";
import { workRecords } from "@runwield/plans/work-records";
import { test } from "node:test";
import { deepEqual, equal, notEqual, rejects, ok } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { git } from "../../git-test-fixture.ts";
import { packageFixture } from "../plans/testing/plan-package-fixture.ts";
import { withWorkRecordOwner, workRecordOwnerLayout } from "@runwield/plans/work-record-files";
import { readWorkRecordLocations } from "@runwield/plans/work-record-store";
import { checkoutWorkRecords } from "@runwield/plans/checkout-work-records";
import { listWorkRecords } from "@runwield/plans/work-record-store";
import { recordAttrs, recordBody } from "./test-fixtures/package-records.ts";
import { createWorkRecordMnemotecaFixture } from "./test-fixtures/mnemoteca-port.ts";
import { runWorkRecordsCommand } from "../../../apps/cli/cmd/wr/index.ts";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";
import { getCwd } from "@runwield/resources/home";

test("explicit command directory import preserves exact status bytes and repeat identity", async () => {
    await withProcessGlobalTestLock(async () => {
        const f = await packageFixture();
        const before = getCwd();
        try {
            process.chdir(f.root);
            const source = join(f.root, "imports");
            await fs.mkdir(source);
            const markdown = ["approved", "draft", "pending_verification", "superseded"].map((status) =>
                workRecords.documents.format(
                    recordAttrs({
                        status: status as "approved" | "draft" | "pending_verification" | "superseded",
                        ...(status === "superseded" ? { supersededBy: crypto.randomUUID() } : {}),
                    }),
                    recordBody,
                ),
            );
            markdown.push(workRecords.documents.format(recordAttrs({ archivedAt: "2026-11-02" }), recordBody));
            for (const [index, text] of markdown.entries()) await fs.writeFile(join(source, `${index}.md`), text);
            await withWorkRecordOwner(f.root, f.identity, async () => {
                const port = createWorkRecordMnemotecaFixture();
                await runWorkRecordsCommand(["import", source], { mnemotecaPort: port });
                await runWorkRecordsCommand(["import", source], { mnemotecaPort: port });
                equal(port.snapshot().length, 4);
                ok(port.snapshot().every((item) => !item.tags.includes("status:pending_verification")));
                const records = await listWorkRecords(f.root);
                equal(records.length, 5);
                for (const record of records) {
                    ok(markdown.includes(record.markdown));
                    const evidence = await readWorkRecordLocations(record.attrs.recordId);
                    equal(evidence?.locations.length, 1);
                    equal(evidence?.locations[0].repositoryId, f.identity.repositoryId);
                    equal(await fs.readFile(evidence!.locations[0].sourcePath, "utf8"), record.markdown);
                }
            });
        } finally {
            process.chdir(before);
            await f.cleanup();
        }
    });
});

test("imports preserve canonical bytes through conflicts, collisions and metadata interruption", async () => {
    const f = await packageFixture();
    const external = await fs.mkdtemp(join(f.root, "../external-import-"));
    try {
        await withWorkRecordOwner(f.root, f.identity, async () => {
            const port = createWorkRecordMnemotecaFixture();
            const path = join(external, "record.md");
            const attrs = recordAttrs();
            const text = workRecords.documents.format(attrs, recordBody);
            await fs.writeFile(path, text);
            const [first] = await checkoutWorkRecords.import(f.root, path, port);
            const ledger = join(workRecordOwnerLayout()!.internal, "locations", `${attrs.recordId}.json`);
            await fs.unlink(ledger); // Same state as interruption after canonical publication.
            await checkoutWorkRecords.import(f.root, path, port);
            equal((await listWorkRecords(f.root)).length, 1);
            equal((await readWorkRecordLocations(attrs.recordId))!.locations[0].repositoryPath, undefined);
            await fs.writeFile(path, workRecords.documents.format(attrs, recordBody + "Editor change\n"));
            await rejects(() => checkoutWorkRecords.import(f.root, path, port), /Conflicting content/);
            equal(await fs.readFile(first.path, "utf8"), text);
            await fs.writeFile(path, workRecords.documents.format(recordAttrs(), recordBody));
            await checkoutWorkRecords.import(f.root, path, port);
            equal((await listWorkRecords(f.root)).length, 2);
            await fs.writeFile(path, "malformed");
            await rejects(() => checkoutWorkRecords.import(f.root, path, port), /record.md/);
            const link = join(external, "link.md");
            await fs.symlink(first.path, link);
            await rejects(() => checkoutWorkRecords.import(f.root, link, port), /Symbolic link/);
            equal(await fs.readFile(first.path, "utf8"), text);
        });
    } finally {
        await fs.rm(external, { recursive: true, force: true });
        await f.cleanup();
    }
});

test("checkout import admits its owner and keeps committed files through index and source errors", async () => {
    const f = await packageFixture();
    try {
        const selection = "imports";
        const directory = join(f.root, selection);
        const first = recordAttrs();
        const second = recordAttrs();
        const third = recordAttrs();
        const fourth = recordAttrs();
        const firstMarkdown = workRecords.documents.format(first, recordBody);
        const secondMarkdown = workRecords.documents.format(second, recordBody + "\nRésumé details.\n");
        const original = Buffer.from(
            secondMarkdown.replace(/^---\n([^\n]+)\n([^\n]+)\n/, "---\n# Imported metadata\n$2\n$1\n"),
        );
        notEqual(original.toString("utf8"), secondMarkdown);
        const retryPath = join(selection, "01.md");
        await fs.mkdir(directory);
        await fs.writeFile(join(directory, "03.md"), workRecords.documents.format(fourth, recordBody));
        await fs.writeFile(join(f.root, retryPath), original);
        await fs.writeFile(join(directory, "02.md"), "malformed");
        await fs.writeFile(join(directory, "00.md"), firstMarkdown);
        const unavailable = {
            run: () => Promise.reject(new Error("Index unavailable")),
        };
        const [result] = await checkoutWorkRecords.import(f.root, retryPath, unavailable);
        equal(result.recordId, second.recordId);
        ok(result.indexWarning?.includes("Index unavailable"));
        deepEqual(await fs.readFile(result.path), original);
        await withWorkRecordOwner(f.root, f.identity, async () => {
            const evidence = await readWorkRecordLocations(second.recordId);
            equal(evidence?.locations[0].sourcePath, join(f.root, retryPath));
        });

        const port = createWorkRecordMnemotecaFixture();
        await rejects(checkoutWorkRecords.import(f.root, selection, port), /02.md/);
        const records = await listWorkRecords(f.root);
        equal(records.length, 2);
        ok(records.every((record) => record.attrs.recordId !== fourth.recordId));
        const partial = records.find((record) => record.attrs.recordId === first.recordId);
        ok(partial);
        equal(await fs.readFile(partial.path, "utf8"), firstMarkdown);
        await withWorkRecordOwner(f.root, f.identity, async () => {
            const evidence = await readWorkRecordLocations(first.recordId);
            equal(evidence?.locations[0].repositoryPath, "imports/00.md");
            equal(await readWorkRecordLocations(fourth.recordId), null);
        });
        equal(port.snapshot().length, 2);

        await fs.writeFile(join(directory, "02.md"), workRecords.documents.format(third, recordBody));
        const retried = await checkoutWorkRecords.import(f.root, selection, port);
        deepEqual(
            retried.map((item) => item.recordId),
            [first.recordId, second.recordId, third.recordId, fourth.recordId],
        );
        equal(retried[1].path, result.path);
        deepEqual(await fs.readFile(retried[1].path), original);
        ok(retried.every((item) => !item.indexWarning));
        equal(port.snapshot().length, 4);
    } finally {
        await f.cleanup();
    }
});

test("import binds repository-relative provenance to the selected worktree", async () => {
    const f = await packageFixture();
    const linked = `${f.root}-import-worktree`;
    try {
        await git(f.root, ["worktree", "add", "--detach", linked]);
        const admitted = await projects.checkout.admit(linked);
        ok(admitted.kind === "existing");
        equal(admitted.identity.repositoryId, f.identity.repositoryId);
        notEqual(admitted.identity.checkoutId, f.identity.checkoutId);
        const attrs = recordAttrs();
        const path = join(linked, "sources", "record.md");
        await fs.mkdir(join(linked, "sources"));
        await fs.writeFile(path, workRecords.documents.format(attrs, recordBody));
        const port = createWorkRecordMnemotecaFixture();
        await withWorkRecordOwner(f.root, f.identity, async () => {
            await rejects(
                checkoutWorkRecords.import(linked, "sources/record.md", port),
                /must use the admitted checkout/,
            );
            equal((await listWorkRecords(f.root, { createDir: false })).length, 0);
            equal(await readWorkRecordLocations(attrs.recordId), null);
        });
        equal(port.commands().length, 0);

        const [imported] = await checkoutWorkRecords.import(linked, "sources/record.md", port);
        equal(imported.recordId, attrs.recordId);
        await withWorkRecordOwner(linked, admitted.identity, async () => {
            const evidence = await readWorkRecordLocations(imported.recordId);
            equal(evidence?.locations[0].repositoryId, admitted.identity.repositoryId);
            equal(evidence?.locations[0].repositoryPath, "sources/record.md");
            equal(evidence?.locations[0].sourcePath, path);
        });
    } finally {
        await fs.rm(linked, { recursive: true, force: true });
        await f.cleanup();
    }
});

test("import rejects a home registration without a checkout before writing a record", async () => {
    const f = await packageFixture();
    try {
        const attrs = recordAttrs();
        const file = "source.md";
        await fs.writeFile(join(f.root, file), workRecords.documents.format(attrs, recordBody));
        const owner = projects.home.inspect(f.identity.projectId, f.identity.repositoryId);
        const port = createWorkRecordMnemotecaFixture();
        const importWithHomeOwner = () =>
            projects.home.withOwner(owner, () =>
                rejects(checkoutWorkRecords.import(f.root, file, port), /belongs to the execution host/),
            );
        await importWithHomeOwner();
        await withWorkRecordOwner(f.root, f.identity, async () => {
            await importWithHomeOwner();
            equal((await listWorkRecords(f.root, { createDir: false })).length, 0);
            equal(await readWorkRecordLocations(attrs.recordId), null);
        });
        equal(port.commands().length, 0);
    } finally {
        await f.cleanup();
    }
});

test("a fresh process resumes import after canonical publication and before location settlement", async () => {
    const f = await packageFixture();
    try {
        const path = join(f.root, "import.md");
        const attrs = recordAttrs({ status: "pending_verification" });
        const text = workRecords.documents.format(attrs, recordBody);
        await fs.writeFile(path, text);
        const { captureForegroundProcess } = await import("@runwield/resources/process");
        const invoke = (interrupt = false) =>
            captureForegroundProcess(process.execPath, {
                cwd: f.root,
                args: [
                    new URL("./test-fixtures/package-record-process.ts", import.meta.url).pathname,
                    JSON.stringify({ identity: f.identity, path, interrupt }),
                ],
            });
        equal((await invoke(true)).code, 86);
        const resumed = await invoke();
        equal(resumed.code, 0, new TextDecoder().decode(resumed.stderr));
        await withWorkRecordOwner(f.root, f.identity, async () => {
            const records = await listWorkRecords(f.root);
            equal(records.length, 1);
            equal(records[0].markdown, text);
            equal((await readWorkRecordLocations(attrs.recordId))?.locations.length, 1);
        });
        equal(await fs.readFile(path, "utf8"), text);
    } finally {
        await f.cleanup();
    }
});

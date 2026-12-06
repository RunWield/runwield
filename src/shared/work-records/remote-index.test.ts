import { workRecordIndex } from "@runwield/plans/work-record-index";
import { mkdtemp, readFile, rename, mkdir, rm, stat } from "node:fs/promises";
import process from "node:process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ok as assert, rejects } from "node:assert/strict";
import { assertEquals } from "../../testing/assertions.ts";
import { defineCommittedGitFixture } from "../git-test-fixture.ts";
import { configureRemotePersonalResources } from "../../../apps/cli/cmd/remote/personal-resources.ts";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { restoreWorkRecordDocument } from "@runwield/plans/work-record-store";
import { createWorkRecordMnemotecaFixture } from "./test-fixtures/mnemoteca-port.ts";
import {
    SYSTEM_WORK_RECORD_MNEMOTECA_PORT,
    type WorkRecordMnemotecaCommandOptions,
} from "@runwield/plans/work-record-mnemoteca";
import { withProcessGlobalTestLock } from "../../testing/process-global-lock.ts";
import { installMemoryProcessFixture } from "../../../apps/cli/cmd/remote/testing/memory-process-fixture.ts";
import { withRetainedPlanFixture } from "../testing/retained-plan-fixture.ts";

const fixture = defineCommittedGitFixture();

test("retained remote Work Record rebuild, search, and sync use only the project-internal database", () =>
    withProcessGlobalTestLock(async () => {
        const root = await fixture.checkout();
        const mount = await mkdtemp(join(tmpdir(), "remote-work-record-index-"));
        const path = process.env["PATH"] || "";
        const personalDatabase = process.env["MNEMOTECA_DB_PATH"];
        const calls: WorkRecordMnemotecaCommandOptions[] = [];
        const external = createWorkRecordMnemotecaFixture();
        const port = {
            run: (args: string[], options: WorkRecordMnemotecaCommandOptions) => {
                calls.push(options);
                return external.run(args, options);
            },
        };
        try {
            configureRemotePersonalResources({
                globalRoot: mount,
                personalOwner: { kind: "managed-remote", identity: "test-laptop" },
            });
            await withRetainedPlanFixture(root, async () => {
                const record = await restoreWorkRecordDocument(
                    root,
                    {
                        kind: "work_record",
                        recordId: crypto.randomUUID(),
                        status: "approved",
                        scope: "planned_change",
                        origin: "internal",
                        provenance: { sourcePlans: [crypto.randomUUID()] },
                        completionMode: "verified",
                        createdAt: "2026-10-01T00:00:00Z",
                    },
                    "# Remote Work\n\n## Summary\n\nDurable knowledge.\n",
                );
                const rebuild = await workRecordIndex.rebuild(root, { mnemotecaPort: port });
                assertEquals(rebuild.added, 1);
                const search = await workRecordIndex.search(root, "knowledge", { mnemotecaPort: port });
                assertEquals(
                    search.records.map((hit) => hit.recordId),
                    [record.attrs.recordId],
                );
                await workRecordIndex.sync(root, record, { mnemotecaPort: port });
                const database = resolveProjectRuntimeLayout(root).primary.workRecordIndexDatabasePath;
                assert(calls.length > 0);
                for (const call of calls) assertEquals(call, { cwd: root, env: { MNEMOTECA_DB_PATH: database } });
                assert((await stat(dirname(database))).isDirectory());
                assertEquals(process.env["MNEMOTECA_DB_PATH"], personalDatabase);
                const bin = await installMemoryProcessFixture(mount);
                process.env["PATH"] = `${bin}:${path}`;
                await workRecordIndex.sync(root, record, { mnemotecaPort: SYSTEM_WORK_RECORD_MNEMOTECA_PORT });
                assert((await stat(database)).isFile());
                assert((await readFile(database, "utf8")).includes(record.summary));
                if (personalDatabase) {
                    try {
                        assertEquals((await readFile(personalDatabase, "utf8")).includes(record.summary), false);
                    } catch (error) {
                        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
                    }
                }
            });
            const retainedCallCount = calls.length;
            await rename(mount, mount + ".detached");
            await mkdir(mount);
            await rejects(workRecordIndex.rebuild(root, { mnemotecaPort: port }), /changed identity/i);
            await rejects(workRecordIndex.search(root, "knowledge", { mnemotecaPort: port }), /changed identity/i);
            assertEquals(calls.length, retainedCallCount);
        } finally {
            process.env["PATH"] = path;
            await rm(root, { recursive: true });
            await rm(mount, { recursive: true });
            await rm(mount + ".detached", { recursive: true, force: true });
        }
    }));

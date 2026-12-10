import { deepEqual, equal, match, ok, rejects } from "node:assert/strict";
import { lstat, mkdir, readdir, rename, rmdir } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { projects } from "@runwield/projects";
import { configureRemotePersonalResources } from "@runwield/resources/personal";
import { getHomeDir } from "@runwield/resources/home";
import { openWorkRecordRecording } from "@runwield/workflow/work-record-recording";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { findWorkRecordById, replaceWorkRecord } from "@runwield/plans/work-record-store";
import { createWorkRecordMnemotecaFixture } from "./mnemoteca-port.ts";

async function main() {
    const [checkout, mount, owner, projectId, reserved, seedId, mode] = process.argv.slice(2);
    configureRemotePersonalResources({
        globalRoot: mount,
        personalOwner: { kind: "managed-remote", identity: owner },
    });
    const inspected = projects.checkout.inspect(checkout);
    ok(inspected.kind === "existing", JSON.stringify(inspected));
    equal(inspected.identity.projectId, projectId);
    equal(inspected.identity.executionAccountHome, getHomeDir());
    const personalRoot = projects.home.personalRoot(inspected.identity);
    const index = createWorkRecordMnemotecaFixture();
    const databaseRoot = join(getHomeDir(), ".wld", "projects", projectId);
    const disconnectedMount = mount + ".disconnected";
    if (mode === "connected") {
        const indexed = await workRecordIndex.search(checkout, "Original index content", { mnemotecaPort: index });
        equal(indexed.records[0]?.recordId, seedId);
    }
    let recorderTurns = 0;
    const result = await openWorkRecordRecording(checkout, {
        localIndexProcess: {
            run(args, options) {
                ok(options.env?.MNEMOTECA_DB_PATH?.startsWith(databaseRoot));
                return index.run(args, options);
            },
        },
        async runRecorder(task) {
            recorderTurns += 1;
            equal(task.recordId, reserved);
            equal(task.cwd, checkout);
            match(task.prompt, /Prose — 世界/);
            ok(!task.prompt.includes("Live Plan edited after delivery"));
            const source = relative(personalRoot, task.source.path);
            ok(source && !isAbsolute(source) && !source.startsWith(".."));
            if (mode === "disconnect") {
                await rename(mount, disconnectedMount);
                await mkdir(mount);
            }
            return {
                kind: "submitted",
                sections: { title: "Mounted recording", summary: "Recorded through the shared personal store." },
            };
        },
    }).retry("one");
    equal(recorderTurns, 1);
    if (mode === "disconnect") {
        ok(result.status === "failed", result.message);
        equal(result.recordId, reserved);
        match(result.error, /cannot be read from the laptop mount/i);
        deepEqual(await readdir(mount), []);
        await rejects(lstat(join(databaseRoot, "work-records")), { code: "ENOENT" });
        equal(index.snapshot().length, 0);
        await rmdir(mount);
        await rename(disconnectedMount, mount);
        return;
    }
    ok(result.status === "generated", result.message);
    equal(result.recordId, reserved);
    equal(result.indexWarning, undefined);
    equal(index.snapshot().length, 2);
    const seed = await findWorkRecordById(checkout, seedId);
    ok(seed);
    await replaceWorkRecord(checkout, seed, seed.markdown.replace("Original index content.", "Updated remotely."));
}

await main();

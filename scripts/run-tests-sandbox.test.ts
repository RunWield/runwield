import { test } from "node:test";
import { deepStrictEqual, equal, rejects } from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import process from "node:process";
import { createSandboxEnv } from "./run-tests.ts";
import { withProcessGlobalTestLock } from "../test-support/process-global-lock.ts";

// CI sets MNEMOTECA_FTS_ONLY, so each case sets its own value instead of inheriting the runner's.
const cases = [
    { name: "ML dependencies installed", installed: true, ftsOnly: false },
    { name: "ML dependencies absent", installed: false, ftsOnly: false },
    { name: "FTS-only mode with ML dependencies installed", installed: true, ftsOnly: true },
];

for (const { name: caseName, installed, ftsOnly } of cases) {
    test(`sandbox preserves database isolation with ${caseName}`, async () => {
        await withProcessGlobalTestLock(async () => {
            const root = await mkdtemp(join(tmpdir(), "runner-sandbox-"));
            const previousHome = process.env.HOME;
            const previousFtsOnly = process.env.MNEMOTECA_FTS_ONLY;
            try {
                const sourceHome = join(root, "source");
                const source = join(sourceHome, ".local/share/mnemoteca");
                await mkdir(source, { recursive: true });
                await writeFile(join(source, "mnemoteca.db"), "private database");
                if (installed) {
                    for (const name of ["lib", "models"]) {
                        await mkdir(join(source, name));
                        await writeFile(join(source, name, "dependency"), name);
                    }
                }
                process.env.HOME = sourceHome;
                if (ftsOnly) process.env.MNEMOTECA_FTS_ONLY = "1";
                else delete process.env.MNEMOTECA_FTS_ONLY;
                const env = await createSandboxEnv(join(root, "sandboxes"), "one");
                const runtime = join(env.HOME, ".local/share/mnemoteca");
                if (ftsOnly) {
                    await rejects(stat(runtime), { code: "ENOENT" });
                } else {
                    deepStrictEqual((await readdir(runtime)).sort(), installed ? ["lib", "models"] : []);
                }
                if (installed && !ftsOnly) {
                    for (const name of ["lib", "models"]) {
                        equal(await realpath(join(runtime, name)), await realpath(join(source, name)));
                        equal(await readFile(join(runtime, name, "dependency"), "utf8"), name);
                    }
                }
                equal(env.MNEMOTECA_DB_PATH, join(env.HOME, "mnemoteca-test.db"));
                await rejects(stat(join(runtime, "mnemoteca.db")), { code: "ENOENT" });
                await writeFile(env.MNEMOTECA_DB_PATH, "test database");
                equal(await readFile(join(source, "mnemoteca.db"), "utf8"), "private database");
            } finally {
                if (previousHome === undefined) delete process.env.HOME;
                else process.env.HOME = previousHome;
                if (previousFtsOnly === undefined) delete process.env.MNEMOTECA_FTS_ONLY;
                else process.env.MNEMOTECA_FTS_ONLY = previousFtsOnly;
                await rm(root, { recursive: true, force: true });
            }
        });
    });
}

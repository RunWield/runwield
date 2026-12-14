import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { writeRuntimeExecutableFixture } from "../../../runtime-executable-fixture.ts";

const CLI_FIXTURE_SOURCE = fileURLToPath(new URL("./mnemoteca-cli-bin.ts", import.meta.url));

/** Install an atomic file-backed `mnemoteca` executable fixture in `dir` and return `dir`. */
export async function installWorkRecordMnemotecaCliFixture(dir: string): Promise<string> {
    await writeRuntimeExecutableFixture(join(dir, "mnemoteca"), CLI_FIXTURE_SOURCE);
    return dir;
}

let processFixtureInstallation: Promise<string> | undefined;

/**
 * Install the Work Record Mnemoteca CLI fixture once for the current test process
 * and prepend its directory to `PATH` so both in-process calls and spawned CLIs use it.
 */
export function installProcessWorkRecordMnemotecaFixture(): Promise<string> {
    return (processFixtureInstallation ??= (async () => {
        const dir = mkdtempSync(join(tmpdir(), "wld-mnemoteca-fixture-"));
        process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
        await installWorkRecordMnemotecaCliFixture(dir);
        const existingPath = process.env.PATH || "";
        process.env.PATH = existingPath ? `${dir}${delimiter}${existingPath}` : dir;
        return dir;
    })());
}

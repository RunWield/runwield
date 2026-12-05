import { captureForegroundProcess } from "@runwield/resources/process";
import {
    removeExecutableFixtureDirectory,
    writeRuntimeExecutableFixture,
} from "../testing/runtime-executable-fixture.ts";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { env, execPath, platform } from "node:process";
import { assertEquals, assertRejects, assertStringIncludes } from "../testing/assertions.ts";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withProcessGlobalTestLock } from "../testing/process-global-lock.ts";
import { hasSnipBinary, requireRuntimeBinary } from "@runwield/resources/runtime-binaries";

async function writeBinaryProbe(directory: string, name: string, exitCode = 0): Promise<string> {
    const path = join(directory, name);
    const source = join(directory, `${name}.ts`);
    await fsWriteFile(
        source,
        `import { writeFileSync } from "node:fs";
if (process.argv.length !== 3 || process.argv[2] !== "--help") process.exit(1);
writeFileSync(${JSON.stringify(join(directory, `${name}.help`))}, "started");
process.exit(${exitCode});
`,
    );
    return await writeRuntimeExecutableFixture(path, source);
}

function runtimePreflightTest(name: string, run: (binaryDirectory: string) => Promise<void>): void {
    test(name, () =>
        withProcessGlobalTestLock(async () => {
            const previousPath = env.PATH;
            const binaryDirectory = await mkdtemp(join(tmpdir(), "runwield-runtime-binaries-"));
            env.PATH = binaryDirectory;
            try {
                await run(binaryDirectory);
            } finally {
                if (previousPath === undefined) delete env.PATH;
                else env.PATH = previousPath;
                await fsRm(binaryDirectory, { recursive: true }).catch(() => {});
            }
        }),
    );
}

runtimePreflightTest(
    "required runtime binaries cache real PATH probe results while optional Snip stays live",
    async (dir) => {
        const mnemoteca = await writeBinaryProbe(dir, "mnemoteca");
        const cymbal = await writeBinaryProbe(dir, "cymbal");
        const ketch = await writeBinaryProbe(dir, "ketch");
        const snip = await writeBinaryProbe(dir, "snip");

        await requireRuntimeBinary("mnemoteca");
        await requireRuntimeBinary("cymbal");
        await requireRuntimeBinary("ketch");
        assertEquals(await hasSnipBinary(), true);

        await fsRm(mnemoteca);
        await fsRm(cymbal);
        await fsRm(ketch);
        await fsRm(snip);

        await requireRuntimeBinary("mnemoteca");
        await requireRuntimeBinary("cymbal");
        await requireRuntimeBinary("ketch");
        assertEquals(await hasSnipBinary(), false);
    },
);

runtimePreflightTest("a failed required probe is cached until PATH changes", async (dir) => {
    await assertRejects(() => requireRuntimeBinary("ketch"), Error, "Ketch binary not found");

    await writeBinaryProbe(dir, "ketch");
    await assertRejects(() => requireRuntimeBinary("ketch"), Error, "Ketch binary not found");

    const extraPath = join(dir, "extra");
    await mkdir(extraPath);
    env.PATH = [dir, extraPath].join(delimiter);
    await requireRuntimeBinary("ketch");
    assertEquals(await readFile(join(dir, "ketch.help"), "utf8"), "started");
});

runtimePreflightTest(
    "checks each required binary independently and reports standalone install guidance",
    async (dir) => {
        await writeBinaryProbe(dir, "cymbal");
        await requireRuntimeBinary("cymbal");

        const mnemotecaError = await assertRejects(
            () => requireRuntimeBinary("mnemoteca"),
            Error,
            "Mnemoteca binary not found",
        );
        assertStringIncludes(mnemotecaError.message, "Rerun the RunWield installer");
        assertStringIncludes(mnemotecaError.message, "raw.githubusercontent.com/gandazgul/runwield/main/install.sh");

        const ketchError = await assertRejects(() => requireRuntimeBinary("ketch"), Error, "Ketch binary not found");
        assertStringIncludes(ketchError.message, "Rerun the RunWield installer");
    },
);

runtimePreflightTest("runtime preflight rejects a pre-rename compatibility executable", async (dir) => {
    const oldName = "mnemo" + "syne";
    await writeBinaryProbe(dir, oldName);

    const error = await assertRejects(() => requireRuntimeBinary("mnemoteca"), Error, "Mnemoteca binary not found");
    assertStringIncludes(error.message, "Rerun the RunWield installer");
});

runtimePreflightTest("helpers that start but fail their help probe are unavailable", async (dir) => {
    await writeBinaryProbe(dir, "ketch", 7);
    await writeBinaryProbe(dir, "snip", 7);

    await assertRejects(() => requireRuntimeBinary("ketch"), Error, "Ketch binary not found");
    assertEquals(await readFile(join(dir, "ketch.help"), "utf8"), "started");
    assertEquals(await hasSnipBinary(), false);
    assertEquals(await readFile(join(dir, "snip.help"), "utf8"), "started");
});

test("a packaged executable reports its declared repair command when a helper is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield packaged preflight-"));
    try {
        const windows = platform === "win32";
        const installDir = windows ? root : join(root, "libexec");
        await mkdir(installDir, { recursive: true });
        const executable = join(installDir, windows ? "fixture.exe" : "fixture");
        const packageIdentifier = windows ? "Gandazgul.RunWield" : "gandazgul/tap/wld";
        const repairCommand = windows
            ? "winget repair --id Gandazgul.RunWield --exact"
            : "brew reinstall gandazgul/tap/wld";
        await fsWriteFile(
            join(installDir, "runwield-install.json"),
            JSON.stringify({
                schemaVersion: 1,
                packageManager: windows ? "winget" : "homebrew",
                packageIdentifier,
                updateCommand: windows
                    ? "winget upgrade --id Gandazgul.RunWield --exact"
                    : "brew upgrade gandazgul/tap/wld",
                repairCommand,
                installDirectory: ".",
            }),
        );
        const source = join(root, "fixture.ts");
        const runtimeBinaries = fileURLToPath(import.meta.resolve("@runwield/resources/runtime-binaries"));
        await fsWriteFile(
            source,
            `import { requireRuntimeBinary } from ${JSON.stringify(runtimeBinaries.replaceAll("\\", "/"))};
process.env.PATH = process.cwd();
await requireRuntimeBinary("mnemoteca");
`,
        );
        const compile = await captureForegroundProcess(execPath, {
            args: ["build", "--compile", source, "--outfile", executable],
            cwd: root,
            timeoutMs: 60_000,
        });
        const decoder = new TextDecoder();
        assertEquals(compile.code, 0, decoder.decode(compile.stderr));

        const projectDir = join(root, "project");
        await mkdir(projectDir);
        const result = await captureForegroundProcess(executable, { args: [], cwd: projectDir, timeoutMs: 10_000 });
        const stderr = decoder.decode(result.stderr);
        assertEquals(result.code, 1, stderr);
        assertStringIncludes(stderr, "Mnemoteca binary not found in PATH.");
        assertStringIncludes(stderr, `RunWield is managed by ${packageIdentifier}.`);
        assertStringIncludes(stderr, `Command: ${repairCommand}`);
    } finally {
        await removeExecutableFixtureDirectory(root);
    }
});

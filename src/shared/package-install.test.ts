import { spawnSync } from "node:child_process";
import { env as processEnv } from "node:process";
import {
    removeExecutableFixtureDirectory,
    writeRuntimeExecutableFixture,
} from "../testing/runtime-executable-fixture.ts";
import { assertEquals } from "../testing/assertions.ts";
import { test } from "node:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { platform } from "node:process";
import { delimiter, join } from "node:path";
import { exposeBundledHelpersSync, readRunWieldPackageInstallSync } from "@runwield/resources/runtime-install";
import { withProcessGlobalTestLock } from "../testing/process-global-lock.ts";

test("package metadata is read beside the real executable", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-package-install-"));
    try {
        const libexec = join(root, "Cellar", "wld", "libexec");
        const bin = join(root, "bin");
        await mkdir(libexec, { recursive: true });
        await mkdir(bin, { recursive: true });
        const exe = join(libexec, "wld");
        const link = join(bin, "wld");
        await writeFile(exe, "fixture");
        await symlink(exe, link);
        await writeFile(
            join(libexec, "runwield-install.json"),
            JSON.stringify({
                schemaVersion: 1,
                packageManager: "homebrew",
                packageIdentifier: "gandazgul/tap/wld",
                updateCommand: "brew upgrade gandazgul/tap/wld",
                repairCommand: "brew reinstall gandazgul/tap/wld",
                installDirectory: libexec,
                version: "v1.2.3",
            }),
        );

        assertEquals(readRunWieldPackageInstallSync(link)?.updateCommand, "brew upgrade gandazgul/tap/wld");
        await writeFile(
            join(libexec, "runwield-install.json"),
            JSON.stringify({
                schemaVersion: 1,
                packageManager: "winget",
                packageIdentifier: "Gandazgul.RunWield",
                updateCommand: "winget upgrade --id Gandazgul.RunWield --exact",
                repairCommand: "winget repair --id Gandazgul.RunWield --exact",
                installDirectory: ".",
                version: "v1.2.3",
            }),
        );
        assertEquals(readRunWieldPackageInstallSync(link)?.installDirectory, await realpath(libexec));
    } finally {
        await rm(root, { recursive: true });
    }
});

test("invalid or absent package metadata does not classify a standalone executable", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-package-install-"));
    try {
        const exe = join(root, "wld");
        await writeFile(exe, "fixture");
        assertEquals(readRunWieldPackageInstallSync(exe), null);
        await writeFile(join(root, "runwield-install.json"), JSON.stringify({ packageManager: "homebrew" }));
        assertEquals(readRunWieldPackageInstallSync(exe), null);
    } finally {
        await rm(root, { recursive: true });
    }
});

test("a complete packaged helper directory takes precedence on PATH even with spaces", () =>
    withProcessGlobalTestLock(async () => {
        const root = await mkdtemp(join(tmpdir(), "runwield package install spaces-"));
        const pathKey =
            platform === "win32"
                ? Object.keys(processEnv).find((key) => key.toLowerCase() === "path") || "Path"
                : "PATH";
        const previousPath = processEnv[pathKey];
        try {
            const executable = join(root, "wld");
            const helpers = join(root, "runtime", "helpers");
            await mkdir(helpers, { recursive: true });
            await writeFile(executable, "fixture");
            await writeFile(
                join(root, "runwield-install.json"),
                JSON.stringify({
                    schemaVersion: 1,
                    packageManager: "winget",
                    packageIdentifier: "Gandazgul.RunWield",
                    updateCommand: "winget upgrade --id Gandazgul.RunWield --exact",
                    repairCommand: "winget repair --id Gandazgul.RunWield --exact",
                    installDirectory: ".",
                    version: "v1.2.3",
                }),
            );
            const names = ["mnemoteca", "cymbal", "ketch", "agent-browser"];
            const suffix = platform === "win32" ? ".exe" : "";
            const helperPath = (name: string) => join(helpers, `${name}${suffix}`);
            for (const name of names) {
                await writeFile(helperPath(name), name);
            }
            for (const name of names) {
                await rm(helperPath(name));
                assertEquals(exposeBundledHelpersSync(executable), null, `Missing ${name}`);
                assertEquals(processEnv[pathKey], previousPath, `PATH changed with missing ${name}`);
                await writeFile(helperPath(name), name);
            }
            const mnemoteca = helperPath("mnemoteca");
            await rm(mnemoteca);
            await mkdir(mnemoteca);
            assertEquals(exposeBundledHelpersSync(executable), null, "Mnemoteca is a directory");
            assertEquals(processEnv[pathKey], previousPath, "PATH changed with a directory in place of Mnemoteca");
            await rm(mnemoteca, { recursive: true });

            const source = join(root, "helper.mjs");
            await writeFile(source, 'console.log("bundled helper executed");');
            await writeRuntimeExecutableFixture(mnemoteca, source);

            const resolvedHelpers = join(await realpath(root), "runtime", "helpers");
            assertEquals(exposeBundledHelpersSync(executable), resolvedHelpers);
            assertEquals(processEnv[pathKey], [resolvedHelpers, previousPath].filter(Boolean).join(delimiter));
            const result = spawnSync("mnemoteca", [], { env: processEnv, encoding: "utf8" });
            assertEquals(result.status, 0, result.stderr || String(result.error));
            assertEquals(result.stdout.trim(), "bundled helper executed");
        } finally {
            if (previousPath === undefined) delete processEnv[pathKey];
            else processEnv[pathKey] = previousPath;
            await removeExecutableFixtureDirectory(root);
        }
    }));

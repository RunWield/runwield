import { test } from "node:test";
import type { TestOs, TestArch } from "./install-test-helpers.ts";
import {
    lstat as fsLstat,
    mkdir as fsMkdir,
    readFile as fsReadFile,
    rm as fsRm,
    stat as fsStat,
    symlink as fsSymlink,
} from "node:fs/promises";
import { assertEquals, assertStringIncludes } from "../test-support/assertions.ts";
import { join } from "node:path";

import {
    BINARY_NAMES,
    createFixture,
    readCurlLog,
    RELEASE_BINARY_NAMES,
    runInstaller,
    VERSIONS,
    writeExecutable,
} from "./install-test-helpers.ts";

interface InstallerPlatform {
    os: TestOs;
    arch: TestArch;
}

test("install.sh maps Darwin/Linux amd64/arm64 assets and preserves positional wld version", async (t) => {
    const platforms: InstallerPlatform[] = [
        { os: "Darwin", arch: "x86_64" },
        { os: "Darwin", arch: "arm64" },
        { os: "Linux", arch: "x86_64" },
        { os: "Linux", arch: "arm64" },
    ];

    for (const platform of platforms) {
        await t.test(`${platform.os} ${platform.arch}`, async () => {
            const fixture = await createFixture(platform);
            try {
                const result = await runInstaller(fixture, { requestedVersion: VERSIONS.runwield });
                assertEquals(result.code, 0, `${result.stdout}\n${result.stderr}`);
                const curlLog = await readCurlLog(fixture.curlLog);
                for (const name of RELEASE_BINARY_NAMES) {
                    assertStringIncludes(curlLog, fixture.assets[name]);
                }
                for (const name of BINARY_NAMES) {
                    const stat = await fsStat(join(fixture.installDir, name));
                    assertEquals(stat.isFile(), true);
                }
                assertStringIncludes(curlLog, `/download/${VERSIONS.runwield}/${fixture.assets.wld}`);
            } finally {
                await fsRm(fixture.root, { recursive: true });
            }
        });
    }
});

test("install.sh falls back to GitHub web redirect when latest release API is unavailable", async () => {
    const fixture = await createFixture({ latestApiFailsFor: ["runwield"] });
    try {
        const result = await runInstaller(fixture, { requestedVersion: null });
        assertEquals(result.code, 0, `${result.stdout}\n${result.stderr}`);
        const curlLog = await readCurlLog(fixture.curlLog);
        assertStringIncludes(curlLog, "https://api.github.com/repos/gandazgul/runwield/releases/latest");
        assertStringIncludes(curlLog, "https://github.com/gandazgul/runwield/releases/latest");
        assertStringIncludes(curlLog, `/download/${VERSIONS.runwield}/${fixture.assets.wld}`);
    } finally {
        await fsRm(fixture.root, { recursive: true });
    }
});

test("CORE-INSTALL-2: install.sh leaves external and symlinked helpers unchanged", async () => {
    const fixture = await createFixture();
    const externalBin = join(fixture.root, "external-bin");
    await fsMkdir(externalBin);
    const externalHelper = "#!/usr/bin/env bash\necho external helper\n";
    try {
        for (const name of BINARY_NAMES) {
            if (name === "wld" || name === "cymbal") continue;
            await writeExecutable(join(externalBin, name), externalHelper);
        }
        // Keep Cymbal off PATH and expose it only through a package manager-style link.
        const cymbalTarget = join(fixture.root, "cymbal");
        await writeExecutable(cymbalTarget, externalHelper);
        const cymbalLink = join(fixture.installDir, "cymbal");
        await fsSymlink(cymbalTarget, cymbalLink);

        const result = await runInstaller(fixture, { extraPathDir: externalBin });
        assertEquals(result.code, 0, `${result.stdout}\n${result.stderr}`);
        for (const name of BINARY_NAMES) {
            if (name === "wld") continue;
            assertStringIncludes(result.stdout, `Preserving existing ${name}`);
            const externalPath = name === "cymbal" ? cymbalTarget : join(externalBin, name);
            assertEquals(await fsReadFile(externalPath, "utf8"), externalHelper);
        }
        assertEquals((await fsLstat(cymbalLink)).isSymbolicLink(), true);
        const curlLog = await readCurlLog(fixture.curlLog);
        assertEquals(curlLog.includes("raw.githubusercontent.com/RunWield/mnemoteca/"), false);
        for (const name of RELEASE_BINARY_NAMES) {
            if (name !== "wld") assertEquals(curlLog.includes(fixture.assets[name]), false);
        }
    } finally {
        await fsRm(fixture.root, { recursive: true });
    }
});

test("install.sh ignores a pre-rename compatibility executable when Mnemoteca is missing", async () => {
    const fixture = await createFixture();
    const externalBin = join(fixture.root, "external-bin");
    const oldName = "mnemo" + "syne";
    await fsMkdir(externalBin);
    await writeExecutable(join(externalBin, oldName), `#!/usr/bin/env bash\necho ${oldName}\n`);
    try {
        const result = await runInstaller(fixture, { extraPathDir: externalBin });
        assertEquals(result.code, 0, `${result.stdout}\n${result.stderr}`);
        const curlLog = await readCurlLog(fixture.curlLog);
        assertEquals(curlLog.split(`raw.githubusercontent.com/RunWield/mnemoteca/${VERSIONS.mnemoteca}/install.sh`).length - 1, 1);
        const stat = await fsStat(join(fixture.installDir, "mnemoteca"));
        assertEquals(stat.isFile(), true);
    } finally {
        await fsRm(fixture.root, { recursive: true });
    }
});

test("CORE-INSTALL-1: install.sh replaces existing helpers with pinned versions", async () => {
    const fixture = await createFixture({ os: "Darwin", arch: "arm64" });
    try {
        for (const name of BINARY_NAMES) {
            if (name === "wld") continue;
            await writeExecutable(join(fixture.installDir, name), `#!/usr/bin/env bash\necho ${name} v0.17.0\n`);
        }

        const result = await runInstaller(fixture, {
            extraPathDir: fixture.installDir,
            extraEnv: { VERSION: "latest" },
        });
        assertEquals(result.code, 0, `${result.stdout}\n${result.stderr}`);
        const curlLog = await readCurlLog(fixture.curlLog);
        assertEquals(curlLog.includes("/releases/latest"), false, curlLog);
        assertStringIncludes(await fsReadFile(fixture.mnemotecaInstallerLog, "utf8"), `version=${VERSIONS.mnemoteca}`);
        for (const name of RELEASE_BINARY_NAMES) {
            assertStringIncludes(curlLog, fixture.assets[name]);
        }
        for (const name of ["mnemoteca", "cymbal", "ketch", "snip"]) {
            assertEquals(
                await fsReadFile(join(fixture.installDir, name), "utf8"),
                `#!/usr/bin/env bash\necho ${name} version\n`,
            );
        }
        const npmBin = join(fixture.installDir, ".agent-browser-npm", "bin", "agent-browser");
        assertStringIncludes(
            await fsReadFile(join(fixture.installDir, "agent-browser"), "utf8"),
            ".agent-browser-npm/bin/agent-browser",
        );
        assertEquals((await fsStat(npmBin)).isFile(), true);
    } finally {
        await fsRm(fixture.root, { recursive: true });
    }
});

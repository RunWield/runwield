import { bunRunArgs } from "../../../../test-support/runtime-source-args.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { getCwd } from "@runwield/resources/home";
import { tmpdir } from "node:os";
import { test } from "node:test";
import {
    chmod as fsChmod,
    copyFile as fsCopyFile,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    stat as fsStat,
    symlink as fsSymlink,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import process, { platform } from "node:process";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { dirname, join } from "node:path";
import { VERSION } from "@runwield/resources/version";
import { withProcessGlobalTestLock } from "../../../../test-support/process-global-lock.ts";
import { type InstallerProcessPort, type ProcessExitPort, runUpdateCommand, type UpdateNetworkPort } from "./index.ts";

interface InstallerInvocation {
    script: string;
    scriptPath: string;
    releaseTag: string;
    env: Record<string, string>;
}

interface InstallerFixture {
    invocations: InstallerInvocation[];
    port: InstallerProcessPort;
}

function makeJsonResponse(data: Record<string, string>, status = 200): Response {
    return new Response(JSON.stringify(data), { status });
}

function createNetworkFixture(
    releaseResponse: Response,
    installerResponse = new Response("#!/usr/bin/env bash\n"),
): { port: UpdateNetworkPort; urls: string[] } {
    const urls: string[] = [];
    return {
        urls,
        port: {
            fetch: (input) => {
                const url = String(input);
                urls.push(url);
                return Promise.resolve(
                    url.includes("api.github.com") ? releaseResponse.clone() : installerResponse.clone(),
                );
            },
        },
    };
}

function createInstallerFixture(exitCode = 0): InstallerFixture {
    const invocations: InstallerInvocation[] = [];
    return {
        invocations,
        port: {
            run: async (scriptPath, releaseTag, env) => {
                invocations.push({
                    script: await fsReadFile(scriptPath, "utf8"),
                    scriptPath,
                    releaseTag,
                    env: { ...env },
                });
                return exitCode;
            },
        },
    };
}

function createExitFixture(): { codes: number[]; port: ProcessExitPort } {
    const codes: number[] = [];
    return { codes, port: { exit: (code) => codes.push(code) } };
}

async function captureConsole(run: () => void | Promise<void>): Promise<{ logs: string[]; errors: string[] }> {
    const logs: string[] = [];
    const errors: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (message = "") => logs.push(String(message));
    console.error = (message = "") => errors.push(String(message));
    try {
        await run();
    } finally {
        console.log = originalLog;
        console.error = originalError;
    }
    return { logs, errors };
}

async function assertRemoved(path: string): Promise<void> {
    await assertRejects(() => fsStat(path), Error, "ENOENT");
}

test(
    "update downloads the pinned installer, writes a real temp script, executes it, and cleans up",
    { skip: platform === "win32" },
    async () => {
        await withProcessGlobalTestLock(async () => {
            const network = createNetworkFixture(makeJsonResponse({ tag_name: "v999.0.0" }));
            const installer = createInstallerFixture();

            const output = await captureConsole(() =>
                runUpdateCommand([], {
                    networkPort: network.port,
                    installerPort: installer.port,
                    exitPort: createExitFixture().port,
                }),
            );

            assertEquals(network.urls, [
                "https://api.github.com/repos/gandazgul/runwield/releases/latest",
                "https://raw.githubusercontent.com/gandazgul/runwield/v999.0.0/install.sh",
            ]);
            assertEquals(installer.invocations.length, 1);
            const invocation = installer.invocations[0];
            assertEquals(invocation.script, "#!/usr/bin/env bash\n");
            assertEquals(invocation.releaseTag, "v999.0.0");
            assertStringIncludes(output.logs.join("\n"), "running from source");
            await assertRemoved(dirname(invocation.scriptPath));
        });
    },
);

test(
    "update falls back to the GitHub web raw installer URL after raw.githubusercontent.com returns 403",
    { skip: platform === "win32" },
    async () => {
        const urls: string[] = [];
        const network: { port: UpdateNetworkPort } = {
            port: {
                fetch: (input) => {
                    const url = String(input);
                    urls.push(url);
                    if (url.includes("api.github.com"))
                        return Promise.resolve(makeJsonResponse({ tag_name: "v999.0.0" }));
                    if (url.includes("raw.githubusercontent.com")) {
                        return Promise.resolve(new Response("forbidden", { status: 403 }));
                    }
                    return Promise.resolve(new Response("#!/usr/bin/env bash\n# fallback\n"));
                },
            },
        };
        const installer = createInstallerFixture();

        await runUpdateCommand([], {
            networkPort: network.port,
            installerPort: installer.port,
            exitPort: createExitFixture().port,
        });

        assertEquals(urls, [
            "https://api.github.com/repos/gandazgul/runwield/releases/latest",
            "https://raw.githubusercontent.com/gandazgul/runwield/v999.0.0/install.sh",
            "https://github.com/gandazgul/runwield/raw/refs/tags/v999.0.0/install.sh",
        ]);
        assertEquals(installer.invocations[0].script, "#!/usr/bin/env bash\n# fallback\n");
    },
);

test(
    "update passes the real WLD_INSTALL_DIR environment override to the installer",
    { skip: platform === "win32" },
    async () => {
        await withProcessGlobalTestLock(async () => {
            const previousInstallDir = process.env["WLD_INSTALL_DIR"];
            process.env["WLD_INSTALL_DIR"] = "/fixture/custom/bin";
            const network = createNetworkFixture(makeJsonResponse({ tag_name: "v999.0.0" }));
            const installer = createInstallerFixture();
            try {
                await runUpdateCommand([], {
                    networkPort: network.port,
                    installerPort: installer.port,
                    exitPort: createExitFixture().port,
                });
                assertEquals(installer.invocations[0].env.WLD_INSTALL_DIR, "/fixture/custom/bin");
            } finally {
                if (previousInstallDir === undefined) delete process.env["WLD_INSTALL_DIR"];
                else process.env["WLD_INSTALL_DIR"] = previousInstallDir;
            }
        });
    },
);

test("update rejects arguments through the real usage formatter before external work", async () => {
    await withProcessGlobalTestLock(async () => {
        const exits = createExitFixture();
        const network = createNetworkFixture(makeJsonResponse({ tag_name: "v999.0.0" }));
        const installer = createInstallerFixture();
        const output = await captureConsole(() =>
            runUpdateCommand(["extra"], {
                networkPort: network.port,
                installerPort: installer.port,
                exitPort: exits.port,
            }),
        );

        assertEquals(output.errors, [
            "Usage: wld update [--rc | --to <tag>] [--downgrade] [--yes]\n       wld upgrade [--rc | --to <tag>] [--downgrade] [--yes]",
        ]);
        assertEquals(exits.codes, [1]);
        assertEquals(network.urls, []);
        assertEquals(installer.invocations, []);
    });
});

test("update installs latest RC only after confirmation", { skip: platform === "win32" }, async () => {
    await withProcessGlobalTestLock(async () => {
        const prompts: string[] = [];
        const previousPrompt = globalThis.prompt;
        globalThis.prompt = (message = "") => {
            prompts.push(message);
            return "y";
        };
        try {
            const network = createNetworkFixture(
                new Response(JSON.stringify([{ tag_name: "v999.0.0-rc.2", prerelease: true, draft: false }])),
            );
            const installer = createInstallerFixture();

            await runUpdateCommand(["--rc"], {
                networkPort: network.port,
                installerPort: installer.port,
                exitPort: createExitFixture().port,
            });

            assertEquals(network.urls, [
                "https://api.github.com/repos/gandazgul/runwield/releases",
                "https://raw.githubusercontent.com/gandazgul/runwield/v999.0.0-rc.2/install.sh",
            ]);
            assertEquals(installer.invocations[0].releaseTag, "v999.0.0-rc.2");
            assertEquals(prompts, [`RunWield will install from ${VERSION} to v999.0.0-rc.2.\nContinue? [Y/n] `]);
        } finally {
            globalThis.prompt = previousPrompt;
        }
    });
});

test("update cancels RC installation when user answers no", { skip: platform === "win32" }, async () => {
    await withProcessGlobalTestLock(async () => {
        const previousPrompt = globalThis.prompt;
        globalThis.prompt = () => "n";
        try {
            const network = createNetworkFixture(
                new Response(JSON.stringify([{ tag_name: "v999.0.0-rc.2", prerelease: true, draft: false }])),
            );
            const installer = createInstallerFixture();
            const output = await captureConsole(() =>
                runUpdateCommand(["--rc"], {
                    networkPort: network.port,
                    installerPort: installer.port,
                    exitPort: createExitFixture().port,
                }),
            );

            assertEquals(output.logs, ["RunWield update cancelled."]);
            assertEquals(installer.invocations, []);
        } finally {
            globalThis.prompt = previousPrompt;
        }
    });
});

test("update accepts Enter as Yes for an RC", { skip: platform === "win32" }, async () => {
    await withProcessGlobalTestLock(async () => {
        const previousPrompt = globalThis.prompt;
        globalThis.prompt = () => "";
        try {
            const network = createNetworkFixture(
                new Response(JSON.stringify([{ tag_name: "v999.0.0-rc.2", prerelease: true, draft: false }])),
            );
            const installer = createInstallerFixture();
            await runUpdateCommand(["--rc"], {
                networkPort: network.port,
                installerPort: installer.port,
                exitPort: createExitFixture().port,
            });
            assertEquals(installer.invocations[0].releaseTag, "v999.0.0-rc.2");
        } finally {
            globalThis.prompt = previousPrompt;
        }
    });
});

test("update cancels RC installation when prompt is dismissed", { skip: platform === "win32" }, async () => {
    await withProcessGlobalTestLock(async () => {
        const previousPrompt = globalThis.prompt;
        globalThis.prompt = () => null;
        try {
            const network = createNetworkFixture(
                new Response(JSON.stringify([{ tag_name: "v999.0.0-rc.2", prerelease: true, draft: false }])),
            );
            const installer = createInstallerFixture();
            const output = await captureConsole(() =>
                runUpdateCommand(["--rc"], {
                    networkPort: network.port,
                    installerPort: installer.port,
                    exitPort: createExitFixture().port,
                }),
            );
            assertEquals(output.logs, ["RunWield update cancelled."]);
            assertEquals(installer.invocations, []);
        } finally {
            globalThis.prompt = previousPrompt;
        }
    });
});

test("update installs an exact stable tag without confirmation", { skip: platform === "win32" }, async () => {
    const network = createNetworkFixture(makeJsonResponse({ tag_name: "v111.0.0" }));
    const installer = createInstallerFixture();

    await runUpdateCommand(["--to", "v999.1.0"], {
        networkPort: network.port,
        installerPort: installer.port,
        exitPort: createExitFixture().port,
    });

    assertEquals(network.urls, ["https://raw.githubusercontent.com/gandazgul/runwield/v999.1.0/install.sh"]);
    assertEquals(installer.invocations[0].releaseTag, "v999.1.0");
});

test(
    "update refuses exact downgrade only when the current build version is comparable",
    { skip: platform === "win32" },
    async () => {
        await withProcessGlobalTestLock(async () => {
            const downgradeInstaller = createInstallerFixture();
            const downgradeExits = createExitFixture();
            const downgradeOutput = await captureConsole(() =>
                runUpdateCommand(["--to", "v0.0.1"], {
                    currentVersion: "v0.2.0",
                    networkPort: createNetworkFixture(makeJsonResponse({ tag_name: "v999.0.0" })).port,
                    installerPort: downgradeInstaller.port,
                    exitPort: downgradeExits.port,
                }),
            );
            assertEquals(downgradeOutput.errors, [
                "RunWield update failed: Refusing to downgrade from v0.2.0 to v0.0.1 without --downgrade.",
            ]);
            assertEquals(downgradeInstaller.invocations, []);
            assertEquals(downgradeExits.codes, [1]);

            const devInstaller = createInstallerFixture();
            const devExits = createExitFixture();
            const devOutput = await captureConsole(() =>
                runUpdateCommand(["--to", "v0.0.1"], {
                    currentVersion: "dev",
                    networkPort: createNetworkFixture(makeJsonResponse({ tag_name: "v999.0.0" })).port,
                    installerPort: devInstaller.port,
                    exitPort: devExits.port,
                }),
            );
            assertEquals(devOutput.errors, []);
            assertEquals(devInstaller.invocations[0].releaseTag, "v0.0.1");
            assertEquals(devExits.codes, []);

            const syntheticRcInstaller = createInstallerFixture();
            const syntheticRcExits = createExitFixture();
            const syntheticRcOutput = await captureConsole(() =>
                runUpdateCommand(["--to", "v0.0.1"], {
                    currentVersion: "v0.0.0-rc.1",
                    networkPort: createNetworkFixture(makeJsonResponse({ tag_name: "v999.0.0" })).port,
                    installerPort: syntheticRcInstaller.port,
                    exitPort: syntheticRcExits.port,
                }),
            );
            assertEquals(syntheticRcOutput.errors, []);
            assertEquals(syntheticRcInstaller.invocations[0].releaseTag, "v0.0.1");
            assertEquals(syntheticRcExits.codes, []);
        });
    },
);

test("update installs exact downgrade when it is explicit and confirmed", { skip: platform === "win32" }, async () => {
    await withProcessGlobalTestLock(async () => {
        const previousPrompt = globalThis.prompt;
        globalThis.prompt = () => "INSTALL";
        try {
            const installer = createInstallerFixture();

            await runUpdateCommand(["--to", "v0.0.1", "--downgrade"], {
                currentVersion: "v0.2.0",
                networkPort: createNetworkFixture(makeJsonResponse({ tag_name: "v999.0.0" })).port,
                installerPort: installer.port,
                exitPort: createExitFixture().port,
            });

            assertEquals(installer.invocations[0].releaseTag, "v0.0.1");
        } finally {
            globalThis.prompt = previousPrompt;
        }
    });
});

test("update skips confirmation when yes is supplied for an RC", { skip: platform === "win32" }, async () => {
    await withProcessGlobalTestLock(async () => {
        const previousPrompt = globalThis.prompt;
        globalThis.prompt = () => {
            throw new Error("prompt should not be called");
        };
        try {
            const network = createNetworkFixture(
                new Response(JSON.stringify([{ tag_name: "v999.0.0-rc.2", prerelease: true, draft: false }])),
            );
            const installer = createInstallerFixture();

            await runUpdateCommand(["--rc", "--yes"], {
                networkPort: network.port,
                installerPort: installer.port,
                exitPort: createExitFixture().port,
            });

            assertEquals(installer.invocations[0].releaseTag, "v999.0.0-rc.2");
        } finally {
            globalThis.prompt = previousPrompt;
        }
    });
});

test(
    "update cleans its real temp directory before forwarding installer failure",
    { skip: platform === "win32" },
    async () => {
        await withProcessGlobalTestLock(async () => {
            const network = createNetworkFixture(makeJsonResponse({ tag_name: "v999.0.0" }));
            const installer = createInstallerFixture(7);
            const exits = createExitFixture();

            await captureConsole(() =>
                runUpdateCommand([], {
                    networkPort: network.port,
                    installerPort: installer.port,
                    exitPort: exits.port,
                }),
            );

            assertEquals(exits.codes, [7]);
            await assertRemoved(dirname(installer.invocations[0].scriptPath));
        });
    },
);

test(
    "update reports release lookup failures without creating an installer process",
    { skip: platform === "win32" },
    async () => {
        await withProcessGlobalTestLock(async () => {
            const network = createNetworkFixture(makeJsonResponse({}, 500));
            const installer = createInstallerFixture();
            const exits = createExitFixture();

            const output = await captureConsole(() =>
                runUpdateCommand([], {
                    networkPort: network.port,
                    installerPort: installer.port,
                    exitPort: exits.port,
                }),
            );

            assertEquals(output.errors, ["RunWield update failed: GitHub latest release request failed: 500"]);
            assertEquals(installer.invocations, []);
            assertEquals(exits.codes, [1]);
        });
    },
);

test(
    "package-managed update prints the package command and does not run the installer",
    { skip: platform === "win32" },
    async () => {
        const root = await fsMkdtemp(join(tmpdir(), "runwield-package-update-"));
        try {
            const libexec = join(root, "Cellar", "wld", "1.2.3", "libexec");
            const bin = join(root, "bin");
            await fsMkdir(libexec, { recursive: true });
            await fsMkdir(bin, { recursive: true });
            const exe = join(libexec, "wld");
            const link = join(bin, "wld");
            await fsCopyFile(process.execPath, exe);
            await fsChmod(exe, 0o755);
            await fsSymlink(exe, link);
            await fsWriteFile(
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
            const child = join(root, "assert-update.ts");
            await fsWriteFile(
                child,
                `import { assertEquals, assertStringIncludes } from ${JSON.stringify(
                    import.meta.resolve("../../../../test-support/assertions.ts"),
                )};\n` +
                    `import { runUpdateCommand } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};\n` +
                    `const calls = [];\n` +
                    `const originalLog = console.log;\n` +
                    `const logs = [];\n` +
                    `console.log = (message = "") => logs.push(String(message));\n` +
                    `await runUpdateCommand(["--rc"], {\n` +
                    `  networkPort: { fetch: () => { throw new Error("network should not be used"); } },\n` +
                    `  installerPort: { run: async () => { calls.push("installer"); return 0; } },\n` +
                    `  exitPort: { exit: (code) => { throw new Error("exit " + code); } },\n` +
                    `});\n` +
                    `console.log = originalLog;\n` +
                    `assertEquals(calls, []);\n` +
                    `assertStringIncludes(logs.join("\\n"), "brew upgrade gandazgul/tap/wld");\n` +
                    `assertStringIncludes(logs.join("\\n"), "Stable channel");\n`,
            );
            const result = await captureForegroundProcess(link, {
                args: bunRunArgs(child),
                cwd: getCwd(),
            });
            const stdout = new TextDecoder().decode(result.stdout);
            const stderr = new TextDecoder().decode(result.stderr);
            assertEquals(result.code, 0, `${stdout}\n${stderr}`);
        } finally {
            await fsRm(root, { recursive: true });
        }
    },
);

test(
    "native Windows update explains supported reinstall paths before external work",
    { skip: platform !== "win32" },
    async () => {
        await withProcessGlobalTestLock(async () => {
            const network = createNetworkFixture(makeJsonResponse({ tag_name: "v999.0.0" }));
            const installer = createInstallerFixture();
            const exit = createExitFixture();
            const output = await captureConsole(() =>
                runUpdateCommand([], {
                    networkPort: network.port,
                    installerPort: installer.port,
                    exitPort: exit.port,
                }),
            );
            assertEquals(network.urls, []);
            assertEquals(installer.invocations, []);
            assertEquals(exit.codes, [1]);
            assertStringIncludes(
                output.errors.join("\n"),
                "Native Windows updates are not installed by the Unix shell installer",
            );
            assertStringIncludes(output.errors.join("\n"), "package manager or from the latest GitHub release");
        });
    },
);

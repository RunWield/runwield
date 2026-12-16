import { runtimeSourceArgs } from "../../test-support/runtime-source-args.ts";
import { decodeTextStream } from "../../test-support/decode-text-stream.ts";
import { readFile as fsReadFile, writeFile as fsWriteFile, mkdir as fsMkdir } from "node:fs/promises";
import { spawnNativeProcess } from "@runwield/resources/process";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { join } from "node:path";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { listProjectsFromDisk } from "@runwield/session-runtime/persistence/host";
import { startRemoteControlService } from "../cli/cmd/remote/control.ts";
import { laptopClipboardFixture } from "../cli/cmd/remote/testing/clipboard-test-fixture.ts";
import process from "node:process";

test(
    "production remote TUI ctrl-v previews laptop clipboard input before creating a transcript",
    { skip: (process.platform === "win32" ? "windows" : process.platform) !== "darwin" },
    async () => {
        await withRuntimeCommandFixture("remote-bootstrap-", async ({ homeDir, projectRoot }) => {
            const resources = join(homeDir, ".wld");
            const settings = JSON.parse(await fsReadFile(join(resources, "settings.json"), "utf8"));
            await fsWriteFile(
                join(resources, "settings.json"),
                JSON.stringify({
                    ...settings,
                    defaultProvider: "laptop-http",
                    defaultModel: "remote-model",
                }),
            );
            await fsWriteFile(
                join(resources, "models.json"),
                JSON.stringify({
                    providers: {
                        "laptop-http": {
                            api: "openai-completions",
                            apiKey: "laptop-only-secret",
                            baseUrl: "http://127.0.0.1:1/v1",
                            models: [
                                {
                                    id: "remote-model",
                                    name: "Remote Model",
                                    input: ["text", "image"],
                                    contextWindow: 10000,
                                    maxTokens: 1000,
                                },
                            ],
                        },
                    },
                }),
            );
            const remoteHome = join(homeDir, "remote-account");
            await fsMkdir(join(remoteHome, ".wld"), { recursive: true });
            const sentinel = "This remote profile must never be read";
            await fsWriteFile(join(remoteHome, ".wld", "settings.json"), sentinel);
            const baseDir = join(homeDir, "laptop-history");
            const store = openFileSessionStore({ baseDir });
            const identity = { buildId: "a".repeat(64), protocol: 1 };
            const hardware = await laptopClipboardFixture();
            await fsWriteFile(join(hardware.root, "remote-clipboard"), "none");
            const oldPath = process.env["PATH"];
            const oldClipboardMode = process.env["CLIPBOARD_MODE_PATH"];
            const oldClipboardPng = process.env["CLIPBOARD_PNG_PATH"];
            process.env["PATH"] = `${hardware.root}:${oldPath}`;
            process.env["CLIPBOARD_MODE_PATH"] = hardware.modePath;
            process.env["CLIPBOARD_PNG_PATH"] = join(hardware.root, "clipboard.png");
            const service = startRemoteControlService(
                identity,
                {
                    baseDir: store.path,
                    targetLabel: `host:${projectRoot}`,
                    target: {
                        host: {
                            hostname: "host.example",
                            user: "tester",
                            port: 22,
                            hostKeyFingerprint: "SHA256:fixture",
                        },
                        cwd: projectRoot,
                        home: remoteHome,
                        os: "Linux",
                        arch: "x86_64",
                        gitRoot: null,
                        gitDir: null,
                        gitCommonDir: null,
                        primaryRoot: null,
                        isWorktree: false,
                    },
                },
                "clipboard-bootstrap",
            );
            const entry = new URL("./remote-view-entry.ts", import.meta.url).href;
            const tui = new URL("./tui.ts", import.meta.url).href;
            const terminalModule = new URL("./testing/virtual-terminal.ts", import.meta.url).href;
            const script = join(homeDir, "bootstrap-child.ts");
            await fsWriteFile(
                script,
                `
import { runRemoteView } from ${JSON.stringify(entry)};
import { initTUIWithPair, RunWieldTui } from ${JSON.stringify(tui)};
import { VirtualTerminal } from ${JSON.stringify(terminalModule)};
const terminal = new VirtualTerminal({ columns: 120, rows: 30 });
initTUIWithPair({ terminal, tui: new RunWieldTui(terminal) });
let returned = false;
const running = runRemoteView().then(() => { returned = true; });
// The model footer renders before input handlers are installed; the empty-Project welcome renders after.
const deadline = Date.now() + 30_000;
while (!terminal.getScreenText().includes("Empty Project") && Date.now() < deadline && !returned) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await terminal.flush();
}
if (!terminal.getScreenText().includes("Empty Project")) {
    throw new Error("Remote editor did not become ready: " + terminal.getScreenText());
}
terminal.input("\\x16");
const pasteDeadline = Date.now() + 10_000;
while (!terminal.getScreenText().includes("[image/png]") && Date.now() < pasteDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await terminal.flush();
}
const imagePreviewed = terminal.getScreenText().includes("[image/png]");
terminal.typeText("Unsubmitted production prompt");
await new Promise((resolve) => setTimeout(resolve, 200));
await terminal.flush();
console.log(JSON.stringify({ returned, imagePreviewed, screen: terminal.getScreenText(), home: (await import(${JSON.stringify(
                    new URL("../../packages/resources/home.ts", import.meta.url).href,
                )})).getHomeDir() }));
await running;
console.log("RETURNED_AFTER_TERMINATION");
`,
            );
            let child: import("@runwield/resources/process").NativeProcess | undefined;
            try {
                for (const [path, body] of [
                    ["handshake", JSON.stringify(identity)],
                    ["readiness", ""],
                ]) {
                    const response = await fetch(`http://127.0.0.1:${service.port}/${path}`, {
                        method: "POST",
                        headers: { Authorization: `Bearer ${service.credential}` },
                        body,
                    });
                    await response.text();
                    assertEquals(response.ok, true);
                }
                child = spawnNativeProcess(process.execPath, {
                    args: runtimeSourceArgs([
                        "run",
                        "-A",
                        "--quiet",
                        "--config",
                        new URL("../../deno.json", import.meta.url).pathname,
                        script,
                    ]),
                    cwd: projectRoot,
                    env: {
                        HOME: remoteHome,
                        WLD_TEST_SANDBOX_HOME: remoteHome,
                        MNEMOTECA_DB_PATH: join(remoteHome, "memory.db"),
                        PI_IMAGE_PROTOCOL: "none",
                        CLIPBOARD_MODE_PATH: join(hardware.root, "remote-clipboard"),
                    },
                    stdin: "piped",
                    stdout: "piped",
                    stderr: "piped",
                });
                const writer = child.stdin.getWriter();
                await writer.write(
                    new TextEncoder().encode(
                        JSON.stringify({
                            review: {
                                socketPath: `/tmp/wld-remote-${"a".repeat(32)}/review.sock`,
                                origin: "http://127.0.0.1:43127",
                            },
                            connection: { port: service.port, credential: service.credential },
                            resources: {
                                globalRoot: resources,
                                personalOwner: { kind: "managed-remote", identity: homeDir },
                            },
                            memoryCollection: "clipboard-bootstrap",
                            cwd: projectRoot,
                            view: {
                                host: "host",
                                cwd: projectRoot,
                                status: "Connected",
                                trust: "Trusted",
                                readiness: "Ready",
                            },
                        }) + "\n",
                    ),
                );
                // Keep the terminal input pipe open during the normal interactive lifetime.
                const stderr = new Response(child.stderr).text();
                const reader = child.stdout.pipeThrough(decodeTextStream()).getReader();
                let timeout: ReturnType<typeof setTimeout> | undefined;
                let remainder = "";
                const reportLine = (async () => {
                    let buffered = "";
                    for (;;) {
                        const next = await reader.read();
                        if (next.done) throw new Error(`The remote TUI closed before reporting: ${await stderr}`);
                        buffered += next.value;
                        const lineEnd = buffered.indexOf("\n");
                        if (lineEnd >= 0) {
                            remainder = buffered.slice(lineEnd + 1);
                            return buffered.slice(0, lineEnd);
                        }
                    }
                })();
                const first = await Promise.race([
                    reportLine,
                    new Promise<never>(
                        (_, reject) => (timeout = setTimeout(() => reject(new Error("Bootstrap timeout")), 45_000)),
                    ),
                ]).finally(() => clearTimeout(timeout));
                const report = JSON.parse(first);
                assertEquals(report.returned, false);
                assertEquals(report.home, remoteHome);
                assertStringIncludes(report.screen, "laptop-http/remote-model");
                assertStringIncludes(report.screen, "Unsubmitted production prompt");
                assertEquals(report.imagePreviewed, true, report.screen);
                assertEquals(report.screen.includes("Cannot attach"), false);
                assertEquals(listProjectsFromDisk(baseDir), []);
                assertEquals(Array.from(readdirSync(baseDir, { withFileTypes: true })), []);
                assertEquals(await fsReadFile(join(remoteHome, ".wld", "settings.json"), "utf8"), sentinel);
                // Core bundled Skill materialization is a remote runtime cache, not a personal profile or transcript.
                assertEquals(
                    Array.from(readdirSync(join(remoteHome, ".wld"), { withFileTypes: true }))
                        .map((entry) => entry.name)
                        .sort(),
                    ["bundled-skills", "settings.json"],
                );
                child.kill("SIGTERM");
                while (true) {
                    const next = await reader.read();
                    if (next.done) break;
                    remainder += next.value;
                }
                assertEquals(remainder.includes("RETURNED_AFTER_TERMINATION"), false);
                reader.releaseLock();
                await writer.close();
                assertEquals((await child.status).code, 143, await stderr);
            } finally {
                try {
                    child?.kill("SIGKILL");
                } catch {
                    /* Already exited. */
                }
                await child?.status;
                await service.close();
                store.close();
                if (oldPath === undefined) delete process.env["PATH"];
                else process.env["PATH"] = oldPath;
                if (oldClipboardMode === undefined) delete process.env["CLIPBOARD_MODE_PATH"];
                else process.env["CLIPBOARD_MODE_PATH"] = oldClipboardMode;
                if (oldClipboardPng === undefined) delete process.env["CLIPBOARD_PNG_PATH"];
                else process.env["CLIPBOARD_PNG_PATH"] = oldClipboardPng;
                await hardware.close();
            }
        });
    },
);

import { rejects } from "node:assert/strict";
import { seedLaptopHelpers, writeRemoteHelperArtifacts } from "../../../../test-support/remote-helper-fixture.ts";
import { writeRuntimeExecutableFixture } from "../../../../test-support/runtime-executable-fixture.ts";
import { basename, delimiter } from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { runtimeSourceArgs } from "../../../../test-support/runtime-source-args.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { test } from "node:test";
import {
    chmod as fsChmod,
    copyFile as fsCopyFile,
    link as fsLink,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    readdir as fsReaddir,
    realpath as fsRealpath,
    rm as fsRm,
    stat as fsStat,
    symlink as fsSymlink,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import process from "node:process";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { fileURLToPath as fromFileUrl, pathToFileURL as toFileUrl } from "node:url";
import { join } from "node:path";
import { parseRemoteDestination } from "./index.ts";

const cli = fromFileUrl(new URL("../../cli.ts", import.meta.url));
const decoder = new TextDecoder();

interface CliResult {
    code: number;
    stdout: string;
    stderr: string;
}

interface OpenStdinCliResult extends CliResult {
    lossNoticeObservedAt: number | null;
    completedAt: number;
}

const lossNotice = "Remote connection lost. Closing this connection.";

interface RemoteFixture {
    artifact: string;
    local: string;
    remote: string;
    sshLog: string;
    run: (args: string[], proof?: string) => Promise<CliResult>;
    runWithOpenStdin: () => Promise<OpenStdinCliResult>;
    runWithTerminal: () => Promise<CliResult>;
}

/** Real CLI with disposable homes: POSIX runs remote Python; Windows uses a native SSH protocol boundary. */
async function withRemoteFixture(
    test: (fixture: RemoteFixture) => Promise<void>,
    connected = false,
    tagged = connected,
): Promise<void> {
    const root = await fsRealpath(await fsMkdtemp(join(tmpdir(), "runwield-fixture-")));
    try {
        const local = join(root, "local");
        const remote = join(root, "remote-home");
        const bin = join(root, "bin");
        const sshLog = join(root, "ssh-args");
        await Promise.all([fsMkdir(local), fsMkdir(remote), fsMkdir(bin)]);
        let executable = process.execPath;
        if (connected) {
            // The development artifact is discovered beside the running executable.
            // Keep that real build boundary entirely inside this disposable tree.
            executable = join(root, basename(process.execPath));
            await fsLink(process.execPath, executable).catch(async () => {
                await fsCopyFile(process.execPath, executable);
                await fsChmod(executable, 0o700);
            });
            const bytes = new TextEncoder().encode("remote fixture artifact\n");
            const artifact = join(root, "wld-x86_64-unknown-linux-gnu");
            await fsWriteFile(artifact, bytes);
            await fsWriteFile(
                `${artifact}.build.json`,
                JSON.stringify({
                    schema: 1,
                    protocol: 1,
                    buildId: "a".repeat(64),
                    target: "x86_64-unknown-linux-gnu",
                    version: "v1.2.3-rc.1",
                    sha256: createHash("sha256").update(bytes).digest("hex"),
                }),
            );
            await fsMkdir(join(local, ".wld"));
            const source = join(root, "ssh-connected.mjs");
            await fsWriteFile(
                source,
                `
import { existsSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2);
const readyFile = process.env.SSH_LOG + ".ready";
if (args[0] === "-G") {
    console.log("hostname remote.example\\nuser tester\\nport 22");
    process.exit(0);
}
if (args[0] === "-v") {
    if (args[1] !== "-o" || args[2] !== "ControlPath=none" || args[3] !== "-oFingerprintHash=sha256") process.exit(42);
    args.splice(0, 4);
    process.stderr.write("debug1: Server host key: ssh-ed25519 SHA256:fixture\\n");
}

if (args[0] === "-tt") {
    const helpers = readFileSync(process.env.SSH_LOG + ".helpers", "utf8").trim().split("\\n").map(line => JSON.parse(line));
    if (helpers.length !== 2 || helpers[0].files[0].name !== "cymbal" || helpers[1].files[0].name !== "ketch") throw new Error("Private helpers were not prepared");
    writeFileSync(process.env.SSH_LOG, JSON.stringify(args));
    if (!args.includes("ExitOnForwardFailure=yes") || !args.includes("remote-alias")) process.exit(42);
    process.stdout.write("REMOTE_SUPERVISOR_READY:/tmp/wld-remote-fixture/control.sock\\n");
    const deadline = Date.now() + 15000;
    while (!existsSync(readyFile)) {
        if (Date.now() > deadline) throw new Error("Private header never arrived");
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    process.stdout.write("REMOTE_CONNECTED\\n");
    if (process.env.SSH_TERMINAL_TEST === "1") {
        const size = () => execFileSync("stty", ["size"], { stdio: [0, "pipe", "pipe"] }).toString().trim();
        writeFileSync(process.env.SSH_LOG + ".initial-size", process.stdin.isTTY ? size() : "not a terminal");
        process.on("SIGWINCH", () => {
            writeFileSync(process.env.SSH_LOG + ".resized", size());
            process.exit(0);
        });
        setInterval(() => {}, 1000);
        await new Promise(() => {});
    }
    const lines = createInterface({ input: process.stdin });
    for await (const line of lines) {
        if (line !== "terminal-input") throw new Error("Unexpected terminal input");
        // Let the launcher start its next read, without delivering EOF to it.
        await new Promise(resolve => setTimeout(resolve, 100));
        const modeFile = process.env.SSH_LOG + ".mode";
        const mode = existsSync(modeFile) ? readFileSync(modeFile, "utf8").trim() : "default";
        if (mode === "health-loss-delayed-exit") {
            const header = JSON.parse(readFileSync(process.env.SSH_LOG + ".header", "utf8"));
            const response = await fetch("http://127.0.0.1:" + header.port + "/health", {
                method: "POST", headers: { Authorization: "Bearer " + header.credential },
            });
            if (!response.ok || (await response.json()).shutdown) throw new Error("Initial health reply failed");
            // Stop health traffic. Independently simulate SSH transport failure after
            // the real service has had time to detect three missed health periods.
            process.on("SIGTERM", () => {
                process.stdout.write("REMOTE_TRANSPORT_TERMINATING\\n");
                setTimeout(() => process.exit(143), 1500);
            });
            setTimeout(() => process.kill(process.pid, "SIGTERM"), 400);
            setInterval(() => {}, 1000);
        } else if (mode === "hold-without-shutdown") {
            process.stdout.write("REMOTE_NO_CLEANUP_RECEIPT\\n");
            setInterval(() => {}, 1000);
        } else if (mode === "shutdown-hold" || mode === "shutdown-exit-42") {
            const header = JSON.parse(readFileSync(process.env.SSH_LOG + ".header", "utf8"));
            const response = await fetch("http://127.0.0.1:" + header.port + "/shutdown", {
                method: "POST", headers: { Authorization: "Bearer " + header.credential },
            });
            const receipt = await response.json();
            if (!response.ok || receipt.shutdown !== true) throw new Error("Cleanup acknowledgement failed");
            writeFileSync(process.env.SSH_LOG + ".shutdown", "acknowledged");
            if (mode === "shutdown-exit-42") {
                process.stdout.write("REMOTE_CLEANUP_CONFIRMED\\n", () => process.exit(42));
            } else {
                // Open review forwards can outlive the completed remote client session.
                process.stdout.write("REMOTE_CLEANUP_CONFIRMED\\n");
                setInterval(() => {}, 1000);
            }
        } else {
            process.stdout.write("REMOTE_EXIT_AFTER_INPUT\\n", () => process.exit(0));
        }
        break;
    }
} else {
    if (args.length !== 4 || args[0] !== "-T" || args[1] !== "--" || args[2] !== "remote-alias") process.exit(42);
    const lines = createInterface({ input: process.stdin });
    for await (const line of lines) {
        const request = JSON.parse(line);
        if ("path" in request) {
            console.log(JSON.stringify({ ok: true, cwd: "/remote/home", home: "/remote/home", os: "Linux", arch: "x86_64", sshfs: true, fusermount3: true, fuseDevice: true, gitRoot: null, gitDir: null, gitCommonDir: null, primaryRoot: null, isWorktree: false }));
        } else if (request.kind === "helper") {
            appendFileSync(process.env.SSH_LOG + ".helpers", JSON.stringify(request) + "\\n");
            console.log(JSON.stringify({ ok: true, reused: true, path: "/remote/home/.cache/runwield/" + request.cacheParts.join("/") + "/" + request.files[0].name }));
        } else if ("sha256" in request) {
            console.log(JSON.stringify({ ok: true, reused: true, path: "/remote/home/.cache/runwield/runtime/" + request.buildId + "/" + request.target + "/" + request.sha256 + "/wld" }));
        } else {
            if (request.socket !== "/tmp/wld-remote-fixture/control.sock") throw new Error("Wrong private socket");
            const header = request.header;
            writeFileSync(process.env.SSH_LOG + ".header", JSON.stringify(header));
            for (const route of ["handshake", "readiness"]) {
                const response = await fetch("http://127.0.0.1:" + header.port + "/" + route, {
                    method: "POST", headers: { Authorization: "Bearer " + header.credential },
                    body: JSON.stringify({ buildId: header.buildId, protocol: header.protocol }),
                });
                if (!response.ok || (await response.json()).shutdown) throw new Error("Control handshake failed");
            }
            writeFileSync(readyFile, "authenticated");
        }
        process.exit(0);
    }
}
`,
            );
            await writeRuntimeExecutableFixture(join(bin, "ssh"), source);
        } else if (process.platform === "win32") {
            const source = join(root, "ssh.mjs");
            await fsWriteFile(
                source,
                `
import { writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
writeFileSync(process.env.SSH_LOG, args.join("\\n") + "\\n");
if (args[0] === "-G") {
    console.log("hostname remote.example\\nuser tester\\nport 22");
    process.exit(0);
}
if (args[0] === "-v") {
    if (args[1] !== "-o" || args[2] !== "ControlPath=none" || args[3] !== "-oFingerprintHash=sha256") process.exit(42);
    args.splice(0, 4);
    process.stderr.write("debug1: Server host key: ssh-ed25519 SHA256:fixture\\n");
}

if (args.length !== 4 || args[0] !== "-T" || args[1] !== "--") process.exit(42);
let input = "";
for await (const chunk of process.stdin) input += chunk.toString();
writeFileSync(process.env.SSH_LOG + ".json", input);
const request = JSON.parse(input);
let exists = false;
try { exists = statSync(join(process.env.REMOTE_HOME, request.path || "")).isDirectory(); } catch {}
if (!exists) { console.log(JSON.stringify({ ok: false, error: "Remote target is not an existing directory" })); process.exit(1); }
console.log(JSON.stringify({ ok: true, cwd: "/remote/home/" + (request.path || ""), home: "/remote/home", os: "Linux", arch: "x86_64", sshfs: true, fusermount3: true, fuseDevice: true, gitRoot: null, gitDir: null, gitCommonDir: null, primaryRoot: null, isWorktree: false }));
`,
            );
            await writeRuntimeExecutableFixture(join(bin, "ssh"), source);
        } else {
            // Only this SSH subprocess sees a Linux host. The resolver itself still
            // runs unchanged through the actual shell and Python interpreter.
            await fsWriteFile(
                join(root, "sitecustomize.py"),
                'import platform, shutil, os, stat\nplatform.system = lambda: "Linux"\nplatform.machine = lambda: "x86_64"\noriginal_which = shutil.which\nshutil.which = lambda name: "/usr/bin/" + name if name in ("sshfs", "fusermount3") else original_which(name)\noriginal_stat = os.stat\nos.stat = lambda path, *args, **kwargs: os.stat_result((stat.S_IFCHR, 0, 0, 0, 0, 0, 0, 0, 0, 0)) if path == "/dev/fuse" else original_stat(path, *args, **kwargs)\n',
            );
            await fsWriteFile(
                join(bin, "ssh"),
                `#!/bin/sh
printf '%s\\n' "$@" > "$SSH_LOG"
if [ "$1" = -G ]; then printf 'hostname remote.example\\nuser tester\\nport 22\\n'; exit 0; fi
[ "$1" = -v ] && [ "$2" = -o ] && [ "$3" = ControlPath=none ] || exit 42
shift 4
[ "$1" = -T ] && [ "$2" = -- ] && [ "$#" = 4 ] || exit 42
echo 'debug1: Server host key: ssh-ed25519 SHA256:fixture' >&2
HOME="$REMOTE_HOME" PYTHONPATH="$REMOTE_PYTHONPATH" export HOME PYTHONPATH
tee "$SSH_LOG.json" | /bin/sh -c "$4"
`,
            );
            await fsChmod(join(bin, "ssh"), 0o700);
        }
        // The source checkout has no compiled launcher identity. Supply only that
        // build boundary to the CLI subprocess, without writing into the checkout.
        const identity = join(root, "build-identity.js");
        await fsWriteFile(
            identity,
            `export const BUILD_ID = "${"a".repeat(64)}";\nexport const REMOTE_PROTOCOL_VERSION = 1;\n`,
        );
        // A development launcher requires a local Linux artifact, regardless of the release build version.
        const version = join(root, "version.js");
        await fsWriteFile(
            version,
            `export const VERSION = ${JSON.stringify(tagged ? "v1.2.3-rc.1" : "development")};\n`,
        );
        const preload = join(root, "build-boundary.ts");
        const helperArtifacts = connected ? await writeRemoteHelperArtifacts(join(root, "helper-artifacts")) : null;
        if (helperArtifacts) await seedLaptopHelpers(join(root, "helper-artifacts"), local, helperArtifacts.pins);
        const replacements = {
            ...(helperArtifacts
                ? {
                      [fromFileUrl(new URL("../../../../packaging/remote/tested-dependencies.json", import.meta.url))]:
                          helperArtifacts.manifestPath,
                  }
                : {}),
            [fromFileUrl(new URL("../../../../packages/resources/build-identity.ts", import.meta.url))]: identity,
        };
        await fsWriteFile(
            preload,
            `import { plugin } from "bun";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
const replacements = ${JSON.stringify(replacements)};
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => String(input).startsWith("https://github.com/gandazgul/runwield/releases/download/")
    ? Promise.resolve(new Response("Unpublished release", { status: 404 }))
    : realFetch(input, init);
plugin({ name: "fixture-build-boundary", setup(build) {
    build.onLoad({ filter: /[\\\\/]packages[\\\\/]resources[\\\\/](?:build-identity|version)[.]ts$/ }, ({ path }) => ({
        contents: readFileSync(path.endsWith("version.ts") ? ${JSON.stringify(version)} : ${JSON.stringify(identity)}, "utf8"),
        loader: "js",
    }));
    build.onResolve({ filter: /tested-dependencies\\.json$/ }, ({ path, importer }) => {
        const target = resolve(dirname(importer), path);
        const replacement = replacements[target];
        if (replacement) return { path: replacement };
    });
}});
`,
        );
        const cliArgs = (args: string[]) => [
            "run",
            "--preload",
            preload,
            ...runtimeSourceArgs(["run", "-A", cli, "remote", ...args]).slice(1),
        ];
        const cliEnv = (proof?: string) => ({
            ...process.env,
            HOME: local,
            WLD_TEST_SANDBOX_HOME: local,
            MNEMOTECA_DB_PATH: join(local, "mnemoteca.db"),
            PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
            SSH_LOG: sshLog,
            REMOTE_HOME: remote,
            REMOTE_PYTHONPATH: root,
            WLD_REMOTE_TEST_HEALTH_PERIOD_MS: "100",
            WLD_REMOTE_TEST_SHUTDOWN_GRACE_MS: "2500",
            ...(proof === undefined ? {} : { WLD_REMOTE_MODEL_PROOF: proof }),
        });
        await test({
            artifact: join(root, "wld-x86_64-unknown-linux-gnu"),
            local,
            remote,
            sshLog,
            run: async (args, proof) => {
                const output = await captureForegroundProcess(executable, {
                    args: cliArgs(args),
                    cwd: local,
                    env: cliEnv(proof),
                });
                return {
                    code: output.code,
                    stdout: decoder.decode(output.stdout),
                    stderr: decoder.decode(output.stderr),
                };
            },
            runWithTerminal: async () => {
                const program = String.raw`import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 54, 180, 0, 0))
child = subprocess.Popen(json.loads(sys.argv[1]), stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
output = b''
try:
    deadline = time.monotonic() + 20
    while not os.path.exists(os.environ['SSH_LOG'] + '.initial-size'):
        if time.monotonic() > deadline: raise RuntimeError('initial size timeout: ' + repr(output))
        if select.select([master], [], [], .05)[0]: output += os.read(master, 65536)
    fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack('HHHH', 62, 212, 0, 0))
    os.kill(child.pid, signal.SIGWINCH)
    deadline = time.monotonic() + 3
    while not os.path.exists(os.environ['SSH_LOG'] + '.resized'):
        if time.monotonic() > deadline: break
        time.sleep(.02)
    initial = open(os.environ['SSH_LOG'] + '.initial-size').read()
    resized = open(os.environ['SSH_LOG'] + '.resized').read() if os.path.exists(os.environ['SSH_LOG'] + '.resized') else 'no resize'
    print(json.dumps([initial, resized]))
finally:
    if child.poll() is None: child.terminate()
    try: child.wait(timeout=8)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()
    os.close(master)
`;
                const output = await captureForegroundProcess("python3", {
                    args: ["-c", program, JSON.stringify([executable, ...cliArgs(["remote-alias"])])],
                    cwd: local,
                    env: { ...cliEnv(), SSH_TERMINAL_TEST: "1" },
                });
                return {
                    code: output.code,
                    stdout: decoder.decode(output.stdout),
                    stderr: decoder.decode(output.stderr),
                };
            },
            runWithOpenStdin: async () => {
                const child = spawn(executable, cliArgs(["remote-alias"]), {
                    cwd: local,
                    env: cliEnv(),
                    stdio: ["pipe", "pipe", "pipe"],
                });
                let stdout = "";
                let stderr = "";
                let lossNoticeObservedAt: number | null = null;
                let sent = false;
                child.stdout.setEncoding("utf8");
                child.stderr.setEncoding("utf8");
                child.stdout.on("data", (chunk: string) => {
                    stdout += chunk;
                    if (!sent && stdout.includes("REMOTE_CONNECTED")) {
                        sent = true;
                        child.stdin.write("terminal-input\n");
                    }
                });
                child.stderr.on("data", (chunk: string) => {
                    stderr += chunk;
                    if (lossNoticeObservedAt === null && stderr.includes(lossNotice)) {
                        lossNoticeObservedAt = performance.now();
                    }
                });
                child.stdin.on("error", () => {});
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                    const result = await Promise.race([
                        new Promise<OpenStdinCliResult>((resolve, reject) => {
                            child.once("error", reject);
                            child.once("close", (code) =>
                                resolve({
                                    code: code ?? -1,
                                    stdout,
                                    stderr,
                                    lossNoticeObservedAt,
                                    completedAt: performance.now(),
                                }),
                            );
                        }),
                        new Promise<never>((_, reject) => {
                            timer = setTimeout(
                                () =>
                                    reject(
                                        new Error(`Remote CLI failed to exit with stdin open: ${stderr}\n${stdout}`),
                                    ),
                                30000,
                            );
                        }),
                    ]);
                    assertEquals(sent, true, "the terminal input pump must run before SSH exits");
                    assertEquals(child.stdin.writableEnded, false, "parent must not supply stdin EOF");
                    return result;
                } finally {
                    clearTimeout(timer);
                    if (child.exitCode === null && child.signalCode === null) {
                        child.kill("SIGTERM");
                        await new Promise<void>((resolve) => {
                            const killTimer = setTimeout(() => child.kill("SIGKILL"), 6000);
                            child.once("close", () => {
                                clearTimeout(killTimer);
                                resolve();
                            });
                        });
                    }
                    child.stdin.destroy();
                }
            },
        });
    } finally {
        await fsRm(root, { recursive: true });
    }
}

test("remote destination separates a directory from an SSH host without changing the host", () => {
    assertEquals(parseRemoteDestination("alias"), { host: "alias", path: null });
    assertEquals(parseRemoteDestination("user@alias:~/repo:branch"), { host: "user@alias", path: "~/repo:branch" });
    assertEquals(parseRemoteDestination("[2001:db8::1]:/srv/repo"), { host: "[2001:db8::1]", path: "/srv/repo" });
    assertEquals(parseRemoteDestination("alias:"), { host: "alias", path: null });
});

test("remote CLI help and invalid arity do not contact SSH", async () => {
    await withRemoteFixture(async ({ run, sshLog }) => {
        const help = await run(["--help"]);
        assertEquals(help.code, 0);
        assertStringIncludes(help.stdout, "Usage: wld remote <ssh-host>");
        const missing = await run([]);
        assertEquals(missing.code, 0);
        assertStringIncludes(missing.stdout, "wld remote sessions");
        assertStringIncludes(help.stdout, "wld remote sessions");
        const excess = await run(["alias", "other"]);
        assertEquals(excess.code, 1);
        assertEquals(await exists(sshLog), false);
    });
});

test("source remote help works without a generated identity and connection explains the build step", async () => {
    const root = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
    try {
        const fixtureResources = join(root, "fixture-resources");
        const fixtureNodeModules = join(root, "node_modules");
        const repositoryModules = fromFileUrl(new URL("../../../../node_modules", import.meta.url));
        const repositoryResources = fromFileUrl(new URL("../../../../packages/resources", import.meta.url));
        for (const path of ["apps/cli/cmd/remote", "scripts", "packaging/remote"]) {
            await fsMkdir(join(root, path), { recursive: true });
        }
        for (const path of [
            "apps/cli/cmd/remote/index.ts",
            "apps/cli/cmd/remote/runtime.ts",
            "apps/cli/cmd/remote/target.ts",
            "apps/cli/cmd/remote/host-prerequisites.ts",
            "apps/cli/cmd/remote/control.ts",
            "apps/cli/cmd/remote/release-artifact.ts",
            "apps/cli/cmd/remote/helpers.ts",
            "packaging/remote/tested-dependencies.json",
            "apps/cli/cmd/remote/sftp-mount.ts",
            "apps/cli/cmd/remote/model-proof-config.ts",
            "scripts/build-metadata.ts",
        ])
            await fsCopyFile(path, join(root, path));

        await fsMkdir(fixtureResources);
        for (const name of await fsReaddir(repositoryResources)) {
            if (name === "build-identity.ts" || name === "node_modules") continue;
            const path = join(repositoryResources, name);
            await fsSymlink(
                path,
                join(fixtureResources, name),
                (await fsStat(path)).isDirectory() ? "junction" : "file",
            );
        }
        await fsMkdir(join(fixtureNodeModules, "@runwield"), { recursive: true });
        for (const name of await fsReaddir(repositoryModules)) {
            if (name === "@runwield") continue;
            const path = join(repositoryModules, name);
            await fsSymlink(
                path,
                join(fixtureNodeModules, name),
                (await fsStat(path)).isDirectory() ? "junction" : "file",
            );
        }
        for (const name of await fsReaddir(join(repositoryModules, "@runwield"))) {
            const path = name === "resources" ? fixtureResources : join(repositoryModules, "@runwield", name);
            await fsSymlink(path, join(fixtureNodeModules, "@runwield", name), "junction");
        }

        const module = await import(toFileUrl(join(root, "apps/cli/cmd/remote/index.ts")).href);
        const originalLog = console.log;
        let help = "";
        try {
            console.log = (message: string) => {
                help = message;
            };
            await module.runRemoteCommand(["--help"]);
        } finally {
            console.log = originalLog;
        }
        assertStringIncludes(help, "Usage: wld remote");
        await rejects(() => module.runRemoteCommand(["example"]), /bun run compile --output bin\/wld/);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("remote CLI refuses malformed LIVE proof before contacting SSH", async () => {
    await withRemoteFixture(async ({ run, sshLog }) => {
        for (const proof of [
            "",
            "{}",
            "not-json",
            '{"provider":"p","modelId":"m","sentinelFile":"../secret"}',
            '{"provider":"p","modelId":"m","sentinelFile":"/tmp/secret"}',
        ]) {
            const result = await run(["alias"], proof);
            assertEquals(result.code, 1);
            assertStringIncludes(result.stderr, "Invalid WLD_REMOTE_MODEL_PROOF");
            assertEquals(await exists(sshLog), false);
        }
    });
});

test("remote CLI rejects malformed and option-like hosts before invoking SSH", async () => {
    await withRemoteFixture(async ({ run, sshLog }) => {
        for (const destination of ["", "-oProxyCommand=bad", "-oBad:/repo", ":/repo", "alias name", "[unfinished"]) {
            const result = await run([destination]);
            assertEquals(result.code, 1);
            assertStringIncludes(result.stderr, "Invalid SSH destination");
            assertEquals(await exists(sshLog), false);
        }
    });
});

test("remote CLI resolves a host home without initializing a local project and requires a built artifact", async () => {
    await withRemoteFixture(async ({ run, local, remote, sshLog }) => {
        const result = await run(["remote-alias"]);
        assertEquals(result.code, 1);
        assertStringIncludes(result.stderr, "Missing x86_64-unknown-linux-gnu artifact");
        assertStringIncludes(result.stderr, "bun run compile --target x86_64-unknown-linux-gnu");
        assertEquals((await fsReadFile(sshLog, "utf8")).split("\n").slice(0, 7), [
            "-v",
            "-o",
            "ControlPath=none",
            "-oFingerprintHash=sha256",
            "-T",
            "--",
            "remote-alias",
        ]);
        assertEquals(await exists(join(local, ".wld")), false);
        assertEquals(await exists(join(local, ".git")), false);
        assertEquals(await exists(join(remote, ".cache")), false);
    });
});

test("remote CLI keeps shell metacharacters in the target path literal", async () => {
    await withRemoteFixture(async ({ run, remote, sshLog }) => {
        const name = "space ' $(touch BAD); folder";
        await fsMkdir(join(remote, name));
        const result = await run([`remote-alias:${name}`]);
        // POSIX executes the real resolver; Windows checks the laptop dispatch/protocol boundary.
        assertStringIncludes(result.stderr, "Missing x86_64-unknown-linux-gnu artifact");
        assertEquals(await exists(join(remote, "BAD")), false);
        const sshArgs = await fsReadFile(sshLog, "utf8");
        assertEquals(sshArgs.includes(name), false);
        assertEquals(JSON.parse(await fsReadFile(sshLog + ".json", "utf8")), { path: name });
    });
});

test("remote CLI reports an absent remote directory before artifact setup", async () => {
    await withRemoteFixture(async ({ run, remote }) => {
        const result = await run(["remote-alias:missing"]);
        assertEquals(result.code, 1);
        assertStringIncludes(result.stderr, "Remote target is not an existing directory");
        assertEquals(await exists(join(remote, ".cache")), false);
    });
});

async function exists(path: string): Promise<boolean> {
    return await fsStat(path).then(
        () => true,
        () => false,
    );
}

test("remote CLI uses a local bundle for an unpublished release and exits with terminal stdin open", async () => {
    await withRemoteFixture(async ({ runWithOpenStdin, sshLog }) => {
        const result = await runWithOpenStdin();
        assertEquals(result.code, 0, result.stderr);
        assertStringIncludes(result.stdout, "REMOTE_EXIT_AFTER_INPUT");
        assertEquals(await fsReadFile(sshLog + ".ready", "utf8"), "authenticated");
        const args: string[] = JSON.parse(await fsReadFile(sshLog, "utf8"));
        assertEquals(args.filter((arg) => arg === "-L").length, 1);
        const forward = args[args.indexOf("-L") + 1];
        const match = /^127\.0\.0\.1:([1-9]\d*):(\/tmp\/wld-remote-[a-f0-9]{32})\/review\.sock$/.exec(forward);
        assertEquals(match !== null, true, forward);
        if (!match) throw new Error("Missing loopback review forward");
        const port = Number(match[1]);
        assertEquals(port <= 65535, true);
        assertEquals(Buffer.byteLength(`${match[2]}/review.sock`) < 100, true);
        assertStringIncludes(args.at(-1) ?? "", `--remote-supervisor `);
        assertEquals((args.at(-1) ?? "").endsWith(` ${match[2]}`), true);
        const header = JSON.parse(await fsReadFile(sshLog + ".header", "utf8"));
        assertEquals(header.reviewPort, port);
    }, true);
});

test("remote CLI succeeds after confirmed cleanup when owned SSH review forwards stay open", async () => {
    await withRemoteFixture(async ({ runWithOpenStdin, sshLog }) => {
        await fsWriteFile(sshLog + ".mode", "shutdown-hold");
        const result = await runWithOpenStdin();
        assertEquals(await fsReadFile(sshLog + ".ready", "utf8"), "authenticated");
        assertEquals(await fsReadFile(sshLog + ".shutdown", "utf8"), "acknowledged");
        assertStringIncludes(result.stdout, "REMOTE_CLEANUP_CONFIRMED");
        assertEquals(result.code, 0, result.stderr + "\n" + result.stdout);
        assertEquals(result.stderr.includes(lossNotice), false, result.stderr);
    }, true);
});

test("remote CLI reports health loss before slow SSH teardown completes", async () => {
    await withRemoteFixture(async ({ runWithOpenStdin, sshLog }) => {
        await fsWriteFile(sshLog + ".mode", "health-loss-delayed-exit");
        const result = await runWithOpenStdin();
        assertEquals(result.code, 1, result.stderr);
        assertStringIncludes(result.stdout, "REMOTE_TRANSPORT_TERMINATING");
        assertStringIncludes(result.stderr, "Remote connection ended: 143");
        assertStringIncludes(result.stderr, lossNotice);
        if (result.lossNoticeObservedAt === null) throw new Error("No health-loss notice was observed");
        const pendingMs = result.completedAt - result.lossNoticeObservedAt;
        assertEquals(
            pendingMs >= 1000,
            true,
            `Health-loss notice must precede completion by at least 1s; got ${pendingMs}ms`,
        );
    }, true);
});

test("remote CLI still fails when SSH exits 42 after confirmed cleanup", async () => {
    await withRemoteFixture(async ({ runWithOpenStdin, sshLog }) => {
        await fsWriteFile(sshLog + ".mode", "shutdown-exit-42");
        const result = await runWithOpenStdin();
        assertEquals(await fsReadFile(sshLog + ".ready", "utf8"), "authenticated");
        assertEquals(await fsReadFile(sshLog + ".shutdown", "utf8"), "acknowledged");
        assertStringIncludes(result.stdout, "REMOTE_CLEANUP_CONFIRMED");
        assertEquals(result.code, 1, result.stderr + "\n" + result.stdout);
        assertStringIncludes(result.stderr, "Remote connection ended: 42");
    }, true);
});

test("remote CLI fails when SSH forwards remain open without a remote cleanup receipt", async () => {
    await withRemoteFixture(async ({ runWithOpenStdin, sshLog }) => {
        await fsWriteFile(sshLog + ".mode", "hold-without-shutdown");
        const result = await runWithOpenStdin();
        assertEquals(await fsReadFile(sshLog + ".ready", "utf8"), "authenticated");
        assertStringIncludes(result.stdout, "REMOTE_NO_CLEANUP_RECEIPT");
        assertEquals(result.code, 1, result.stderr + "\n" + result.stdout);
        assertStringIncludes(result.stderr, "Remote connection ended: 137");
    }, true);
});

test("remote sessions reads empty laptop history before identity, proof, or SSH setup", async () => {
    await withRemoteFixture(async ({ run, local, sshLog }) => {
        const result = await run(["sessions"], "malformed-proof-must-not-be-read");
        assertEquals(result.code, 0, result.stderr);
        assertStringIncludes(result.stdout, "No saved remote Sessions.");
        assertEquals(await exists(sshLog), false);
        assertEquals(await exists(join(local, ".wld")), false);
    });
});

test("a host alias named sessions remains reachable with a colon", async () => {
    await withRemoteFixture(async ({ run, sshLog }) => {
        const result = await run(["sessions:"]);
        assertStringIncludes(result.stderr, "Missing x86_64-unknown-linux-gnu artifact");
        assertStringIncludes(await fsReadFile(sshLog, "utf8"), "sessions");
    });
});
test("remote CLI without a local bundle downloads only its exact release tag", async () => {
    await withRemoteFixture(
        async ({ run }) => {
            const result = await run(["remote-alias"]);
            assertEquals(result.code, 1);
            assertStringIncludes(result.stderr, "releases/download/v1.2.3-rc.1/wld-v1.2.3-rc.1-linux-x64.tar.gz");
            assertStringIncludes(result.stderr, "HTTP 404");
        },
        false,
        true,
    );
});

test("remote CLI rejects a local release bundle with a different build identity", async () => {
    await withRemoteFixture(async ({ run, artifact }) => {
        const metadata = JSON.parse(await fsReadFile(`${artifact}.build.json`, "utf8"));
        await fsWriteFile(`${artifact}.build.json`, JSON.stringify({ ...metadata, buildId: "b".repeat(64) }));
        const result = await run(["remote-alias"]);
        assertEquals(result.code, 1);
        assertStringIncludes(result.stderr, "Remote artifact does not match launcher build");
    }, true);
});

test("remote CLI rejects a local release bundle with changed executable bytes", async () => {
    await withRemoteFixture(async ({ run, artifact }) => {
        await fsWriteFile(artifact, "changed runtime");
        const result = await run(["remote-alias"]);
        assertEquals(result.code, 1);
        assertStringIncludes(result.stderr, "checksum");
    }, true);
});

test(
    "remote SSH uses the full terminal size at startup and after resize",
    { skip: process.platform === "win32" },
    async () => {
        await withRemoteFixture(async ({ runWithTerminal }) => {
            const result = await runWithTerminal();
            assertEquals(result.code, 0, result.stderr);
            assertEquals(JSON.parse(result.stdout), ["54 180", "62 212"]);
        }, true);
    },
);

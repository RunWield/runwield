import { projects, type ProjectLaunchContext } from "@runwield/projects";
import { test } from "node:test";
import { equal, match, notEqual, ok } from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { Terminal, spawn as spawnPty } from "bun";
import { Text } from "@earendil-works/pi-tui";
import { withProcessGlobalTestLock } from "../../process-global-lock.ts";
import { VirtualTerminal } from "../../../apps/tui/testing/virtual-terminal.ts";
import { RunWieldTui, initTUIWithPair, stopTUI } from "../../../apps/tui/tui.ts";
import { admitProjectWithIdentityChoice } from "../../../apps/tui/project-identity-entry.ts";
import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";

const fixture = defineCommittedGitFixture();
interface InteractiveResult {
    output: string;
    sawPrompt: boolean;
}
interface InteractiveOptions {
    env?: NodeJS.ProcessEnv;
    expectedExitCode?: number;
}
async function runInteractive(
    root: string,
    home: string,
    keys: string,
    options: InteractiveOptions = {},
): Promise<InteractiveResult> {
    let output = "";
    let sawPrompt = false;
    const terminal = new Terminal({
        cols: 140,
        rows: 30,
        data(term, bytes) {
            output += Buffer.from(bytes).toString();
            if (
                !sawPrompt &&
                output.includes("matches known Projects") &&
                output.includes("Create a separate Project")
            ) {
                sawPrompt = true;
                term.write(keys);
            }
        },
    });
    const cli = fileURLToPath(new URL("../../../apps/cli/cli.ts", import.meta.url));
    const command = [process.execPath, "--no-env-file", "--no-install", cli, "plans", "doctor"];
    const child = spawnPty(command, {
        cwd: root,
        terminal,
        env: {
            ...process.env,
            HOME: home,
            WLD_TEST_SANDBOX_HOME: home,
            BUN_FEATURE_FLAG_NO_ORPHANS: "0",
            ...options.env,
        },
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
        const code = await Promise.race([
            child.exited,
            new Promise<never>((_resolve, reject) => {
                deadline = setTimeout(
                    () => reject(new Error(`Interactive identity entry timed out:\n${output}`)),
                    10000,
                );
            }),
        ]);
        equal(code, options.expectedExitCode ?? 0, output);
        return { output, sawPrompt };
    } finally {
        clearTimeout(deadline);
        child.kill("SIGKILL");
        terminal.close();
    }
}

test(
    "real terminal clone selector accepts, declines, cancels, and remembers explicit decisions",
    {
        skip: process.platform === "win32" ? "POSIX PTY acceptance" : false,
        timeout: 40000,
    },
    async () => {
        const home = await mkdtemp(join(tmpdir(), "identity-interactive-"));
        const source = await fixture.checkout();
        const context: ProjectLaunchContext = {
            executionAccountHome: home,
            personalOwner: { kind: "execution-account", identity: home },
        };
        try {
            const roots = ["known", "linked", "separate", "canceled"].map((name) => join(home, name));
            for (const root of roots) await git(source, ["clone", source, root]);
            const original = await projects.checkout.admit(roots[0], { context });
            if (original.kind !== "existing") throw new Error(JSON.stringify(original));
            ok((await runInteractive(roots[1], home, "\x1b[B\x1b[B\r")).sawPrompt);
            const linked = projects.checkout.inspect(roots[1], { context });
            if (linked.kind !== "existing") throw new Error(JSON.stringify(linked));
            equal(linked.identity.projectId, original.identity.projectId);
            notEqual(linked.identity.repositoryId, original.identity.repositoryId);
            ok((await runInteractive(roots[2], home, "\x1b[B\r")).sawPrompt);
            const separate = projects.checkout.inspect(roots[2], { context });
            if (separate.kind !== "existing") throw new Error(JSON.stringify(separate));
            notEqual(separate.identity.projectId, original.identity.projectId);
            ok((await runInteractive(roots[3], home, "\r")).sawPrompt);
            equal(projects.checkout.inspect(roots[3], { context }).kind, "pending");
            equal((await runInteractive(roots[1], home, "\r")).sawPrompt, false);
            equal((await runInteractive(roots[2], home, "\r")).sawPrompt, false);
        } finally {
            await rm(home, { recursive: true, force: true });
            await rm(source, { recursive: true, force: true });
        }
    },
);

test(
    "a manual SSH Plan selector uses its mount even when the execution account has a matching Project",
    { skip: process.platform !== "linux" },
    async () => {
        const remote = await mkdtemp(join(tmpdir(), "identity-shell-mount-"));
        const source = await fixture.checkout();
        const remoteContext: ProjectLaunchContext = {
            executionAccountHome: remote,
            personalOwner: { kind: "execution-account", identity: remote },
        };
        try {
            const known = join(remote, "known");
            const pending = join(remote, "pending");
            for (const root of [known, pending]) await git(source, ["clone", source, root]);
            const local = await projects.checkout.admit(known, { context: remoteContext });
            ok(local.kind === "existing");
            equal(projects.checkout.inspect(pending, { context: remoteContext }).kind, "pending");
            const result = await runInteractive(pending, remote, "\r", {
                env: { WLD_PERSONAL_STORE_ROOT: "/proc", WLD_PERSONAL_STORE_OWNER: "/laptop/account" },
                expectedExitCode: 1,
            });
            equal(result.sawPrompt, false, result.output);
            match(result.output, /\/proc\/projects/);
            equal(projects.storage.inspect(pending, { context: remoteContext }).length, 0);
        } finally {
            await rm(remote, { recursive: true, force: true });
            await rm(source, { recursive: true, force: true });
        }
    },
);

test("canceling clone admission inside an open TUI restores editor focus without writing a decision", async () => {
    await withProcessGlobalTestLock(async () => {
        const home = await mkdtemp(join(tmpdir(), "identity-tui-focus-"));
        const source = await fixture.checkout();
        const priorHome = process.env.HOME;
        const priorSandboxHome = process.env.WLD_TEST_SANDBOX_HOME;
        try {
            process.env.HOME = home;
            process.env.WLD_TEST_SANDBOX_HOME = home;
            const known = join(home, "known");
            const pending = join(home, "pending");
            for (const root of [known, pending]) await git(source, ["clone", source, root]);
            equal((await projects.checkout.admit(known)).kind, "existing");
            const before = await readFile(join(pending, ".git", "config"), "utf8");
            const terminal = new VirtualTerminal({ columns: 120, rows: 30 });
            const tui = new RunWieldTui(terminal);
            initTUIWithPair({ terminal, tui });
            const editor = new Text("Existing editor", 0, 0);
            tui.addChild(editor);
            tui.setFocus(editor);
            const admission = admitProjectWithIdentityChoice(pending);
            const deadline = Date.now() + 5000;
            while (!terminal.getScreenText().includes("matches known Projects") && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 10));
                await terminal.flush();
            }
            ok(terminal.getScreenText().includes("matches known Projects"));
            terminal.input("\x1b");
            equal(await admission, false);
            equal(tui.getFocusedComponent(), editor);
            equal(projects.checkout.inspect(pending).kind, "pending");
            equal(await readFile(join(pending, ".git", "config"), "utf8"), before);
        } finally {
            stopTUI();
            if (priorHome === undefined) delete process.env.HOME;
            else process.env.HOME = priorHome;
            if (priorSandboxHome === undefined) delete process.env.WLD_TEST_SANDBOX_HOME;
            else process.env.WLD_TEST_SANDBOX_HOME = priorSandboxHome;
            await rm(home, { recursive: true, force: true });
            await rm(source, { recursive: true, force: true });
        }
    });
});

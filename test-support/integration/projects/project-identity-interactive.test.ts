import { projects, ProjectChoiceRequiredError } from "@runwield/projects";
import { test } from "node:test";
import { equal, notEqual, ok, rejects, throws } from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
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
async function runInteractive(root: string, home: string, keys: string): Promise<InteractiveResult> {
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
    const command = [process.execPath, "--no-env-file", "--no-install", cli, "plans", "list"];
    const child = spawnPty(command, {
        cwd: root,
        terminal,
        env: {
            ...process.env,
            HOME: home,
            WLD_TEST_SANDBOX_HOME: home,
            BUN_FEATURE_FLAG_NO_ORPHANS: "0",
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
        equal(code, 0, output);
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
        const home = getHomeDir();
        const source = await fixture.checkout();
        const [known, other, linked, separate, canceled] = ["known", "other", "linked", "separate", "canceled"].map(
            (name) => join(home, name),
        );
        try {
            for (const root of [known, other, linked, separate, canceled]) await git(source, ["clone", source, root]);
            const choices = await ambiguousProjects(known, other, linked, separate, canceled);
            ok((await runInteractive(linked, home, "\x1b[B\x1b[B\r")).sawPrompt);
            const selected = projects.inspect(linked);
            ok(selected);
            ok(choices.includes(selected.id));
            ok((await runInteractive(separate, home, "\x1b[B\r")).sawPrompt);
            const fresh = projects.inspect(separate);
            ok(fresh);
            ok(!choices.includes(fresh.id));
            notEqual(fresh.id, selected.id);
            ok((await runInteractive(canceled, home, "\r")).sawPrompt);
            throws(() => projects.inspect(canceled), ProjectChoiceRequiredError);
            await rejects(readFile(join(canceled, ".wld", "project.json")), { code: "ENOENT" });
            for (const root of [linked, separate]) equal((await runInteractive(root, home, "\r")).sawPrompt, false);
        } finally {
            await rm(source, { recursive: true, force: true });
        }
    },
);

async function ambiguousProjects(known: string, other: string, ...clones: string[]) {
    const uri = "https://example.org/project/" + crypto.randomUUID();
    const ids: string[] = [];
    for (const root of [known, other]) {
        await git(root, ["remote", "remove", "origin"]);
        ids.push((await projects.open(root)).id);
        await git(root, ["remote", "add", "origin", uri]);
        await projects.open(root);
    }
    for (const root of clones) await git(root, ["remote", "set-url", "origin", uri]);
    return ids;
}

test("canceling clone admission inside an open TUI restores editor focus without writing a decision", async () => {
    await withProcessGlobalTestLock(async () => {
        const home = await mkdtemp(join(tmpdir(), "identity-tui-focus-"));
        const source = await fixture.checkout();
        const priorHome = getHomeDir();
        const priorSandboxHome = process.env.WLD_TEST_SANDBOX_HOME;
        try {
            process.env.HOME = home;
            process.env.WLD_TEST_SANDBOX_HOME = home;
            const known = join(home, "known");
            const pending = join(home, "pending");
            const other = join(home, "other");
            for (const root of [known, other, pending]) await git(source, ["clone", source, root]);
            await ambiguousProjects(known, other, pending);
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
            throws(() => projects.inspect(pending), ProjectChoiceRequiredError);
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

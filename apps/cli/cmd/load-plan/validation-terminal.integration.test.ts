import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";
import { fauxAssistantMessage, fauxToolCall, fauxText } from "@earendil-works/pi-ai";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { projects, projectGit } from "@runwield/projects";
import { NO_OPEN_BROWSER_PORT } from "@runwield/resources/browser";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { createInteractiveTuiComposition } from "../../../tui/interactive-tui-composition.ts";
import { VirtualTerminal } from "../../../tui/testing/virtual-terminal.ts";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { runLoadPlanCommand } from "./index.ts";

async function see(terminal: VirtualTerminal, label: string) {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
        await terminal.flush();
        const screen = terminal.getScreenText();
        if (screen.includes(label)) return screen;
        await Bun.sleep(20);
    }
    throw new Error(`Failed to see ${label}. Screen:\n${terminal.getScreenText()}`);
}

// The outer timeout covers all six validation runs and both terminal sessions.
test("CORE-VAL-4: terminal keys dismiss and reload an exhausted child before authorizing repair", async () => {
    await withRuntimeCommandFixture("manual-validation-child-", async (fixture) => {
        const { projectRoot: root, alternateRoot } = fixture;
        const git = (cwd: string, ...args: string[]) =>
            execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
        process.chdir(root);
        git(root, "init", "-q", "-b", "main");
        git(root, "config", "user.email", "test@example.invalid");
        git(root, "config", "user.name", "Test");
        await writeFile(join(root, "feature.txt"), "base\n");
        git(root, "add", "feature.txt");
        git(root, "commit", "-qm", "Base");
        const project = await projects.open(root);
        const { plans } = openPlanStore(project);
        const epic = await plans.write({ name: "example", type: "epic", body: "# Fixture Epic" });
        const child = await plans.write({ name: "child", parentId: epic.id, body: "# Fixture child" });
        const writer = await plans.lock(child.id, "seed the manual fixture");
        await plans.approve(child.id, approvalHash(child.body), writer);
        const worktree = await projectGit.prepareWorktree(project, child.id, "main");
        await plans.start(writer, undefined, {
            mode: "worktree",
            baseBranch: "main",
            baseCommit: git(root, "rev-parse", "HEAD"),
            baselineTree: git(root, "rev-parse", "HEAD^{tree}"),
        });
        await writeFile(join(worktree.path, "feature.txt"), "feature\n");
        git(worktree.path, "commit", "-qam", "Implement");
        await plans.advance(writer, { type: "implement", commit: git(worktree.path, "rev-parse", "HEAD") });
        const invocations = join(alternateRoot, "invocations");
        const pass = join(alternateRoot, "allow-pass");
        await workflowValidationCommand.save(
            root,
            `echo run >> '${invocations}'; echo CI-failure-$(wc -l < '${invocations}' | tr -d ' '); test -f '${pass}'`,
        );
        setExactProjectCustomSetting("codereview", "none", root);
        const args = { projectRoot: root, planName: child.name, writer, runtime: { kind: "host" as const } };
        let outcome = await runValidationAttempt(args);
        for (let i = 0; i < 3; i++) {
            const repair = outcome.hostRequest;
            assert.equal(repair?.kind, "repair");
            outcome = await runValidationAttempt({
                ...args,
                hostResume: { kind: "task_completed", identity: repair.identity, report: "Tried a repair." },
            });
        }
        assert.equal(outcome.hostRequest?.kind, "decision");
        await plans.unlock(writer);
        async function open() {
            const terminal = new VirtualTerminal({ columns: 125, rows: 40 });
            const composition = await createInteractiveTuiComposition(null, {
                terminal,
                browser: NO_OPEN_BROWSER_PORT,
                skipModelWelcome: true,
                sessionStartMode: "new",
            });
            const pending = runLoadPlanCommand([child.id], {
                uiAPI: composition.uiAPI,
                sessionRuntime: composition.runtime,
                sessionId: composition.sessionId,
            });
            await see(terminal, "Continue validation and publication");
            terminal.pressEnter();
            return { composition, terminal, pending };
        }
        const first = await open();
        try {
            const menu = await see(first.terminal, "Send follow-up to Engineer");
            assert.match(menu, /Continue validation/);
            assert.match(menu, /Come back later/);
            assert.doesNotMatch(menu, /Running the Project validation command|CI-failure/);
            assert.equal(await readFile(invocations, "utf8"), "run\n".repeat(4));
            first.terminal.pressEscape();
            await first.pending;
            assert.equal(await readFile(invocations, "utf8"), "run\n".repeat(4));
        } finally {
            await first.composition.dispose();
        }
        const second = await open();
        let retried = 0;
        let ai = 0;
        fixture.setModelResponseFactories([
            (context) => {
                const input = JSON.stringify(context.messages);
                assert.match(input, /CI-failure-4/);
                assert.doesNotMatch(input, /CI-failure-3/);
                retried++;
                return fauxAssistantMessage(fauxToolCall("task_completed", { message: "Tried one more repair." }));
            },
            async (context) => {
                const input = JSON.stringify(context.messages);
                assert.match(input, /CI-failure-5/);
                assert.equal(await readFile(invocations, "utf8"), "run\n".repeat(5));
                await writeFile(pass, "pass");
                retried++;
                return fauxAssistantMessage(fauxToolCall("task_completed", { message: "Fixed the check." }));
            },
            async () => {
                assert.equal(await readFile(invocations, "utf8"), "run\n".repeat(6));
                ai++;
                return fauxAssistantMessage(fauxText("Stopped at the AI gate for manual acceptance."));
            },
        ]);
        try {
            await see(second.terminal, "Send follow-up to Engineer");
            assert.equal(await readFile(invocations, "utf8"), "run\n".repeat(4));
            second.terminal.pressEnter();
            const menu = await see(second.terminal, "still fails after 4 repairs");
            assert.match(menu, /Send follow-up to Engineer/);
            assert.equal(await readFile(invocations, "utf8"), "run\n".repeat(5));
            assert.equal(retried, 1);
            second.terminal.pressEnter();
            await second.pending;
            assert.equal(retried, 2);
            assert.equal(ai, 1);
        } finally {
            await second.composition.dispose();
        }
    });
}, 40_000);

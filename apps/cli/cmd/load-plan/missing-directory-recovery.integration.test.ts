import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { projects } from "@runwield/projects";
import { seedPlan } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { readPlanPackage } from "@runwield/plans/package-storage";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import {
    withRetainedPlanFixture,
    importCanonicalPlanFixture,
} from "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { mkdirSync, realpathSync, mkdtempSync, existsSync, rmSync, readFileSync, writeFileSync } from "node:fs";

import { tmpdir } from "node:os";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";

import { defineCommittedGitFixture, git } from "../../../../test-support/git-test-fixture.ts";
import { addEntry, findById, getWorktreeRegistryPath, updateEntry } from "@runwield/project-runtime/test-fixtures";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { runLoadPlanCommand } from "./index.ts";

const fixture = defineCommittedGitFixture({ ".gitignore": ".wld/\n" });
const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));

async function registerMissingExecution(root: string, path: string, importCanonical = false): Promise<void> {
    const baseCommit = await git(root, ["rev-parse", "HEAD"]);
    const baseTree = await git(root, ["rev-parse", "HEAD^{tree}"]);
    await git(root, ["switch", "-c", "worktree/missing"]);
    await seedPlan(root, "missing", "# Missing execution\n", {
        planId: "missing-directory-plan",
        classification: "PLANNED_CHANGE",
        status: "implemented",
        targetBranch: "main",
    });
    await git(root, ["add", "docs"]);
    await git(root, ["commit", "-m", "save execution Plan"]);
    await git(root, ["switch", "main"]);
    await addEntry(root, {
        id: "missing-directory-attempt",
        planId: "missing-directory-plan",
        planName: "missing",
        path,
        branch: "worktree/missing",
        baseBranch: "main",
        baseRef: "refs/heads/main",
        baseCommit,
        baseTree,
        executionBaselineTree: baseTree,
        status: "completed",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    });
    if (importCanonical) {
        await git(root, ["worktree", "add", path, "worktree/missing"]);
        await enterProjectRuntime(path);
        const execution = projects.checkout.inspect(path);
        assert(execution.kind === "existing");
        await updateEntry(root, "missing-directory-attempt", { checkoutId: execution.identity.checkoutId });
        mkdirSync(join(root, "docs/plans"), { recursive: true });
        const source = join(root, "docs/plans/missing.md");
        writeFileSync(source, readFileSync(join(path, "docs/plans/missing.md")));
        const owner = projects.checkout.inspect(root);
        assert(owner.kind === "existing");
        const imported = await importCanonicalPlanFixture(root, realpathSync(source));
        assert(!("message" in imported), JSON.stringify(imported));
        rmSync(source);
        await git(root, ["worktree", "remove", "--force", path]);
    }
}

for (const allow of [false, true]) {
    test(`CLI Load Plan defers restoration of a missing managed directory ${allow ? "with" : "without"} override`, async () => {
        await withRuntimeCommandFixture("missing-cli-directory-", async ({ homeDir }) => {
            const root = await fixture.checkout();
            return await withRetainedPlanFixture(root, async () => {
                const container = realpathSync(mkdtempSync(join(tmpdir(), "directory-warning-")));
                const path = join(container, "absent-parent/execution");
                try {
                    await registerMissingExecution(root, path, true);
                    const identity = projects.checkout.inspect(root);
                    assert(identity.kind === "existing");
                    const beforePackage = await readPlanPackage(identity.identity, { name: "missing" });
                    const beforeRegistry = readText(getWorktreeRegistryPath(root));
                    const child = Bun.spawn({
                        cmd: [
                            process.execPath,
                            "--no-env-file",
                            "--no-install",
                            cli,
                            ...(allow ? ["--allow-system-directory"] : []),
                            "load-plan",
                            "missing",
                        ],
                        cwd: root,
                        env: { ...process.env, HOME: homeDir, WLD_TEST_SANDBOX_HOME: homeDir },
                        stdin: "ignore",
                        stdout: "pipe",
                        stderr: "pipe",
                    });
                    const [readiness, captured] = child.stdout.tee();
                    const output = collectOutput(child, captured);
                    const reader = readiness.getReader();
                    let rendered = "";
                    const timeout = setTimeout(() => child.kill("SIGTERM"), 20000);
                    try {
                        while (!rendered.includes("Plan recovery")) {
                            const chunk = await reader.read();
                            if (chunk.done) break;
                            rendered += new TextDecoder().decode(chunk.value);
                        }
                    } finally {
                        clearTimeout(timeout);
                        void reader.cancel();
                        reader.releaseLock();
                    }
                    try {
                        child.kill("SIGTERM");
                    } catch {
                        /* Startup may already have stopped without a terminal. */
                    }
                    const result = await output;
                    const diagnostics = new TextDecoder().decode(result.stderr);
                    assertStringIncludes(new TextDecoder().decode(result.stdout), "Plan recovery", diagnostics);
                    assertEquals(diagnostics.includes("ENOENT"), false, diagnostics);
                    assertEquals(diagnostics.includes("Fatal error"), false, diagnostics);
                    assertEquals(existsSync(path), false);
                    assertEquals(await readPlanPackage(identity.identity, { name: "missing" }), beforePackage);
                    assertEquals(readText(getWorktreeRegistryPath(root)), beforeRegistry);
                    assertEquals(await checkoutPlanDocuments.open(root).load("missing"), null);
                } finally {
                    await git(root, ["worktree", "remove", "--force", path]).catch(() => {});
                    rmSync(container, { recursive: true });
                    rmSync(root, { recursive: true });
                }
            });
        });
    });
}

for (const continueWork of [false, true]) {
    test(`${continueWork ? "continuing" : "canceling"} UI Load Plan recovery ${continueWork ? "restores" : "does not restore"} the missing managed directory`, async () => {
        await withRuntimeCommandFixture("missing-ui-directory-", async ({ setModelResponseFactory }) => {
            setModelResponseFactory(() => {
                throw new Error("Stop at external Agent boundary");
            });
            const root = await fixture.checkout();
            const container = realpathSync(mkdtempSync(join(tmpdir(), "directory-warning-")));
            const path = join(container, "absent-parent/execution");
            const runtime = createSessionRuntime();
            const messages: string[] = [];
            const prompts: string[] = [];
            try {
                await withRetainedPlanFixture(root, async () => {
                    await registerMissingExecution(root, path, true);
                    await git(root, ["switch", "worktree/missing"]);
                    await git(root, ["rm", "docs/plans/missing.md"]);
                    await git(root, ["commit", "-m", "continue without delivery copy"]);
                    await git(root, ["switch", "main"]);
                });
                const original = await findById(root, "missing-directory-attempt");
                assert(original?.checkoutId);
                const owner = projects.checkout.inspect(root);
                assert(owner.kind === "existing");
                const beforePackage = await readPlanPackage(owner.identity, { name: "missing" });
                const { sessionId } = await runtime.createSession({ cwd: root, agentName: "router" });
                await runLoadPlanCommand(["missing"], {
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: {
                        abortActivePrompt: () => {},
                        appendSystemMessage: (message) => messages.push(message),
                        appendAgentMessageStart: () => ({ appendText: () => {} }),
                        requestRender: () => {},
                        promptSelect: (prompt) => {
                            prompts.push(prompt);
                            return Promise.resolve(
                                prompts.length === 1 ? (continueWork ? "follow_up" : "inspect") : null,
                            );
                        },
                        promptText: () => Promise.resolve(null),
                        showModelSelector: () => {},
                    },
                });
                if (continueWork) {
                    assert(existsSync(path), messages.join("\n"));
                    assertEquals(
                        (await checkoutPlanDocuments.open(path).load("missing"))?.attrs.planId,
                        "missing-directory-plan",
                        messages.join("\n"),
                    );
                    assertEquals(await git(path, ["branch", "--show-current"]), "worktree/missing");
                    assertEquals(existsSync(join(path, "docs/plans/missing.md")), false);
                    const restored = await findById(root, original.id);
                    assert(restored?.checkoutId && restored.checkoutId !== original.checkoutId);
                    await checkoutPlanAccess.withExecution(root, "missing", async () => {
                        assertEquals(
                            (await checkoutPlanAccess.readImportedExecutionAttempt("missing"))?.id,
                            original.id,
                        );
                    });
                } else {
                    assertEquals(existsSync(path), false, messages.join("\n"));
                    assert(
                        messages.some((message) => message.includes(`Worktree path: ${path}`)),
                        messages.join("\n"),
                    );
                    assertEquals(await readPlanPackage(owner.identity, { name: "missing" }), beforePackage);
                    assertEquals(await findById(root, original.id), original);
                }
                assertEquals(messages.join("\n").includes("is back on branch"), false);
                assert(
                    prompts.some((prompt) => prompt.includes("Plan recovery")),
                    prompts.join("\n"),
                );
            } finally {
                await runtime.closeAllSessionsWhenIdle();
                await git(root, ["worktree", "remove", "--force", path]).catch(() => {});
                rmSync(container, { recursive: true });
                rmSync(root, { recursive: true });
            }
        });
    });
}

test("CLI Load Plan gates an external absolute Plan in home before onboarding", async () => {
    await withRuntimeCommandFixture("external-plan-directory-", async ({ homeDir, projectRoot }) => {
        const path = join(homeDir, "external.md");
        const text = "---\nstatus: approved\n---\n# External\n";
        writeText(path, text);
        const result = await collectOutput(
            Bun.spawn({
                cmd: [
                    process.execPath,
                    "--no-env-file",
                    "--no-install",
                    fileURLToPath(new URL("../../cli.ts", import.meta.url)),
                    "load-plan",
                    path,
                ],
                cwd: projectRoot,
                env: { ...process.env, HOME: homeDir, WLD_TEST_SANDBOX_HOME: homeDir },
                stdin: "ignore",
                stdout: "pipe",
                stderr: "pipe",
            }),
        );
        assertEquals(result.code, 1);
        assertStringIncludes(new TextDecoder().decode(result.stderr), "--allow-system-directory");
        assertEquals(readText(path), text);
        assertEquals(await checkoutPlanDocuments.open(projectRoot).load("external"), null);
    });
});

async function collectOutput(
    child: Bun.Subprocess<"pipe" | "ignore" | "inherit", "pipe", "pipe">,
    outputStream = child.stdout,
) {
    const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(outputStream).bytes(),
        new Response(child.stderr).bytes(),
    ]);
    return { code, stdout, stderr };
}

function readText(path: string): string {
    return readFileSync(path, "utf8");
}
function writeText(path: string, text: string): void {
    writeFileSync(path, text);
}

test("imported recovery keeps an unrelated commit on the recorded branch without attaching it", async () => {
    await withRuntimeCommandFixture("missing-unrelated-branch-", async () => {
        const root = await fixture.checkout();
        const container = realpathSync(mkdtempSync(join(tmpdir(), "missing-unrelated-branch-")));
        const path = join(container, "execution");
        try {
            await withRetainedPlanFixture(root, () => registerMissingExecution(root, path, true));
            const tree = await git(root, ["rev-parse", "HEAD^{tree}"]);
            const unrelated = await git(root, ["commit-tree", tree, "-m", "unrelated root commit"]);
            await git(root, ["update-ref", "refs/heads/worktree/missing", unrelated]);
            const registry = readText(getWorktreeRegistryPath(root));
            const registration = await git(root, ["worktree", "list", "--porcelain"]);

            await assertRejects(
                () =>
                    checkoutPlanAccess.continueMissingExecution(root, "missing-directory-plan", () =>
                        Promise.resolve(true),
                    ),
                Error,
                "no longer contains the execution base",
            );
            assertEquals(existsSync(path), false);
            assertEquals(readText(getWorktreeRegistryPath(root)), registry);
            assertEquals(await git(root, ["worktree", "list", "--porcelain"]), registration);
            assertEquals(await git(root, ["rev-parse", "refs/heads/worktree/missing"]), unrelated);
        } finally {
            rmSync(root, { recursive: true });
            rmSync(container, { recursive: true });
        }
    });
});

test("missing imported recovery rejects every changed attempt owner without writes", async () => {
    await withRuntimeCommandFixture("missing-owner-guard-", async () => {
        const root = await fixture.checkout();
        const container = realpathSync(mkdtempSync(join(tmpdir(), "missing-owner-guard-")));
        const path = join(container, "execution");
        try {
            await withRetainedPlanFixture(root, () => registerMissingExecution(root, path, true));
            const owner = projects.checkout.inspect(root);
            assert(owner.kind === "existing");
            const selected = await readPlanPackage(owner.identity, { name: "missing" });
            assert(selected.kind === "loaded");
            const originalRegistry = JSON.parse(readText(getWorktreeRegistryPath(root)));
            const original = originalRegistry.entries[0];
            for (const change of [
                { planId: "another-plan" },
                { path: join(container, "another") },
                { branch: "another-branch" },
                { baseBranch: "another-target" },
                { baseCommit: "0".repeat(40) },
                { checkoutId: crypto.randomUUID() },
            ]) {
                writeText(
                    getWorktreeRegistryPath(root),
                    JSON.stringify({ ...originalRegistry, entries: [{ ...original, ...change }] }),
                );
                const beforeRegistry = readText(getWorktreeRegistryPath(root));
                let ran = false;
                await assertRejects(
                    () =>
                        checkoutPlanAccess.continueMissingExecution(root, selected.metadata.planId, () => {
                            ran = true;
                            return Promise.resolve(true);
                        }),
                    Error,
                    "Imported execution owner changed",
                );
                assertEquals(ran, false);
                assertEquals(existsSync(path), false);
                assertEquals(readText(getWorktreeRegistryPath(root)), beforeRegistry);
                assertEquals(await readPlanPackage(owner.identity, { name: "missing" }), selected);
            }
        } finally {
            rmSync(root, { recursive: true });
            rmSync(container, { recursive: true });
        }
    });
});

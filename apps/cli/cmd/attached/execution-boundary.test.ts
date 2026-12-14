import { fileURLToPath as fromFileUrl } from "node:url";
import { readdir as fsReaddir, readFile as fsReadFile } from "node:fs/promises";
import { runtimeSourceArgs } from "../../../../test-support/runtime-source-args.ts";
import {
    mkdtemp as fsMkdtemp,
    writeFile as fsWriteFile,
    chmod as fsChmod,
    stat as fsStat,
    rm as fsRm,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureForegroundProcess } from "@runwield/resources/process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { DENO_CONFIG_PATH, EVIDENCE, withProject } from "./attached-test-fixture.ts";
import { executionInput, readyPlan } from "./execution-test-fixture.ts";
import process from "node:process";

const attachedDir = fromFileUrl(new URL("./", import.meta.url));
const connectDir = fromFileUrl(new URL("../../../../packages/connect/", import.meta.url));
const pluginDirs = ["claude", "codex"].map((host) =>
    fromFileUrl(new URL(`../../../../plugins/${host}/`, import.meta.url)),
);
const workflowDir = fromFileUrl(new URL("../../../../packages/workflow/attached/", import.meta.url));

async function sources(root: string, plugin = false): Promise<string[]> {
    const texts: string[] = [];
    for await (const entry of await fsReaddir(root, { withFileTypes: true })) {
        const path = join(root, entry.name);
        if (entry.isDirectory()) texts.push(...(await sources(path, plugin)));
        else if (
            plugin
                ? /\.(?:[cm]?[jt]sx?|json|sh|bash|zsh|ps1|cmd|py)$/.test(entry.name) || !entry.name.includes(".")
                : /\.(ts|js)$/.test(entry.name) && !/test|fixture/.test(entry.name)
        ) {
            texts.push(await fsReadFile(path, "utf8"));
        }
    }
    return texts;
}

test("Attached invokes the shared preparation and completion authorities, not worktree or lifecycle primitives", async () => {
    const coordinator = await fsReadFile(join(connectDir, "coordinator.ts"), "utf8");
    assertStringIncludes(coordinator, 'from "@runwield/workflow"');
    assertStringIncludes(coordinator, ".startOrResume(");
    assertStringIncludes(coordinator, ".resumeSavedAttempt(");
    assertStringIncludes(coordinator, ".acceptCompletion(");
    for (const text of [
        ...(await sources(attachedDir)),
        ...(await sources(connectDir)),
        ...(await sources(workflowDir)),
    ]) {
        assertEquals(/from\s+["'][^"']*\/worktree\.js["']/.test(text), false);
        assertEquals(/\bupdateEntry\b/.test(text), false);
        assertEquals(
            /\b(createWorktreeGitArtifacts|settleWorktreeAttempt|findReusableWorktree|captureWorktreeTree|checkpointExecutionWorktree|updateWorktreeRegistryEntry)\b/.test(
                text,
            ),
            false,
        );
        assertEquals(/event\s*:\s*["'](?:execution_started|implementation_finished)["']/.test(text), false);
    }
    assertStringIncludes(coordinator, "await checkoutPlanReview.accept(");
    assertStringIncludes(coordinator, "await checkoutPlanApproval.finishReadiness(");
    assertEquals(/event\s*:\s*["']readiness_passed["']/.test(coordinator), false);
});

function importsModelBackend(source: string): boolean {
    const specifiers = source.matchAll(/\b(?:from\s+|import\s*(?:\(\s*)?|require\s*\(\s*)["']([^"']+)["']/g);
    return Array.from(specifiers).some(
        ([, specifier]) =>
            specifier !== "@runwield/pi-ai/settings" &&
            (/execution-backend|claude-cli|pi-ai/.test(specifier) ||
                /^@earendil-works\/pi-coding-agent(?:\/|$)/.test(specifier)),
    );
}

test("Attached's import check permits the canonical settings entry and catches model imports", () => {
    assertEquals(importsModelBackend('import { getSettingsDir } from "@runwield/pi-ai/settings";'), false);
    assertEquals(importsModelBackend('import { modelSelection } from "@runwield/pi-ai";'), true);
    assertEquals(importsModelBackend('await import("@runwield/pi-ai/turn");'), true);
    assertEquals(importsModelBackend('import { query } from "./claude-cli.ts";'), true);
    assertEquals(importsModelBackend('import { createAgentSession } from "@earendil-works/pi-coding-agent";'), true);
    assertEquals(importsModelBackend('await import("@earendil-works/pi-coding-agent/runtime");'), true);
    assertEquals(importsModelBackend('import { Type } from "@earendil-works/pi-coding-agent-test";'), false);
});

function launchesModelBackend(source: string): boolean {
    return (
        /\b(?:Command|spawn(?:Sync)?|execFile(?:Sync)?)\s*\(\s*\[?\s*["'](?:claude|pi|codex)["']/.test(source) ||
        /\bexec(?:Sync)?\s*\(\s*["'`]\s*(?:claude|pi|codex)(?=[\s"'`])/.test(source) ||
        /^\s*(?:exec\s+)?(?:claude|pi|codex)(?:\s|$)/m.test(source) ||
        /"command"\s*:\s*"(?:claude|pi|codex)(?:\s|")/.test(source)
    );
}

test("Attached backend scan catches model commands in plugin scripts and hook descriptors", () => {
    assertEquals(launchesModelBackend("exec claude --print"), true);
    assertEquals(launchesModelBackend('Bun.spawn(["codex", "exec"])'), true);
    assertEquals(launchesModelBackend("execSync('claude --print')"), true);
    assertEquals(launchesModelBackend('exec("codex exec")'), true);
    assertEquals(launchesModelBackend("execSync('claude-helper --print')"), false);
    assertEquals(launchesModelBackend('{"command":"pi --print"}'), true);
    assertEquals(launchesModelBackend('{"command":"wld","args":["attached","mcp","codex"]}'), false);
});

test("Attached carriers neither construct a RunWield model session nor invoke a model execution backend", async () => {
    const sourceGroups = await Promise.all([
        ...[attachedDir, connectDir, workflowDir].map((directory) => sources(directory)),
        ...pluginDirs.map((directory) => sources(directory, true)),
    ]);
    for (const text of sourceGroups.flat()) {
        assertEquals(
            /new\s+(?:HostedSession|AgentSession)\s*\(|createAgentSession\s*\(|(?:start|run)AgentTurn\s*\(/.test(text),
            false,
        );
        assertEquals(importsModelBackend(text), false);
        assertEquals(launchesModelBackend(text), false);
    }
});

test("real Attached execution and completion start no Claude or Pi model subprocess", async () => {
    await withProject(async (root) => {
        const ready = await readyPlan(root);
        const bin = await fsMkdtemp(join(tmpdir(), "attached-model-boundary-"));
        const marker = join(bin, "model-started");
        try {
            for (const name of ["claude", "pi"]) {
                const executable = join(bin, name);
                await fsWriteFile(executable, `#!/bin/sh\nprintf model > '${marker}'\nexit 99\n`);
                await fsChmod(executable, 0o755);
            }
            const coordinator = new URL("../../../../packages/connect/index.ts", import.meta.url).href;
            const script = `import {runAttachedOperation} from ${JSON.stringify(coordinator)};
const start = await runAttachedOperation("start_execution", ${JSON.stringify(root)}, ${JSON.stringify(
                JSON.stringify(executionInput(ready, "start")),
            )});
if (!start.ok || start.workflow.nextAction.kind !== "implementation") throw new Error(JSON.stringify(start));
const complete = await runAttachedOperation("task_completed", ${JSON.stringify(
                root,
            )}, JSON.stringify({operationId:"complete", workflowId:start.workflow.workflowId, expectedRevision:start.workflow.revision, evidence:${JSON.stringify(
                EVIDENCE,
            )}, payload:{actionId:start.workflow.nextAction.actionId,message:"- Finished"}}));
if (!complete.ok || complete.workflow.state !== "implemented") throw new Error(JSON.stringify(complete));
console.log("implemented");`;
            const result = await captureForegroundProcess(process.execPath, {
                args: runtimeSourceArgs(["eval", "--no-check", "--config", DENO_CONFIG_PATH, script]),
                cwd: root,
                env: { PATH: `${bin}:${process.env["PATH"] || ""}` },
            });
            assert(result.success, new TextDecoder().decode(result.stderr));
            assertStringIncludes(new TextDecoder().decode(result.stdout), "implemented");
            assertEquals(
                await fsStat(marker).then(
                    () => true,
                    () => false,
                ),
                false,
            );
        } finally {
            await fsRm(bin, { recursive: true });
        }
    });
});

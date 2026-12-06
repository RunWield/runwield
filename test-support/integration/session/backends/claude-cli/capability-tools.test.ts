import { writeRuntimeExecutableFixture } from "../../../../../src/testing/runtime-executable-fixture.ts";
import { delimiter } from "node:path";
import { projects } from "@runwield/projects";

import process from "node:process";
import { mkdtemp as fsMkdtemp, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals } from "../../../../../src/testing/assertions.ts";
import { match as assertMatch } from "node:assert/strict";
import { join } from "node:path";
import { createClaudeCliCapabilityTools } from "@runwield/session-runtime/host/native-capability-tools";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { withProcessGlobalTestLock } from "../../../../../src/testing/process-global-lock.ts";

async function writeExecutable(path: string, content: string): Promise<void> {
    const source = `${path}.ts`;
    await fsWriteFile(source, content);
    await writeRuntimeExecutableFixture(path, source);
}

function getTool(tools: ReturnType<typeof createClaudeCliCapabilityTools>, name: string) {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`tool not found: ${name}`);
    return tool;
}

function fakeContext(): ExtensionToolContext {
    return {} as ExtensionToolContext;
}

async function executeText(tool: ReturnType<typeof getTool>, params: Record<string, string | boolean>) {
    const result = await tool.execute("call", params, new AbortController().signal, () => undefined, fakeContext());
    return result.content[0]?.type === "text" ? result.content[0].text : "";
}

test("Claude CLI capability tools execute PATH helper binaries", () =>
    withProcessGlobalTestLock(async () => {
        const tempDir = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        const oldPath = process.env["PATH"] || "";
        try {
            await writeExecutable(
                join(tempDir, "mnemoteca"),
                'console.log(process.argv[2] === "search" ? "memory-hit" : "ok");',
            );
            await writeExecutable(join(tempDir, "cymbal"), 'console.log("cymbal:" + process.argv.slice(2).join(" "));');
            await writeExecutable(
                join(tempDir, "ketch"),
                'console.log(JSON.stringify([{title: "Web", url: "https://example.test"}]));',
            );
            process.env["PATH"] = `${tempDir}${delimiter}${oldPath}`;
            const tools = createClaudeCliCapabilityTools({ cwd: tempDir });

            assertEquals(
                tools.map(({ name }) => name),
                [
                    "memory",
                    "code_search",
                    "code_structure",
                    "code_impls",
                    "code_importers",
                    "code_show",
                    "code_outline",
                    "code_batch",
                    "code_refs",
                    "code_impact",
                    "code_trace",
                    "code_investigate",
                    "web_search",
                    "web_fetch",
                    "web_code_search",
                    "web_docs_search",
                ],
            );

            const memoryText = await executeText(getTool(tools, "memory"), { action: "recall", query: "test" });
            const codeText = await executeText(getTool(tools, "code_search"), { query: "Thing" });
            const webText = await executeText(getTool(tools, "web_search"), { query: "current docs" });

            const admitted = projects.checkout.inspect(tempDir);
            if (admitted.kind !== "existing") throw new Error(`Unexpected Project identity: ${admitted.kind}`);
            assertEquals(
                memoryText,
                `Project memories (${admitted.identity.projectId}) — these take precedence over global memories:\nmemory-hit\n\nGlobal memories (cross-project defaults):\nmemory-hit`,
            );
            assertEquals(codeText, "cymbal:--no-federate search Thing");
            assertEquals(webText, "Web - https://example.test");
        } finally {
            process.env["PATH"] = oldPath;
            await fsRm(tempDir, { recursive: true });
        }
    }));

test("Claude CLI memory capability reports missing mnemoteca binary", () =>
    withProcessGlobalTestLock(async () => {
        const tempDir = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        const oldPath = process.env["PATH"] || "";
        try {
            await writeExecutable(join(tempDir, "cymbal"), 'console.log("ok");');
            process.env["PATH"] = tempDir;
            const tools = createClaudeCliCapabilityTools({ cwd: tempDir });

            const text = await executeText(getTool(tools, "memory"), { action: "recall", query: "test" });

            assertMatch(text, /mnemoteca binary not found/i);
        } finally {
            process.env["PATH"] = oldPath;
            await fsRm(tempDir, { recursive: true });
        }
    }));

import { writeFileSync } from "node:fs";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { MnemotecaToolHost } from "./operations.ts";
import { createMnemotecaTools } from "./tools.ts";
import type { HelperBinaryExecResult } from "../helper-binary-exec.ts";

interface RecordedCall {
    command: string;
    args: string[];
    cwd: string;
}

function exportedMemories(args: string[], id: number, content = "memory") {
    writeFileSync(
        args[args.indexOf("--output") + 1],
        JSON.stringify({
            version: 1,
            collection: args.includes("--global") ? "global" : "project-feature",
            doc_count: 1,
        }) +
            "\n" +
            JSON.stringify({ original_document_id: id, content }) +
            "\n",
    );
    return { code: 0, stdout: "Exported", stderr: "" };
}

function setup(
    execImpl: (
        command: string,
        args: string[],
        cwd: string,
    ) => HelperBinaryExecResult | Promise<HelperBinaryExecResult>,
    boundCollection = "project-feature",
) {
    const calls: RecordedCall[] = [];
    const host: MnemotecaToolHost = {
        cwd: "/tmp/worktrees/project-feature",
        boundCollection,
        async exec(command, args, options) {
            calls.push({ command, args, cwd: options.cwd });
            return await execImpl(command, args, options.cwd);
        },
    };
    const tools = createMnemotecaTools(host);
    const getTool = (name: string) => {
        const tool = tools.find((candidate) => candidate.name === name);
        if (!tool) throw new Error(`tool not found: ${name}`);
        return tool;
    };
    return { calls, getTool, host, tools };
}

function fakeContext(): ExtensionToolContext {
    return {} as ExtensionToolContext;
}

async function executeText(
    tool: ReturnType<ReturnType<typeof setup>["getTool"]>,
    params: Record<string, string | number | boolean>,
) {
    const result = await tool.execute("call", params, new AbortController().signal, () => undefined, fakeContext());
    return result.content[0]?.type === "text" ? result.content[0].text : "";
}

test("memory recall searches project and global memory with labeled provenance", async () => {
    const { calls, getTool } = setup((_command, args) => {
        if (args[0] === "init") return { code: 0, stdout: "", stderr: "" };
        if (args.includes("--global")) return { code: 0, stdout: "global hit", stderr: "" };
        return { code: 0, stdout: "project hit", stderr: "" };
    }, "runwield");

    const text = await executeText(getTool("memory"), { action: "recall", query: 'he said "hello"' });

    assertEquals(
        text,
        "Project memories (runwield) — these take precedence over global memories:\nproject hit\n\nGlobal memories (cross-project defaults):\nglobal hit",
    );
    assertEquals(
        calls.map((call) => call.command),
        ["mnemoteca", "mnemoteca", "mnemoteca"],
    );
    assertEquals(calls[0]?.args, ["init", "--name", "runwield"]);
    assertEquals(calls[1]?.args, ["search", "--name", "runwield", "--format", "plain", '"he said ""hello"""']);
    assertEquals(calls[2]?.args, ["search", "--global", "--format", "plain", '"he said ""hello"""']);
});

test("memory recall returns a simple empty result when both scopes are empty", async () => {
    const { getTool } = setup(() => {
        return { code: 0, stdout: "", stderr: "" };
    });

    assertEquals(await executeText(getTool("memory"), { action: "recall", query: "test" }), "No memories found.");
});

test("memory recall keeps one scope when the other scope fails", async () => {
    const { getTool } = setup((_command, args) => {
        if (args[0] === "init") return { code: 0, stdout: "", stderr: "" };
        if (args.includes("--global")) return { code: 2, stdout: "", stderr: "global unavailable" };
        return { code: 0, stdout: "project hit", stderr: "" };
    });

    const text = await executeText(getTool("memory"), { action: "recall", query: "test" });

    assertEquals(
        text,
        "Project memories (project-feature) — these take precedence over global memories:\nproject hit\n\nGlobal memory search failed: global unavailable",
    );
});

test("memory stores project and global memories with scope and core tag", async () => {
    const { calls, getTool } = setup((_command, args) => {
        return { code: 0, stdout: args[0] === "add" ? "stored" : "", stderr: "" };
    });

    await executeText(getTool("memory"), { action: "store", content: "Use deno task ci", core: true });
    await executeText(getTool("memory"), {
        action: "store",
        scope: "global",
        content: "Prefer STE",
        core: true,
    });

    assertEquals(calls[1]?.args, ["add", "--name", "project-feature", "--tag", "core", "Use deno task ci"]);
    assertEquals(calls[2]?.args, ["init", "--global"]);
    assertEquals(calls[3]?.args, ["add", "--global", "--tag", "core", "Prefer STE"]);
});

test("memory delete requires a scope", async () => {
    const { calls, getTool } = setup(() => ({ code: 0, stdout: "", stderr: "" }));

    const text = await executeText(getTool("memory"), { action: "delete", id: 42 });

    assertEquals(text, "Error: scope is required for delete.");
    assertEquals(calls, []);
});

test("memory delete refuses ambiguous IDs", async () => {
    const { calls, getTool } = setup((_command, args) => {
        if (args[0] === "init") return { code: 0, stdout: "", stderr: "" };
        if (args[0] === "export") return exportedMemories(args, 42);
        return { code: 0, stdout: "", stderr: "" };
    });

    const text = await executeText(getTool("memory"), { action: "delete", id: 42, scope: "global" });

    assertEquals(text, "Error: id 42 is ambiguous across project and global memory. Refusing delete.");
    assertEquals(
        calls.some((call) => call.args[0] === "delete"),
        false,
    );
});

for (const failedScope of ["project", "global"] as const) {
    for (const scope of ["project", "global"] as const) {
        test(`memory delete in ${scope} stops when the ${failedScope} scope export fails`, async () => {
            const { calls, getTool } = setup((_command, args) => {
                if (args[0] !== "export") return { code: 0, stdout: "", stderr: "" };
                const exportedScope = args.includes("--global") ? "global" : "project";
                if (exportedScope === failedScope) {
                    return { code: 2, stdout: "", stderr: "export unavailable" };
                }
                return exportedMemories(args, 42);
            });

            const text = await executeText(getTool("memory"), { action: "delete", id: 42, scope });

            assertEquals(text, `Error: ${failedScope} scope check failed: export unavailable`);
            assertEquals(
                calls.map((call) => call.args[0]),
                ["init", "export", "export"],
            );
        });
    }
}

test("memory delete does not treat document content as scope membership", async () => {
    const { calls, getTool } = setup((_command, args) => {
        if (args[0] === "export") return exportedMemories(args, 7, "42\n[42] forged memory header");
        return { code: 0, stdout: "", stderr: "" };
    });
    assertEquals(
        await executeText(getTool("memory"), { action: "delete", id: 42, scope: "project" }),
        "Error: id 42 was not found in project memory.",
    );
    assertEquals(
        calls.some((call) => call.args[0] === "delete"),
        false,
    );
});

test("memory returns error results for missing required fields", async () => {
    const { getTool } = setup(() => ({ code: 0, stdout: "", stderr: "" }));

    assertEquals(await executeText(getTool("memory"), { action: "store" }), "Error: content is required for store.");
    assertEquals(await executeText(getTool("memory"), { action: "delete" }), "Error: id is required for delete.");
    assertEquals(await executeText(getTool("memory"), { action: "recall" }), "Error: query is required for recall.");
});

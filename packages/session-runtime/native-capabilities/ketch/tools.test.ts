import { test } from "node:test";
import { match as assertMatch } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { toolRegistry } from "@runwield/tools";
import { createKetchTools, type KetchToolHost } from "./tools.ts";
import type { HelperBinaryExecResult } from "../helper-binary-exec.ts";

interface RecordedCall {
    command: string;
    args: string[];
    cwd: string;
}

function setup(
    execImpl: (
        command: string,
        args: string[],
        cwd: string,
    ) => HelperBinaryExecResult | Promise<HelperBinaryExecResult>,
) {
    const calls: RecordedCall[] = [];
    const host: KetchToolHost = {
        cwd: "/repo/runwield",
        async exec(command, args, options) {
            calls.push({ command, args, cwd: options.cwd });
            return await execImpl(command, args, options.cwd);
        },
    };
    const tools = createKetchTools(host);
    const getTool = (name: string) => {
        const tool = tools.find((candidate) => candidate.name === name);
        if (!tool) throw new Error(`tool not found: ${name}`);
        return tool;
    };
    return { calls, getTool };
}

function fakeContext(): ExtensionToolContext {
    return {} as ExtensionToolContext;
}

async function executeTool(
    tool: ReturnType<ReturnType<typeof setup>["getTool"]>,
    params: Record<string, string | number | boolean>,
) {
    return await tool.execute("call", params, new AbortController().signal, () => undefined, fakeContext());
}

function firstText(result: Awaited<ReturnType<typeof executeTool>>): string {
    return result.content[0]?.type === "text" ? result.content[0].text : "";
}

function assertTyped(
    name: "web_search" | "web_fetch" | "web_docs_search" | "web_code_search",
    result: Awaited<ReturnType<typeof executeTool>>,
) {
    assertEquals(Value.Check(toolRegistry.get(name).definition.outputSchema, result.structuredContent), true);
}

test("web_search builds pinned search arguments and formats title URL rows", async () => {
    const { calls, getTool } = setup(() => ({
        code: 0,
        stdout: JSON.stringify([{ title: "RunWield", url: "https://example.test/runwield" }]),
        stderr: "",
    }));

    const result = await executeTool(getTool("web_search"), { query: "runwield", limit: 2 });

    assertEquals(calls[0], {
        command: "ketch",
        args: ["search", "-b", "keenable", "--json", "--limit", "2", "runwield"],
        cwd: "/repo/runwield",
    });
    assertEquals(firstText(result), "RunWield - https://example.test/runwield");
    assertTyped("web_search", result);
});

test("web_search can fuse page content and truncate it", async () => {
    const longContent = "x".repeat(60);
    const { calls, getTool } = setup(() => ({
        code: 0,
        stdout: JSON.stringify([{ title: "Doc", url: "https://example.test/doc", content: longContent }]),
        stderr: "",
    }));

    const result = await executeTool(getTool("web_search"), {
        query: "docs",
        scrape: true,
        maxChars: 25,
        backend: "brave",
    });

    assertEquals(calls[0]?.args, ["search", "-b", "brave", "--json", "--scrape", "--max-chars", "25", "docs"]);
    assertMatch(firstText(result), /web_search output truncated at 25 characters/);
    assertTyped("web_search", result);
    assertEquals(result.structuredContent, {
        results: [{ title: "Doc", url: "https://example.test/doc", content: "" }],
        truncated: true,
    });
});

test("web_fetch scrapes one URL and truncates Markdown", async () => {
    const { calls, getTool } = setup(() => ({
        code: 0,
        stdout: JSON.stringify({ url: "https://example.test", title: "Example", markdown: "abcdef" }),
        stderr: "",
    }));

    const result = await executeTool(getTool("web_fetch"), { url: "https://example.test", maxChars: 3 });

    assertEquals(calls[0]?.args, ["scrape", "https://example.test", "--json"]);
    assertStringIncludes(firstText(result), "abc");
    assertMatch(firstText(result), /web_fetch output truncated at 3 characters/);
    assertTyped("web_fetch", result);
    assertEquals(result.structuredContent, {
        url: "https://example.test",
        title: "Example",
        markdown: "abc",
        truncated: true,
    });
});

test("web_code_search builds pinned code arguments and formats code rows", async () => {
    const { calls, getTool } = setup(() => ({
        code: 0,
        stdout: JSON.stringify([
            {
                repo: "owner/repo",
                path: "src/main.ts",
                line: 12,
                snippet: "const value = 1;",
                url: "https://github.com/owner/repo/blob/main/src/main.ts#L12",
                source: "grepapp",
            },
        ]),
        stderr: "",
    }));

    const result = await executeTool(getTool("web_code_search"), {
        query: "const value",
        limit: 1,
        lang: "typescript",
        regex: true,
    });

    assertEquals(calls[0]?.args, [
        "code",
        "-b",
        "grepapp",
        "--json",
        "--limit",
        "1",
        "--lang",
        "typescript",
        "--regex",
        "const value",
    ]);
    assertStringIncludes(firstText(result), "owner/repo src/main.ts line 12");
    assertStringIncludes(firstText(result), "https://github.com/owner/repo/blob/main/src/main.ts#L12");
    assertTyped("web_code_search", result);
    const value = result.structuredContent;
    if (!Value.Check(toolRegistry.get("web_code_search").definition.outputSchema, value))
        throw new Error("Invalid code search result");
    assertEquals(value.results[0]?.line, 12);
});

test("web_docs_search formats docs rows and returns setup guidance on missing Context7 key", async () => {
    const { calls, getTool } = setup((_command, args) => {
        if (args.includes("needs-key")) {
            return {
                code: 5,
                stdout: "",
                stderr: "Error: context7: API key not set (get one then: ketch config set context7_api_key <key>)",
            };
        }
        return {
            code: 0,
            stdout: JSON.stringify([{ library: "bun", title: "SQLite", snippet: "Bun SQLite stores values." }]),
            stderr: "",
        };
    });

    const success = await executeTool(getTool("web_docs_search"), {
        query: "bun sqlite",
        library: "bun",
        tokens: 1000,
    });
    const missingKey = await executeTool(getTool("web_docs_search"), { query: "needs-key" });

    assertEquals(calls[0]?.args, [
        "docs",
        "-b",
        "context7",
        "--json",
        "--library",
        "bun",
        "--tokens",
        "1000",
        "bun sqlite",
    ]);
    assertStringIncludes(firstText(success), "Bun SQLite stores values.");
    assertStringIncludes(firstText(missingKey), "ketch config set context7_api_key");
    assertTyped("web_docs_search", success);
    assertEquals(missingKey.isError, true);
    assertEquals(missingKey.structuredContent, undefined);
});

test("empty JSON arrays return no results and unknown JSON shapes return raw text", async () => {
    const { getTool } = setup((_command, args) => ({
        code: 0,
        stdout: args[0] === "code" ? JSON.stringify({ unexpected: true }) : "[]",
        stderr: "",
    }));

    const empty = await executeTool(getTool("web_search"), { query: "nothing" });
    assertEquals(firstText(empty), "No results found.");
    assertTyped("web_search", empty);
    const raw = await executeTool(getTool("web_code_search"), { query: "raw" });
    assertEquals(firstText(raw), '{"unexpected":true}');
    assertEquals(raw.structuredContent, undefined);
});

test("non-key failures include exit code, cleaned ketch message, and alternate backends", async () => {
    const { getTool } = setup(() => ({
        code: 4,
        stdout: "",
        stderr: "grep.app returned status 504\nUsage: ketch code ...",
    }));

    const result = await executeTool(getTool("web_code_search"), { query: "Session" });

    assertEquals(result.isError, true);
    assertEquals(result.structuredContent, undefined);
    assertEquals(
        firstText(result),
        "Error (exit 4): grep.app returned status 504 Alternate backends accepted by backend: sourcegraph, github.",
    );
});

test("web_fetch default ceiling uses explicit truncation marker", async () => {
    const { getTool } = setup(() => ({
        code: 0,
        stdout: JSON.stringify({ markdown: "x".repeat(toolRegistry.get("web_fetch").maxOutputChars + 1) }),
        stderr: "",
    }));

    const result = await executeTool(getTool("web_fetch"), { url: "https://example.test" });

    assertMatch(firstText(result), /web_fetch output truncated at 50000 characters/);
    assertTyped("web_fetch", result);
});

test("ketch execution errors keep readable text and omit structured results", async () => {
    const { getTool } = setup(() => {
        throw new Error("missing ketch");
    });
    const result = await executeTool(getTool("web_fetch"), { url: "https://example.test" });
    assertEquals(result.isError, true);
    assertEquals(result.structuredContent, undefined);
    assertMatch(firstText(result), /Error running ketch: missing ketch/);
});

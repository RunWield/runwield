import { resolveToolExposure, toolRegistry } from "@runwield/tools";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { HelperBinaryExec } from "../helper-binary-exec.ts";

export interface KetchToolHost {
    cwd: string;
    exec: HelperBinaryExec;
}

const webSearch = toolRegistry.get("web_search");
const webFetch = toolRegistry.get("web_fetch");

const DEFAULT_WEB_SEARCH_BACKEND = "keenable";
const DEFAULT_WEB_CODE_SEARCH_BACKEND = "grepapp";
const DEFAULT_WEB_DOCS_SEARCH_BACKEND = "context7";
const WEB_SEARCH_ALTERNATES = ["ddg", "brave", "exa", "searxng"];
const WEB_CODE_SEARCH_ALTERNATES = ["sourcegraph", "github"];
const WEB_DOCS_SEARCH_ALTERNATES: string[] = [];

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type JsonRecord = { [key: string]: JsonValue };

function text(value: string): string {
    return value.trim() || "No results found.";
}

function cleanKetchMessage(result: { stdout: string; stderr: string }): string {
    return (result.stderr.trim() || result.stdout.trim()).split("\nUsage:")[0].trim();
}

function numberArg(value: number | undefined): string | null {
    if (!Number.isFinite(value) || value === undefined) return null;
    return String(Math.trunc(value));
}

function readRecord(value: JsonValue): JsonRecord | null {
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function readString(record: JsonRecord, key: string): string {
    const value = record[key];
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return "";
}

function parseJson(textToParse: string): JsonValue | null {
    try {
        return JSON.parse(textToParse) as JsonValue;
    } catch {
        return null;
    }
}

function asArrayJson(value: JsonValue | null): JsonValue[] | null {
    if (Array.isArray(value)) return value;
    const record = value ? readRecord(value) : null;
    const results = record?.results;
    return Array.isArray(results) ? results : null;
}

function formatFailure(exitCode: number, message: string, alternates: string[]): string {
    const alternatesText =
        alternates.length > 0 ? ` Alternate backends accepted by backend: ${alternates.join(", ")}.` : "";
    return `Error (exit ${exitCode}): ${message || "ketch returned no error text."}${alternatesText}`;
}

function resultRecords(raw: string) {
    return asArrayJson(parseJson(raw))?.flatMap((item) => {
        const record = readRecord(item);
        return record ? [record] : [];
    });
}

function searchOutput(raw: string, scrape: boolean, maxChars: number = webFetch.maxOutputChars) {
    const records = resultRecords(raw);
    if (!records) return { text: text(raw), truncated: false };
    const results = records.map((record) => ({
        title: readString(record, "title"),
        url: readString(record, "url"),
        ...(scrape ? { content: readString(record, "content") || readString(record, "markdown") } : {}),
    }));
    const formatted = text(
        results
            .map(({ title, url, content }) =>
                scrape
                    ? [`## ${title || url || "Result"}`, url, content].filter(Boolean).join("\n")
                    : [title, url].filter(Boolean).join(" - "),
            )
            .filter((line) => line.trim())
            .join("\n"),
    );
    const limited = scrape ? webSearch.limitText(formatted, maxChars) : { text: formatted, truncated: false };
    // Apply the same fused-output budget to the script data before serializing the result.
    let remaining = maxChars;
    const bounded = limited.truncated
        ? results.flatMap(({ title, url, content }) => {
              if (remaining <= 0) return [];
              remaining -= `## ${title || url || "Result"}\n${url}\n`.length;
              const excerpt = content?.slice(0, Math.max(0, remaining)) ?? "";
              remaining -= excerpt.length + 1;
              return [{ title, url, content: excerpt }];
          })
        : results;
    return { ...limited, structuredContent: { results: bounded, truncated: limited.truncated } };
}

function fetchOutput(raw: string, url: string, maxChars: number = webFetch.maxOutputChars) {
    const record = readRecord(parseJson(raw));
    const markdown = record ? readString(record, "markdown") : "";
    const limited = webFetch.limitText(text(markdown || raw), maxChars);
    if (!record || typeof record.markdown !== "string") return limited;
    const title = readString(record, "title");
    return {
        ...limited,
        structuredContent: {
            url: readString(record, "url") || url,
            ...(title ? { title } : {}),
            markdown: markdown.trim().slice(0, maxChars),
            truncated: limited.truncated,
        },
    };
}

function codeSearchOutput(raw: string) {
    const results = resultRecords(raw)?.map((record) => ({
        repo: readString(record, "repo"),
        path: readString(record, "path"),
        line: typeof record.line === "number" ? record.line : readString(record, "line"),
        snippet: readString(record, "snippet"),
        url: readString(record, "url"),
    }));
    if (!results) return { text: text(raw) };
    const lines = results.map(({ repo, path, line, snippet, url }) => {
        const location = [repo, path, line !== "" ? `line ${line}` : ""].filter(Boolean).join(" ");
        return [location, snippet, url].filter(Boolean).join("\n");
    });
    return { text: text(lines.filter((line) => line.trim()).join("\n\n")), structuredContent: { results } };
}

function docsSearchOutput(raw: string) {
    const results = resultRecords(raw)?.map((record) => ({
        library: readString(record, "library"),
        title: readString(record, "title"),
        snippet: readString(record, "snippet"),
    }));
    if (!results) return { text: text(raw) };
    const lines = results.map(({ library, title, snippet }) => [library, title, snippet].filter(Boolean).join("\n"));
    return { text: text(lines.filter((line) => line.trim()).join("\n\n")), structuredContent: { results } };
}

const webCodeSearch = toolRegistry.get("web_code_search");
const webDocsSearch = toolRegistry.get("web_docs_search");

export function createKetchTools(host: KetchToolHost, { codemodeActive = false } = {}): ToolDefinition[] {
    async function runKetch(args: string[], signal?: AbortSignal) {
        try {
            return await host.exec("ketch", args, { cwd: host.cwd, signal });
        } catch (error) {
            return {
                code: 1,
                stdout: "",
                stderr: `Error running ketch: ${error instanceof Error ? error.message : String(error)}`,
            };
        }
    }

    return [
        defineTool({
            ...webSearch.definition,
            exposure: resolveToolExposure(webSearch.definition, codemodeActive),
            async execute(_id, params, signal) {
                const args = ["search", "-b", params.backend || DEFAULT_WEB_SEARCH_BACKEND, "--json"];
                const limit = numberArg(params.limit);
                if (limit) args.push("--limit", limit);
                if (params.scrape) {
                    args.push("--scrape");
                    const maxChars = numberArg(params.maxChars);
                    if (maxChars) args.push("--max-chars", maxChars);
                }
                args.push(params.query);
                const result = await runKetch(args, signal);
                if (result.code !== 0) {
                    return {
                        content: [
                            {
                                type: "text" as const,
                                text: formatFailure(result.code, cleanKetchMessage(result), WEB_SEARCH_ALTERNATES),
                            },
                        ],
                        details: params,
                        isError: true,
                    };
                }
                const { text, truncated, ...structured } = searchOutput(
                    result.stdout || result.stderr || "",
                    Boolean(params.scrape),
                    params.maxChars,
                );
                return {
                    content: [{ type: "text" as const, text }],
                    details: { ...params, truncated },
                    ...structured,
                };
            },
        }),
        defineTool({
            ...webFetch.definition,
            exposure: resolveToolExposure(webFetch.definition, codemodeActive),
            async execute(_id, params, signal) {
                const result = await runKetch(["scrape", params.url, "--json"], signal);
                if (result.code !== 0) {
                    return {
                        content: [
                            {
                                type: "text" as const,
                                text: formatFailure(result.code, cleanKetchMessage(result), []),
                            },
                        ],
                        details: params,
                        isError: true,
                    };
                }
                const { text, truncated, ...structured } = fetchOutput(
                    result.stdout || result.stderr || "",
                    params.url,
                    params.maxChars,
                );
                return {
                    content: [{ type: "text" as const, text }],
                    details: { ...params, truncated },
                    ...structured,
                };
            },
        }),
        defineTool({
            ...webCodeSearch.definition,
            exposure: resolveToolExposure(webCodeSearch.definition, codemodeActive),
            async execute(_id, params, signal) {
                const args = ["code", "-b", params.backend || DEFAULT_WEB_CODE_SEARCH_BACKEND, "--json"];
                const limit = numberArg(params.limit);
                if (limit) args.push("--limit", limit);
                if (params.lang) args.push("--lang", params.lang);
                if (params.regex) args.push("--regex");
                args.push(params.query);
                const result = await runKetch(args, signal);
                if (result.code !== 0) {
                    return {
                        content: [
                            {
                                type: "text" as const,
                                text: formatFailure(result.code, cleanKetchMessage(result), WEB_CODE_SEARCH_ALTERNATES),
                            },
                        ],
                        details: params,
                        isError: true,
                    };
                }
                const { text, ...structured } = codeSearchOutput(result.stdout || result.stderr || "");
                return { content: [{ type: "text" as const, text }], details: params, ...structured };
            },
        }),
        defineTool({
            ...webDocsSearch.definition,
            exposure: resolveToolExposure(webDocsSearch.definition, codemodeActive),
            async execute(_id, params, signal) {
                const args = ["docs", "-b", DEFAULT_WEB_DOCS_SEARCH_BACKEND, "--json"];
                const limit = numberArg(params.limit);
                if (limit) args.push("--limit", limit);
                if (params.library) args.push("--library", params.library);
                const tokens = numberArg(params.tokens);
                if (tokens) args.push("--tokens", tokens);
                args.push(params.query);
                const result = await runKetch(args, signal);
                if (result.code === 5 && cleanKetchMessage(result).includes("ketch config set context7_api_key")) {
                    return {
                        content: [{ type: "text" as const, text: cleanKetchMessage(result) }],
                        details: params,
                        isError: true,
                    };
                }
                if (result.code !== 0) {
                    return {
                        content: [
                            {
                                type: "text" as const,
                                text: formatFailure(result.code, cleanKetchMessage(result), WEB_DOCS_SEARCH_ALTERNATES),
                            },
                        ],
                        details: params,
                        isError: true,
                    };
                }
                const { text, ...structured } = docsSearchOutput(result.stdout || result.stderr || "");
                return { content: [{ type: "text" as const, text }], details: params, ...structured };
            },
        }),
    ];
}

import { resolveToolExposure, toolRegistry, type CodeBatchOperation } from "@runwield/tools";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@runwield/parsing/jsonc";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import type { HelperBinaryExec } from "../helper-binary-exec.ts";

const codeBatch = toolRegistry.get("code_batch");

export interface CymbalToolHost {
    cwd: string;
    exec: HelperBinaryExec;
}

interface CymbalSourceLine {
    line: number;
    content: string;
}

interface CymbalOutlineSymbol {
    name: string;
    kind: string;
    start_line: number;
    end_line: number;
    depth?: number;
}

interface CymbalShowResult {
    error?: string;
    file?: string;
    lines?: CymbalSourceLine[];
    match_count?: number;
    also?: CymbalSymbolLocation[];
}

interface CymbalSymbolLocation extends CymbalOutlineSymbol {
    file: string;
    rel_path?: string;
}

type CymbalBatchEntry = CymbalShowResult | CymbalOutlineSymbol[] | null;

interface CymbalBatchResponse {
    results: Record<string, CymbalBatchEntry>;
}

interface CymbalReadResult {
    text: string;
    isError: boolean;
    structuredContent?: JsonValue;
}

function codeBatchTarget(operation: CodeBatchOperation): string {
    return operation.op === "show" ? operation.target : operation.file;
}

function formatNativeBatchEntry(entry: CymbalBatchEntry, op: CodeBatchOperation["op"]): string {
    if (entry === null) return "No results found.";
    if (typeof entry !== "object") throw new Error("Invalid result entry");
    if (!Array.isArray(entry) && typeof entry.error === "string") return `Error: ${entry.error}`;
    if (op === "outline" && Array.isArray(entry)) {
        return (
            entry
                .map((symbol) => {
                    if (
                        !symbol ||
                        typeof symbol.name !== "string" ||
                        typeof symbol.kind !== "string" ||
                        !Number.isInteger(symbol.start_line) ||
                        !Number.isInteger(symbol.end_line)
                    )
                        throw new Error("Invalid outline symbol");
                    const depth = Number.isInteger(symbol.depth) ? Math.max(0, Math.min(symbol.depth ?? 0, 20)) : 0;
                    return `${"  ".repeat(depth)}${symbol.kind} ${symbol.name} (L${symbol.start_line}-${symbol.end_line})`;
                })
                .join("\n") || "No results found."
        );
    }
    if (op === "show" && !Array.isArray(entry) && typeof entry.file === "string" && Array.isArray(entry.lines)) {
        const lines = entry.lines.map((line) => {
            if (!line || !Number.isInteger(line.line) || typeof line.content !== "string") {
                throw new Error("Invalid source line");
            }
            return `${line.line}: ${line.content}`;
        });
        const result = [`file: ${entry.file}`, ...lines];
        if (typeof entry.match_count === "number" && entry.match_count > 1) {
            result.push(
                `\n${entry.match_count} matching definitions; showing the first. Use a file-qualified target to disambiguate.`,
            );
        }
        if (Array.isArray(entry.also)) {
            for (const symbol of entry.also) {
                if (!symbol || typeof symbol.file !== "string" || !Number.isInteger(symbol.start_line)) {
                    throw new Error("Invalid alternative definition");
                }
                result.push(`Also: ${symbol.rel_path || symbol.file}:${symbol.start_line}`);
            }
        }
        return result.join("\n");
    }
    throw new Error("Unexpected result shape");
}

function parseNativeBatchResults(
    output: CymbalReadResult,
    targets: string[],
    op: CodeBatchOperation["op"],
): Map<string, CymbalReadResult> | undefined {
    if (output.isError) return new Map(targets.map((target) => [target, output]));
    let response: CymbalBatchResponse;
    try {
        response = JSON.parse(output.text);
    } catch {
        // Successful plain text has no per-target JSON to decode.
        return undefined;
    }
    if (
        !response ||
        typeof response !== "object" ||
        !response.results ||
        typeof response.results !== "object" ||
        Array.isArray(response.results)
    ) {
        return new Map(
            targets.map((target) => [
                target,
                {
                    text: "Error: Cymbal returned invalid batch JSON.",
                    isError: true,
                },
            ]),
        );
    }
    const results = new Map<string, CymbalReadResult>();
    for (const target of targets) {
        if (!Object.hasOwn(response.results, target)) {
            results.set(target, { text: "Error: Cymbal omitted this target from its batch response.", isError: true });
            continue;
        }
        try {
            const entry = response.results[target];
            results.set(target, {
                text: formatNativeBatchEntry(entry, op),
                isError: entry !== null && !Array.isArray(entry) && typeof entry.error === "string",
            });
        } catch {
            results.set(target, { text: "Error: Cymbal returned an invalid result for this target.", isError: true });
        }
    }
    return results;
}

// Preserve source lines and locations as text for callers outside Codemode.
function formatValue(value: JsonValue, indent = ""): string {
    if (Array.isArray(value)) return value.map((item) => formatValue(item, indent)).join("\n\n");
    if (value === null || typeof value !== "object") return String(value);
    return Object.entries(value)
        .map(([key, child]) => {
            if (child === null) return "";
            if (typeof child !== "object") return `${indent}${key}: ${String(child)}`;
            if (Array.isArray(child) && child.length === 0) return "";
            return `${indent}${key}:\n${formatValue(child, indent + "  ")}`;
        })
        .filter(Boolean)
        .join("\n");
}

function formatSingleResult(command: string, value: JsonValue) {
    if (command === "show" && Value.Check(showDefinition.outputSchema, value))
        return formatNativeBatchEntry(value, "show");
    if (command === "outline") {
        const wrapped = { results: value };
        if (Value.Check(outlineDefinition.outputSchema, wrapped))
            return formatNativeBatchEntry(wrapped.results, "outline");
    }
    if (command === "search") {
        const wrapped = { results: value };
        if (Value.Check(searchDefinition.outputSchema, wrapped)) {
            return wrapped.results
                .map((hit) =>
                    "snippet" in hit
                        ? `${hit.rel_path || hit.file}:${hit.line}: ${hit.snippet}`
                        : `${hit.kind} ${hit.name} — ${hit.rel_path || hit.file}:${hit.start_line}`,
                )
                .join("\n");
        }
    }
    return formatValue(value);
}

interface CodeReadDefinition {
    name: string;
    codemodeExposure: "conditional";
    outputSchema: TSchema;
}

const searchDefinition = toolRegistry.get("code_search").definition;
const structureDefinition = toolRegistry.get("code_structure").definition;
const implsDefinition = toolRegistry.get("code_impls").definition;
const importersDefinition = toolRegistry.get("code_importers").definition;
const showDefinition = toolRegistry.get("code_show").definition;
const outlineDefinition = toolRegistry.get("code_outline").definition;
const refsDefinition = toolRegistry.get("code_refs").definition;
const impactDefinition = toolRegistry.get("code_impact").definition;
const traceDefinition = toolRegistry.get("code_trace").definition;
const investigateDefinition = toolRegistry.get("code_investigate").definition;

export function createCymbalTools(host: CymbalToolHost, { codemodeActive = false } = {}): ToolDefinition[] {
    function exposed<Definition extends CodeReadDefinition>(definition: Definition) {
        return { ...definition, exposure: resolveToolExposure(definition, codemodeActive) };
    }
    async function runCymbal(args: string[], signal?: AbortSignal): Promise<CymbalReadResult> {
        signal?.throwIfAborted();
        try {
            const result = await host.exec("cymbal", ["--no-federate", "--json", ...args], { cwd: host.cwd, signal });
            signal?.throwIfAborted();
            if (result.code !== 0) {
                const errText = result.stderr.trim() || result.stdout.trim();
                const cleanErr = errText.split("\nUsage:")[0].trim();
                return { text: `Error (exit ${result.code}): ${cleanErr}`, isError: true };
            }
            return { text: result.stdout || result.stderr || "", isError: false };
        } catch (error) {
            signal?.throwIfAborted();
            return {
                text: `Error running cymbal: ${error instanceof Error ? error.message : String(error)}`,
                isError: true,
            };
        }
    }
    async function readSingle(
        definition: CodeReadDefinition,
        args: string[],
        signal?: AbortSignal,
    ): Promise<CymbalReadResult> {
        const output = await runCymbal(args, signal);
        if (output.isError) return output;
        let decoded: JsonValue;
        try {
            decoded = JSON.parse(output.text);
        } catch {
            return output;
        }
        const results =
            decoded !== null && typeof decoded === "object" && !Array.isArray(decoded) ? decoded.results : undefined;
        // Pi's script bridge transports JSON objects. Keep arrays under their results key.
        const payload = Array.isArray(results) ? { results } : results;
        if (!Value.Check(definition.outputSchema, payload) || results === undefined) {
            return { text: `Error: Cymbal returned invalid JSON data for ${args[0]}.`, isError: true };
        }
        return { text: formatSingleResult(args[0], results), isError: false, structuredContent: payload };
    }
    async function runTool<Details>(
        definition: CodeReadDefinition,
        args: string[],
        details: Details,
        signal?: AbortSignal,
    ) {
        const { text, ...output } = await readSingle(definition, args, signal);
        return {
            content: [{ type: "text" as const, text: text.trim() || "No results found." }],
            details,
            ...output,
        };
    }
    return [
        defineTool({
            ...exposed(searchDefinition),
            async execute(_id, params, signal) {
                const { query } = params;
                // Cymbal treats hyphens as query syntax in symbol search.
                if (/^\w+(?:-\w+)+$/.test(query)) {
                    return await runTool(searchDefinition, ["search", "--text", "--", query], params, signal);
                }
                return await runTool(searchDefinition, ["search", query], params, signal);
            },
        }),
        defineTool({
            ...exposed(structureDefinition),
            async execute(_id, params, signal) {
                return await runTool(structureDefinition, ["structure"], params, signal);
            },
        }),
        defineTool({
            ...exposed(implsDefinition),
            async execute(_id, params, signal) {
                return await runTool(implsDefinition, ["impls", params.symbol], params, signal);
            },
        }),
        defineTool({
            ...exposed(importersDefinition),
            async execute(_id, params, signal) {
                return await runTool(importersDefinition, ["importers", params.target], params, signal);
            },
        }),
        defineTool({
            ...exposed(showDefinition),
            async execute(_id, params, signal) {
                return await runTool(showDefinition, ["show", params.target], params, signal);
            },
        }),
        defineTool({
            ...exposed(outlineDefinition),
            async execute(_id, params, signal) {
                return await runTool(outlineDefinition, ["outline", params.file], params, signal);
            },
        }),
        defineTool({
            ...exposed(codeBatch.definition),
            async execute(_id, params, signal) {
                const validationError = codeBatch.validate(params);
                if (validationError) {
                    return {
                        content: [{ type: "text" as const, text: validationError }],
                        details: { operationCount: 0, truncated: false, results: [] },
                        isError: true,
                    };
                }
                const groups = new Map<CodeBatchOperation["op"], CodeBatchOperation[]>();
                for (const operation of params.operations) {
                    const group = groups.get(operation.op) ?? [];
                    group.push(operation);
                    groups.set(operation.op, group);
                }
                let hasTextFallback = false;
                const results = new Map<CodeBatchOperation["op"], Map<string, CymbalReadResult>>();
                for (const [op, operations] of groups) {
                    signal?.throwIfAborted();
                    const targets = [...new Set(operations.map(codeBatchTarget))];
                    if (targets.length === 1) {
                        const target = targets[0];
                        const output = await readSingle(
                            op === "show" ? showDefinition : outlineDefinition,
                            [op, target],
                            signal,
                        );
                        hasTextFallback ||= !output.isError && output.structuredContent === undefined;
                        results.set(op, new Map([[target, output]]));
                    } else {
                        const output = await runCymbal([op, "--", ...targets], signal);
                        const parsed = parseNativeBatchResults(output, targets, op);
                        hasTextFallback ||= parsed === undefined;
                        results.set(op, parsed ?? new Map(targets.map((target) => [target, output])));
                    }
                    signal?.throwIfAborted();
                }
                const report = codeBatch.report(
                    params.operations.map((operation) => ({
                        operation,
                        ...results.get(operation.op)!.get(codeBatchTarget(operation))!,
                    })),
                );
                return {
                    content: [{ type: "text" as const, text: report.text }],
                    details: report.details,
                    isError: report.isError,
                    ...(report.isError || hasTextFallback ? {} : { structuredContent: report.structuredContent }),
                };
            },
        }),
        defineTool({
            ...exposed(refsDefinition),
            async execute(_id, params, signal) {
                return await runTool(refsDefinition, ["refs", params.symbol], params, signal);
            },
        }),
        defineTool({
            ...exposed(impactDefinition),
            async execute(_id, params, signal) {
                return await runTool(impactDefinition, ["impact", params.symbol], params, signal);
            },
        }),
        defineTool({
            ...exposed(traceDefinition),
            async execute(_id, params, signal) {
                return await runTool(traceDefinition, ["trace", params.symbol], params, signal);
            },
        }),
        defineTool({
            ...exposed(investigateDefinition),
            async execute(_id, params, signal) {
                return await runTool(investigateDefinition, ["investigate", params.symbol], params, signal);
            },
        }),
    ];
}

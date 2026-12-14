import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { JsonValue, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { estimateContextTextTokens } from "../session-context-report.ts";

/** Tool metadata for estimating schema and resident-context token counts. */
export interface ToolExposureObservation {
    name: string;
    description?: string;
    parameters?: ToolDefinition["parameters"] | JsonValue;
    residentTokens?: number;
}

/** Tool results from Pi or JSON supplied by a native backend. */
export type ToolResultObservation = AgentToolResult | ToolResultMessage | JsonValue;

interface BatchOperationMetrics {
    batchKind: "show" | "outline";
    status: "success" | "error" | "truncated" | "unavailable";
    truncated: boolean | null;
}

interface ToolResultMeasurements {
    resultBytes: number | null;
    resultTokens: number | null;
    imageCount: number;
    truncated: boolean | null;
}

interface ObservedBatchOperation {
    op?: JsonValue;
    kind?: JsonValue;
    type?: JsonValue;
}

interface ObservedBatchResult {
    status?: JsonValue;
    isError?: JsonValue;
    error?: JsonValue;
    truncated?: JsonValue;
}

interface ObservedToolResultFields {
    results?: JsonValue;
    details?: JsonValue;
    truncated?: JsonValue;
    text?: JsonValue;
    content?: JsonValue;
}

interface ObservedToolContent {
    type?: JsonValue;
    text?: JsonValue;
}

function readStringArgument<Value>(value: Value, key: "command" | "action"): string | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return;
    const argument =
        key === "command"
            ? "command" in value
                ? value.command
                : undefined
            : "action" in value
              ? value.action
              : undefined;
    return typeof argument === "string" ? argument : undefined;
}

function classifyBashCommand(command: string): string {
    const trimmed = command.trim();
    if (/^(deno|npm|pnpm|yarn|bun|make|ninja|cargo|go|pytest|python\s+-m\s+pytest|mvn|gradle)\b/.test(trimmed)) {
        return /(test|check|lint|fmt|format|ci|build|pytest)/.test(trimmed) ? "validation_command" : "package_manager";
    }
    if (/^git\b/.test(trimmed)) return "git";
    if (/^(ls|find|grep|rg|cat|sed|awk|pwd|mkdir|rm|cp|mv|touch|chmod)\b/.test(trimmed)) return "filesystem";
    return "shell_other";
}

export function classifyToolSubUsage<Args>(toolName: string, args?: Args): string {
    if (toolName === "bash") {
        const command = readStringArgument(args, "command") ?? "";
        return classifyBashCommand(command);
    }
    if (toolName === "code_search") return "search";
    if (toolName === "code_show") return "read";
    if (toolName === "code_outline") return "outline";
    if (toolName === "code_refs") return "refs";
    if (toolName === "code_impact") return "impact";
    if (toolName === "code_trace" || toolName === "code_investigate" || toolName === "code_impls") return "trace";
    if (toolName === "code_batch") return "read";
    if (toolName === "code_importers" || toolName === "code_structure") return "search";
    if (toolName === "memory_recall" || toolName === "memory_recall_global") return "read";
    if (toolName === "memory") {
        const action = readStringArgument(args, "action") ?? "recall";
        if (action === "recall") return "read";
        return action === "delete" ? "delete" : "write";
    }
    if (toolName === "memory_write") {
        const action = readStringArgument(args, "action") ?? "store";
        return action === "delete" ? "delete" : "write";
    }
    if (toolName === "memory_store" || toolName === "memory_store_global") return "write";
    if (toolName === "memory_delete") return "delete";
    if (toolName === "read") return "read";
    if (toolName === "grep") return "search";
    if (toolName === "find" || toolName === "ls") return "list";
    if (toolName === "edit" || toolName === "edit_docs") return "edit";
    if (toolName === "multi_file_edit") return "multi_edit";
    if (toolName === "write" || toolName === "write_docs") return "write";
    if (toolName === "triage_report") return "triage";
    if (toolName === "plan_written") return "plan_written";
    if (toolName === "task_completed") return "task_completed";
    if (toolName === "user_interview") return "user_interview";
    if (/browser|agent-browser|screenshot|navigate|click|type/i.test(toolName)) {
        if (/screenshot/i.test(toolName)) return "screenshot";
        if (/navigate|open|goto/i.test(toolName)) return "navigate";
        if (/click|type|fill|press|select|interact/i.test(toolName)) return "interact";
        if (/inspect|snapshot|console|network/i.test(toolName)) return "inspect";
        return "browser_other";
    }
    return "other";
}

const KNOWN_GIT_SUBCOMMANDS = new Set([
    "status",
    "diff",
    "log",
    "show",
    "add",
    "commit",
    "checkout",
    "switch",
    "branch",
    "worktree",
    "fetch",
    "pull",
    "push",
    "stash",
    "rebase",
    "merge",
    "reset",
    "restore",
    "remote",
    "rev-parse",
    "tag",
    "clean",
    "rm",
]);

const KNOWN_DENO_PUBLIC_TASKS = new Set(["test", "check", "lint", "fmt", "ci", "seams:check", "build"]);

const KNOWN_PACKAGE_TASKS = new Set(["test", "check", "lint", "fmt", "ci", "build"]);

const KNOWN_SAFE_BINARIES = new Set([
    "ls",
    "find",
    "grep",
    "rg",
    "cat",
    "head",
    "tail",
    "sed",
    "awk",
    "pwd",
    "cd",
    "mkdir",
    "rm",
    "cp",
    "mv",
    "touch",
    "chmod",
    "wc",
    "diff",
    "curl",
    "jq",
    "sleep",
    "echo",
    "cmake",
]);

/**
 * Normalizes a bash command line into ordered safe labels.
 * Strips all arguments, flags, environment assignments, paths, redirects, and literal values.
 * Dynamic expressions, command substitution, or malformed syntax result in ["unknown"].
 */
export function normalizeBashCommand(command: string): string[] {
    if (!command || typeof command !== "string") return ["unknown"];
    const trimmed = command.trim();
    if (!trimmed) return ["unknown"];

    // Detect dynamic expressions, command substitutions, expansions, and backticks.
    if (
        /`|\$\(|\$\{|\$\(\(|\$\[|\$[A-Za-z_0-9@*?#$!-]|<[<(]|<<|[\r\n]|\(/.test(trimmed) ||
        /\b(?:sh|bash|zsh|dash)\s+-c\b|(?:^|[;&|]\s*)\b(?:sh|bash|zsh|dash)\b/.test(trimmed) ||
        !isBalancedQuoting(trimmed)
    ) {
        return ["unknown"];
    }

    // Split safely by shell pipeline/chain operators: |, &&, ||, ;, &
    const segments = splitShellSegments(trimmed);
    if (!segments) return ["unknown"];
    const labels: string[] = [];

    for (const segment of segments) {
        const label = classifySingleCommandSegment(segment);
        if (label) labels.push(label);
    }

    return labels.length > 0 ? labels : ["other"];
}

function isBalancedQuoting(input: string): boolean {
    let singleOpen = false;
    let doubleOpen = false;
    for (let i = 0; i < input.length; i++) {
        const char = input[i];
        if (char === "\\" && (singleOpen || doubleOpen)) {
            i++;
            continue;
        }
        if (char === "'" && !doubleOpen) singleOpen = !singleOpen;
        else if (char === '"' && !singleOpen) doubleOpen = !doubleOpen;
    }
    return !singleOpen && !doubleOpen;
}

function splitShellSegments(input: string): string[] | null {
    const segments: string[] = [];
    let current = "";
    let singleOpen = false;
    let doubleOpen = false;

    for (let i = 0; i < input.length; i++) {
        const char = input[i];
        if (char === "'" && !doubleOpen) singleOpen = !singleOpen;
        else if (char === '"' && !singleOpen) doubleOpen = !doubleOpen;

        if (!singleOpen && !doubleOpen) {
            const prevChar = i > 0 ? input[i - 1] : "";
            if (char === "&" && (prevChar === ">" || prevChar === "<")) {
                current += char;
                continue;
            }

            if (char === "|" || char === "&" || char === ";") {
                if (char === "|" && input[i + 1] === "|") {
                    i++;
                } else if (char === "&" && input[i + 1] === "&") {
                    i++;
                }
                if (!current.trim()) return null;
                segments.push(current.trim());
                current = "";
                continue;
            }
        }
        current += char;
    }
    if (!current.trim()) return null;
    segments.push(current.trim());
    return segments;
}

function tokenizeCommandWords(segment: string): string[] {
    // Strip redirection like > /dev/null, 2>&1, >> file, < file
    const cleaned = segment.replace(/>>\s*\S+|>\s*\S+|2>&1|<&[0-9]+|<\s*\S+/g, " ").trim();
    const words: string[] = [];
    let current = "";
    let singleOpen = false;
    let doubleOpen = false;

    for (let i = 0; i < cleaned.length; i++) {
        const char = cleaned[i];
        if (char === "'" && !doubleOpen) {
            singleOpen = !singleOpen;
            continue;
        }
        if (char === '"' && !singleOpen) {
            doubleOpen = !doubleOpen;
            continue;
        }
        if (!singleOpen && !doubleOpen && /\s/.test(char)) {
            if (current) {
                words.push(current);
                current = "";
            }
            continue;
        }
        current += char;
    }
    if (current) words.push(current);
    return words;
}

function classifySingleCommandSegment(segment: string): string {
    const rawTokens = tokenizeCommandWords(segment);
    // Strip leading env assignments: FOO=bar, A=1
    const tokens = rawTokens.filter((token) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
    if (tokens.length === 0) return "other";

    let binary = tokens[0].trim();
    if (binary.includes("/") || binary.includes("\\")) {
        binary = binary.split(/[\\/]/).pop() || binary;
    }

    if (binary === "git") {
        const sub = tokens[1]?.trim().toLowerCase();
        if (sub && KNOWN_GIT_SUBCOMMANDS.has(sub)) return `git ${sub}`;
        return "git other";
    }

    if (binary === "deno") {
        const sub = tokens[1]?.trim().toLowerCase();
        if (sub === "task") {
            const task = tokens[2]?.trim().toLowerCase();
            if (task && KNOWN_DENO_PUBLIC_TASKS.has(task)) return `deno task ${task}`;
            return "deno task other";
        }
        if (sub && ["test", "check", "lint", "fmt", "run", "compile"].includes(sub)) {
            return `deno ${sub}`;
        }
        return "deno other";
    }

    if (binary === "npm") {
        const sub = tokens[1]?.trim().toLowerCase();
        if (sub === "test") return "npm test";
        if (sub === "run") {
            const task = tokens[2]?.trim().toLowerCase();
            if (task && KNOWN_PACKAGE_TASKS.has(task)) return `npm run ${task}`;
            return "npm run other";
        }
        if (sub && ["ci", "install", "build"].includes(sub)) return `npm ${sub}`;
        return "npm other";
    }

    if (binary === "pnpm" || binary === "yarn" || binary === "bun") {
        const sub = tokens[1]?.trim().toLowerCase();
        if (sub === "test") return `${binary} test`;
        if (sub === "run") {
            const task = tokens[2]?.trim().toLowerCase();
            if (task && KNOWN_PACKAGE_TASKS.has(task)) return `${binary} run ${task}`;
            return `${binary} run other`;
        }
        if (sub && ["ci", "install", "build"].includes(sub)) return `${binary} ${sub}`;
        return `${binary} other`;
    }

    if (binary === "cargo") {
        const sub = tokens[1]?.trim().toLowerCase();
        if (sub && ["test", "check", "build", "clippy"].includes(sub)) return `cargo ${sub}`;
        return "cargo other";
    }

    if (binary === "go") {
        const sub = tokens[1]?.trim().toLowerCase();
        if (sub && ["test", "build", "vet"].includes(sub)) return `go ${sub}`;
        return "go other";
    }

    if (binary === "pytest") return "pytest";

    if (binary === "python" || binary === "python3") {
        const rest = tokens.slice(1).join(" ");
        if (rest.includes("-m pytest")) return "pytest";
        return "python other";
    }

    if (KNOWN_SAFE_BINARIES.has(binary)) return binary;

    return "other";
}

/**
 * Extracts action and scope from Memory tool calls.
 * Omits query, content, tags, and document IDs.
 */
export function classifyMemoryOperation(
    toolName: string,
    args?: ToolCall["arguments"],
): { action: "recall" | "store" | "delete"; scope: "project" | "global" | "unified" } | null {
    const record = args && typeof args === "object" ? args : {};

    // Check if mnemoteca CLI command line was passed
    if (typeof record.CommandLine === "string" || typeof record.command === "string") {
        const cmd = ((record.CommandLine || record.command) as string).toLowerCase();
        if (cmd.includes("mnemoteca")) {
            let action: "recall" | "store" | "delete" = "recall";
            if (cmd.includes(" add ") || cmd.includes(" store ")) action = "store";
            else if (cmd.includes(" delete ") || cmd.includes(" rm ")) action = "delete";
            else action = "recall";

            const scope: "project" | "global" | "unified" =
                cmd.includes(" -g") || cmd.includes(" --global") ? "global" : "project";
            return { action, scope };
        }
    }

    if (!toolName.startsWith("memory") && !record.action) return null;

    let action: "recall" | "store" | "delete" = "recall";
    if (toolName === "memory" || !toolName) {
        if (record.action === "store") action = "store";
        else if (record.action === "delete") action = "delete";
        else action = "recall";
    } else if (toolName.includes("store") || toolName.includes("write")) {
        action = record.action === "delete" ? "delete" : "store";
    } else if (toolName.includes("delete")) {
        action = "delete";
    }

    let scope: "project" | "global" | "unified" = "project";
    if (action === "recall") {
        scope = "unified";
    } else {
        if (toolName.endsWith("_global") || record.scope === "global") scope = "global";
        else scope = "project";
    }

    return { action, scope };
}

/**
 * Extracts requested code_batch child operations and statuses.
 * Excludes symbol names, file paths, and source code.
 */
export function extractCodeBatchOperations(
    args?: ToolCall["arguments"],
    result?: ToolResultObservation,
): BatchOperationMetrics[] {
    const record = args && typeof args === "object" ? args : {};
    const operations: readonly JsonValue[] = Array.isArray(record.operations) ? record.operations : [];
    if (operations.length === 0) return [];

    let resultItems: ObservedBatchResult[] = [];
    if (result && typeof result === "object") {
        const fields = result as ObservedToolResultFields;
        const details =
            fields.details && typeof fields.details === "object" ? (fields.details as ObservedToolResultFields) : null;
        const items: readonly JsonValue[] = Array.isArray(fields.results)
            ? fields.results
            : Array.isArray(details?.results)
              ? details.results
              : [];
        resultItems = items.filter((item) => Boolean(item && typeof item === "object")) as ObservedBatchResult[];
    }

    return operations.map((op, index) => {
        const opObj = op && typeof op === "object" ? (op as ObservedBatchOperation) : {};
        const opKind =
            typeof opObj.op === "string"
                ? opObj.op
                : typeof opObj.kind === "string"
                  ? opObj.kind
                  : typeof opObj.type === "string"
                    ? opObj.type
                    : "";
        const batchKind: "show" | "outline" = opKind === "outline" ? "outline" : "show";

        const resItem = resultItems[index];
        let status: "success" | "error" | "truncated" | "unavailable" = "unavailable";
        let truncated: boolean | null = null;

        if (resItem) {
            if (typeof resItem.truncated === "boolean") truncated = resItem.truncated;
            if (resItem.status === "success") status = "success";
            if (resItem.status === "error" || resItem.isError === true || resItem.error) status = "error";
            else if (resItem.status === "truncated" || resItem.truncated === true) {
                status = "truncated";
                truncated = true;
            }
        }

        return { batchKind, status, truncated };
    });
}

/**
 * Estimates schema-only tokens and resident-context tokens for a Tool Definition.
 */
export function estimateToolSchemaTokens(definition: ToolExposureObservation): {
    schemaTokens: number;
    residentTokens: number;
} {
    const schemaString = definition.parameters ? JSON.stringify(definition.parameters) : "";
    const schemaTokens = estimateContextTextTokens(schemaString);
    const residentTokens =
        definition.residentTokens ??
        estimateContextTextTokens(
            `Tool: ${definition.name}\nDescription: ${definition.description || ""}\nParameters schema: ${schemaString}`,
        );
    return { schemaTokens, residentTokens };
}

export function evaluateToolResultMetrics(
    result: ToolResultObservation | undefined,
    explicitTruncated?: boolean | null,
): ToolResultMeasurements {
    if (result === undefined || result === null) {
        return {
            resultBytes: null,
            resultTokens: null,
            imageCount: 0,
            truncated: explicitTruncated ?? null,
        };
    }

    let text = "";
    let imageCount = 0;
    let foundTruncated = explicitTruncated ?? null;

    if (typeof result === "string") {
        text = result;
    } else if (typeof result === "object") {
        const obj = result as ObservedToolResultFields;
        if (typeof obj.truncated === "boolean") foundTruncated = obj.truncated;
        const details =
            obj.details && typeof obj.details === "object" ? (obj.details as ObservedToolResultFields) : null;
        if (typeof details?.truncated === "boolean") foundTruncated = details.truncated;

        if (Array.isArray(obj.content)) {
            const content: readonly JsonValue[] = obj.content;
            for (const item of content) {
                if (item && typeof item === "object") {
                    const block = item as ObservedToolContent;
                    if (block.type === "text" && typeof block.text === "string") {
                        text += (text ? "\n" : "") + block.text;
                    } else if (block.type === "image") {
                        imageCount++;
                    }
                }
            }
        } else if (typeof obj.text === "string") {
            text = obj.text;
        }
    }

    const resultBytes = text ? new TextEncoder().encode(text).byteLength : 0;
    const resultTokens = text ? estimateContextTextTokens(text) : 0;

    return {
        resultBytes,
        resultTokens,
        imageCount,
        truncated: foundTruncated,
    };
}

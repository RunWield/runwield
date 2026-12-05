import { workflowMetrics, type JournalResult } from "@runwield/workflow/metrics";

interface ActiveToolCall {
    subUsage: string;
    startedAt: number;
}

const activeToolCalls = new Map<string, ActiveToolCall>();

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

export function recordToolCallStarted<Args>(
    toolCallId: string,
    toolName: string,
    args: Args,
    cwd: string,
    agentName?: string,
): Promise<JournalResult> {
    const subUsage = classifyToolSubUsage(toolName, args);
    activeToolCalls.set(toolCallId, { subUsage, startedAt: Date.now() });
    return workflowMetrics.recording.record(
        {
            category: "tool_usage",
            event: "tool_call_started",
            agentName,
            details: { toolName, subUsage },
        },
        cwd,
    );
}

export function recordToolCallFinished(
    toolCallId: string,
    toolName: string,
    isError: boolean,
    cwd: string,
    agentName?: string,
): Promise<JournalResult> {
    const started = activeToolCalls.get(toolCallId);
    activeToolCalls.delete(toolCallId);
    const now = Date.now();
    return workflowMetrics.recording.record(
        {
            category: "tool_usage",
            event: "tool_call_finished",
            agentName,
            details: {
                toolName,
                subUsage: started?.subUsage || classifyToolSubUsage(toolName),
                isError,
                durationMs: started ? now - started.startedAt : undefined,
            },
        },
        cwd,
    );
}

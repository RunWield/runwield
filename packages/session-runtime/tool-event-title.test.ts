import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { test } from "node:test";
import { createReplayEvents } from "@runwield/session-runtime/transcript";
import { describeRuntimeTool } from "@runwield/session-runtime/events";
import { WORKFLOW_TOOL_EVENT_CUSTOM_TYPE } from "@runwield/workflow/events";

test("saved native, legacy and extension tool calls replay with useful titles and action kinds", () => {
    const fixtures = [
        { name: "run_command", args: { CommandLine: "git status" }, title: "run_command git status", kind: "execute" },
        {
            name: "view_file",
            args: { AbsolutePath: "/project/README.md" },
            title: "view_file /project/README.md",
            kind: "read",
        },
        { name: "git_status", args: {}, title: "git_status", kind: "read" },
        { name: "git_status", args: { path: "packages/tools" }, title: "git_status packages/tools", kind: "read" },
        { name: "git_diff", args: {}, title: "git_diff summary unstaged", kind: "read" },
        {
            name: "git_diff",
            args: { mode: "patch", scope: "range", target: "HEAD~1..HEAD", paths: ["a.ts", "b.ts"] },
            title: "git_diff patch HEAD~1..HEAD a.ts +1 files",
            kind: "read",
        },
        { name: "write_docs", args: { path: "docs/report.md" }, title: "write_docs docs/report.md", kind: "edit" },
        {
            name: "grep",
            args: { pattern: "SessionRuntime", path: ["src", "tests"] },
            title: "grep SessionRuntime in src tests",
            kind: "search",
        },
        { name: "memory", args: { action: "delete", id: 42 }, title: "memory - delete: id: 42", kind: "delete" },
        {
            name: "memory_store",
            args: { content: "Historical transcript memory" },
            title: "memory_store Historical transcript memory",
            kind: "other",
        },
        {
            name: "web_fetch",
            args: { url: "https://example.test/guide" },
            title: "web_fetch https://example.test/guide",
            kind: "fetch",
        },
        {
            name: "pair_checkpoint",
            args: { summary: "Rendered the responsive account settings form with validation states and diagnostics" },
            title: "pair_checkpoint Rendered the responsive account settings form with valida...",
            kind: "other",
        },
        { name: "external_fixture", args: {}, title: "external_fixture", kind: "other" },
    ];
    const events = createReplayEvents(
        "tool-replay",
        fixtures.map((fixture, index) => ({
            type: "message",
            id: `entry-${index}`,
            message: {
                role: "assistant",
                content: [{ type: "toolCall", id: `call-${index}`, name: fixture.name, arguments: fixture.args }],
            },
        })),
    );
    assertEquals(
        events
            .filter((event) => event.type === "tool_start")
            .map((event) => ({ title: event.title, kind: event.kind })),
        fixtures.map((fixture) => ({ title: fixture.title, kind: fixture.kind })),
    );
});

test("Plan tool titles keep the call target when there is no result title", () => {
    assertEquals(describeRuntimeTool("read_plan", { id: "p" }, { planTitle: "" }).title, "Read Plan: p");
    assertEquals(describeRuntimeTool("read_plan", undefined).title, "Read Plan");
    assertEquals(
        describeRuntimeTool("write_plan", { name: "draft" }, { planTitle: 42 }).title,
        "Save Plan draft: draft",
    );
    for (const [mode, action] of [
        ["delete", "Delete Plan draft"],
        ["archive", "Archive Plan"],
        ["verify_and_archive", "Verify and archive Plan"],
    ]) {
        assertEquals(describeRuntimeTool("write_plan", { id: "p", mode }, { id: "p" }).title, `${action}: p`);
    }
    assertEquals(describeRuntimeTool("bash", { command: "echo hi" }, { planTitle: "Plan" }).title, "$ echo hi");
});

test("CORE-TUI-PLAN-BLOCK-4: replayed plan tool TOOL_END carries the result title", () => {
    const events = createReplayEvents("plan-replay", [
        {
            type: "message",
            id: "plan-calls",
            message: {
                role: "assistant",
                content: [
                    { type: "toolCall", id: "read", name: "read_plan", arguments: { id: "plan-id" } },
                    { type: "toolCall", id: "save", name: "write_plan", arguments: { name: "draft" } },
                    {
                        type: "toolCall",
                        id: "review",
                        name: "write_plan",
                        arguments: { id: "plan-id", mode: "review" },
                    },
                    { type: "toolCall", id: "old-read", name: "read_plan", arguments: { id: "old-id" } },
                ],
            },
        },
        {
            type: "custom",
            id: "review-journal",
            customType: WORKFLOW_TOOL_EVENT_CUSTOM_TYPE,
            data: { toolCallId: "review", kind: "plan_review", state: "accepted", payload: { planName: "draft" } },
        },
        ...[
            { toolCallId: "read", toolName: "read_plan", title: "Show Plan titles" },
            { toolCallId: "save", toolName: "write_plan", title: "Updated Plan title" },
            { toolCallId: "review", toolName: "write_plan", title: "Updated Plan title" },
            { toolCallId: "old-read", toolName: "read_plan" },
        ].map(({ toolCallId, toolName, title }) => ({
            type: "message",
            id: `result-${toolCallId}`,
            message: {
                role: "toolResult",
                toolCallId,
                toolName,
                content: [{ type: "text", text: "Plan result" }],
                details: title ? { planTitle: title } : null,
            },
        })),
    ]);
    assertEquals(
        events.filter((event) => event.type === "tool_end").map(({ toolCallId, title }) => [toolCallId, title]),
        [
            ["read", "Read Plan: Show Plan titles"],
            ["save", "Save Plan draft: Updated Plan title"],
            ["review", "Review Plan: Updated Plan title"],
            ["old-read", "Read Plan: old-id"],
        ],
    );
});

test("R1-4: decision-only Plan Deviation titles identify each finding and decision", () => {
    const { title } = describeRuntimeTool("record_plan_deviation", {
        findingDecisions: [
            { findingId: "R1-1", decision: "deferred" },
            { findingId: "R1-2", decision: "wont_fix" },
        ],
    });
    assertEquals(title, "record_plan_deviation R1-1: Deferred, R1-2: Won't fix");
});

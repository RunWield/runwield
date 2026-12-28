import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionMcpTurn } from "@runwield/session-runtime/mcp/turn";

test("Claude Code prompt includes tool name mapping", () => {
    const prompt = sessionMcpTurn.promptAppendix({ host: "Claude Code" });
    assert.ok(prompt.includes("## Tool Name Mapping"));
    assert.ok(prompt.includes("`bash` -> `Bash`"));
    assert.ok(prompt.includes("`write`, `write_docs` -> `Write`"));
    assert.ok(prompt.includes("`edit`, `edit_docs` -> `Edit`"));
    assert.ok(prompt.includes("`read`, `view` -> `Read`"));
});

test("Antigravity prompt includes tool name mapping", () => {
    const prompt = sessionMcpTurn.promptAppendix({ host: "Antigravity" });
    assert.ok(prompt.includes("## Tool Name Mapping"));
    assert.ok(prompt.includes("`bash` -> `run_command`"));
    assert.ok(prompt.includes("`write`, `write_docs` -> `write_file`"));
    assert.ok(prompt.includes("`edit`, `edit_docs` -> `edit_file`"));
    assert.ok(prompt.includes("`read`, `view` -> `read_file`"));
});

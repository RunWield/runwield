import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { walkSourceFiles } from "./source-files.ts";

test("first-party app and package sources and tests participate in the type gate", async () => {
    const files = await walkSourceFiles();
    assert(files.includes("apps/plan-server/remote-server.ts"));
    assert(files.includes("apps/plan-server/workspace-remote-server.test.ts"));
    assert(files.includes("apps/tui/tui.ts"));
    assert(files.includes("apps/tui/tui.test.ts"));
    assert(files.includes("packages/langfuse-exporter/exporter.ts"));
    assert(files.includes("packages/langfuse-exporter/installation.test.ts"));
    assert(!files.some((file) => file.startsWith("src/ui/workspace/")));
    assert(!files.some((file) => file.startsWith("apps/plan-server/react/")));
});

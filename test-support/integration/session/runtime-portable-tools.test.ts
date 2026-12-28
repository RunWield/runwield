import {
    fauxAssistantMessage,
    fauxText,
    fauxToolCall,
    getCurrentSystemPrompt,
    getCurrentTools,
} from "@earendil-works/pi-ai";
import { equal, ok } from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";
import { SessionHost } from "@runwield/session-runtime/host";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";

test("portable provider turn receives real read tool bytes", async () => {
    await withRuntimeCommandFixture("portable-tools-", async ({ projectRoot, setModelResponseFactories }) => {
        const marker = `portable-file-${crypto.randomUUID()}`;
        await writeFile(join(projectRoot, "readme.txt"), marker);
        let sawToolBytes = false;
        let toolNames: string[] = [];
        let systemPrompt = "";
        setModelResponseFactories([
            (context) => {
                toolNames = getCurrentTools(context.messages).map((tool) => tool.name);
                systemPrompt = getCurrentSystemPrompt(context.messages);
                return fauxAssistantMessage(fauxToolCall("read", { path: "readme.txt" }));
            },
            (context) => {
                sawToolBytes = context.messages.some(
                    (message) =>
                        message.role === "toolResult" &&
                        !message.isError &&
                        JSON.stringify(message.content).includes(marker),
                );
                return fauxAssistantMessage(fauxText("Read completed."));
            },
        ]);
        const runtime = new SessionRuntime({
            sessionHost: new SessionHost(),
            sessionStore: openFileSessionStore(),
            ownerProcessKind: "test",
            ownerInstanceId: crypto.randomUUID(),
        });
        try {
            const { sessionId: id } = await runtime.createSession({ cwd: projectRoot, selectDefaultAgent: true });
            await runtime.promptUserTurn(id, { initialRequest: "Read readme.txt." });
            equal(await runtime.getLastAssistantText(id), "Read completed.");
            ok(toolNames.includes("memory"), `memory extension is available: ${toolNames.join(", ")}`);
            ok(toolNames.includes("codemode"), "Codemode is available to the provider");
            ok(!toolNames.includes("code_search"), "code search is not a direct tool when Codemode is active");
            ok(
                /<codemode>[\s\S]*### `code_search`[\s\S]*<\/codemode>/.test(systemPrompt),
                "Codemode advertises code search",
            );
            ok(sawToolBytes, "provider receives successful read result containing the real file bytes");
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

import process from "node:process";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { readFile } from "node:fs/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { getRunWieldSessionDir } from "@runwield/session-runtime/persistence/host";
import { NO_OPEN_BROWSER_PORT } from "@runwield/resources/browser";
import { createInteractiveTuiComposition } from "./interactive-tui-composition.ts";
import { VirtualTerminal } from "./testing/virtual-terminal.ts";

test("TUI reopens a long saved transcript through its last reply without rewriting it", async () => {
    await withRuntimeCommandFixture("tui-complete-replay-", async ({ projectRoot }) => {
        const manager = SessionManager.create(projectRoot, getRunWieldSessionDir(projectRoot));
        const texts = Array.from({ length: 450 }, (_, index) => `Saved reply ${String(index + 1).padStart(3, "0")}.`);
        for (const text of texts) manager.appendMessage(fauxAssistantMessage(fauxText(text)));
        const transcriptPath = manager.getSessionFile();
        if (!transcriptPath) throw new Error("Replay fixture did not save its transcript");
        const before = await readFile(transcriptPath);
        process.chdir(projectRoot);
        const terminal = new VirtualTerminal({ columns: 120, rows: 35 });
        const replies: string[] = [];
        const composition = await createInteractiveTuiComposition(null, {
            browser: NO_OPEN_BROWSER_PORT,
            terminal,
            skipModelWelcome: true,
            sessionStartMode: "continue",
            resumeSessionId: manager.getSessionId(),
            onSessionReady: (id, runtime) => {
                runtime.subscribeSessionEvents(id, (event) => {
                    if (event.type === "assistant_text_delta") replies.push(event.delta);
                });
            },
        });
        try {
            await composition.waitForIdle();
            await terminal.flush();
            assertEquals(replies, texts);
            assertStringIncludes(terminal.getScreenText(), "Saved reply 450.");
            assertEquals(await readFile(transcriptPath), before);
        } finally {
            await composition.dispose();
        }
    });
});

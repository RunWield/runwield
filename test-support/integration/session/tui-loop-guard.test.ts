import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { assertEquals } from "../../assertions.ts";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { createInteractiveCompositionHarness } from "../../../apps/tui/testing/interactive-composition-fixture.ts";

test("a genuine loop stop keeps the submitted message out of the TUI editor", async () => {
    await withRuntimeCommandFixture("tui-loop-stop-", async ({ setModelResponseFactories }) => {
        const readMissing = () => fauxAssistantMessage(fauxToolCall("read", { path: "missing-loop-probe.txt" }));
        setModelResponseFactories([
            readMissing,
            readMissing,
            readMissing,
            ({ messages }) => {
                const followUp = messages.findLast((message) => message.role === "user");
                assertEquals(JSON.stringify(followUp?.content).includes("Send a fresh request."), true);
                assertEquals(JSON.stringify(followUp?.content).includes("Read the missing loop probe."), false);
                return fauxAssistantMessage("Follow-up received.");
            },
        ]);
        const harness = createInteractiveCompositionHarness({ initialAgentName: "operator" });
        const previousConsoleError = console.error;
        const loggedErrors: string[] = [];
        try {
            await harness.waitForComposition();
            await harness.waitForIdle();
            console.error = (...args) => loggedErrors.push(args.map(String).join(" "));
            await harness.type("Read the missing loop probe.");
            await harness.pressKey("enter");
            await harness.waitForScreen("repeated 3 times. Your Session is saved");
            await harness.waitForIdle();
            await harness.type("Send a fresh request.");
            const screen = await harness.waitForScreen("Send a fresh request.");
            assertEquals(screen.includes("Read the missing loop probe.Send a fresh request."), false);
            assertEquals(harness.terminal.getScrollbackText().includes("could not send that message"), false);
            assertEquals(harness.terminal.getScrollbackText().includes("(repeated_tool_result)"), false);
            assertEquals(
                loggedErrors.filter((line) => line.includes("RunawayLoopGuardStoppedError")),
                [],
            );
            await harness.pressKey("enter");
            await harness.waitForScreen("Follow-up received.");
            await harness.waitForIdle();
        } finally {
            console.error = previousConsoleError;
            await harness.dispose();
        }
    });
});

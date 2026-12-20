import { expect, test } from "bun:test";
import { Container, Editor, TuiMainScreen } from "@earendil-works/pi-tui";
import { getEditorTheme, initRunWieldTheme } from "@runwield/terminal-theme";
import { createUiApi } from "./api.ts";
import { SpinnerBlock } from "./blocks.ts";
import { VirtualTerminal } from "./testing/virtual-terminal.ts";
import { installUiApiOverrides } from "./ui-api-overrides.ts";

test("Escape cancels a Plan edit and restores the previous editor text", async () => {
    initRunWieldTheme();
    const terminal = new VirtualTerminal({ columns: 100, rows: 30 });
    const tui = new TuiMainScreen(terminal);
    const container = new Container();
    const messages = new Container();
    const editor = new Editor(tui, getEditorTheme());
    container.addChild(messages);
    container.addChild(editor);
    tui.addChild(container);
    const uiAPI = createUiApi(null, tui, messages, new SpinnerBlock());
    installUiApiOverrides({
        uiAPI,
        tui,
        editor,
        container,
        getProjectRoot: () => "/fixture",
        setActiveModel: () => {},
    });
    tui.start();
    try {
        editor.setText("Unsent request");
        const prompt = uiAPI.promptComposerText?.("Edit Plan", { defaultValue: "First line\nSecond line" });
        expect(editor.getText()).toBe("First line\nSecond line");
        terminal.pressEscape();
        await terminal.flush();
        expect(await prompt).toBeNull();
        expect(editor.getText()).toBe("Unsent request");
    } finally {
        uiAPI.abortActivePrompt();
        tui.stop();
    }
});

import { closeSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { stdout } from "node:process";
import { test } from "node:test";
import { assertEquals, assertStringIncludes, assertThrows } from "../../test-support/assertions.ts";
import { makeTempFile } from "../../test-support/temp-file.ts";
import { createTuiManager } from "./tui-manager.ts";
import { readTerminalStatusReports, withTerminalStatusEnvironment } from "./testing/terminal-status-environment.ts";
import { createTuiCrashGuards } from "./tui-crash-guards.ts";
import { RunWieldTui } from "./tui.ts";
import { VirtualTerminal } from "./testing/virtual-terminal.ts";
import { Text } from "@earendil-works/pi-tui";

function makeManager(TerminalCtor = VirtualTerminal) {
    const events = new EventTarget();
    const signalTarget = new EventTarget();
    const guards = createTuiCrashGuards({
        stop: () => manager.stopTUI(),
        eventTarget: events,
        signalRuntime: {
            addSignalListener: (signal, listener) => signalTarget.addEventListener(signal, listener),
            removeSignalListener: (signal, listener) => signalTarget.removeEventListener(signal, listener),
        },
        os: "linux",
        exit: () => {
            throw new Error("unexpected exit");
        },
    });
    const manager = createTuiManager({
        TerminalCtor,
        TuiCtor: RunWieldTui,
        installCrashGuards: guards.install,
        uninstallCrashGuards: guards.uninstall,
        restoreTitle: () => {}, // Terminal control output is the external boundary.
    });
    return { manager, events, guards };
}

test("stopping a started TUI restores its title and clears its terminal status once", () =>
    withTerminalStatusEnvironment(() => {
        const terminal = new VirtualTerminal();
        const manager = createTuiManager({
            TerminalCtor: VirtualTerminal,
            TuiCtor: RunWieldTui,
            installCrashGuards: () => {},
            uninstallCrashGuards: () => {},
            restoreTitle: () => terminal.write("title restored"),
        });
        manager.stopTUI();
        assertEquals(terminal.writes, "");
        try {
            manager.initTUIWithPair({ terminal, tui: new RunWieldTui(terminal) });
        } finally {
            manager.stopTUI();
        }
        manager.stopTUI();
        assertEquals(terminal.writes.split("title restored").length, 2);
        assertStringIncludes(terminal.writes, "title restored\x1b]7501;state=clear\x1b\\");
        assertEquals(readTerminalStatusReports(terminal.writes), ["\x1b]7501;state=clear\x1b\\"]);
    }));

test("a process TUI writes complete status reports to stdout before shutdown returns", async () => {
    const output = await makeTempFile();
    try {
        await withTerminalStatusEnvironment(() => {
            const { manager } = makeManager();
            const originalFd = stdout.fd;
            const fd = openSync(output, "w");
            Object.defineProperty(stdout, "fd", { value: fd });
            try {
                manager.initTUI();
                manager.getProgramStatus()?.reset();
            } finally {
                try {
                    manager.stopTUI();
                } finally {
                    Object.defineProperty(stdout, "fd", { value: originalFd });
                    closeSync(fd);
                }
            }
            assertEquals(
                readFileSync(output, "utf8"),
                "\x1b]7501;state=idle:app=runwield\x1b\\\x1b]7501;state=clear\x1b\\",
            );
        });
    } finally {
        unlinkSync(output);
    }
});

test("TUI manager keeps one live terminal, restores it on crash, and can restart", async () => {
    const { manager, events, guards } = makeManager();
    assertThrows(() => manager.getTUI(), Error, "TUI not initialized");
    try {
        const tui = manager.initTUI();
        assertEquals(manager.initTUI(), tui);
        const { terminal } = manager.getTUI();
        tui.addChild(new Text("Session remains visible", 0, 0));
        tui.requestRender(true);
        await new Promise((resolve) => setTimeout(resolve, 30));
        await terminal.flush();
        assertEquals(terminal.getScreenText().includes("Session remains visible"), true);
        assertEquals(guards.isInstalled(), true);
        events.dispatchEvent(new Event("error"));
        assertEquals(terminal.stopped, true);
        assertEquals(guards.isInstalled(), false);
        assertThrows(() => manager.getTUI(), Error, "TUI not initialized");
        const restarted = manager.initTUI();
        assertEquals(restarted === tui, false);
        assertEquals(manager.getTUI().terminal.started, true);
        manager.stopTUI();
        manager.stopTUI();
        assertEquals(guards.isInstalled(), false);
    } finally {
        manager.stopTUI();
    }
});

test("TUI manager recovers from a terminal startup failure without publishing a partial TUI", () => {
    let first = true;
    class UnavailableTerminal extends VirtualTerminal {
        start(...args: Parameters<VirtualTerminal["start"]>) {
            if (first) {
                first = false;
                throw new Error("terminal disconnected");
            }
            super.start(...args);
        }
    }
    const { manager, guards } = makeManager(UnavailableTerminal);
    try {
        assertThrows(() => manager.initTUI(), Error, "terminal disconnected");
        assertThrows(() => manager.getTUI(), Error, "TUI not initialized");
        assertEquals(guards.isInstalled(), false);
        manager.initTUI();
        assertEquals(manager.getTUI().terminal.started, true);
        assertEquals(guards.isInstalled(), true);
    } finally {
        manager.stopTUI();
    }
});

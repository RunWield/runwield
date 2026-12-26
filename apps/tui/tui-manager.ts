/**
 * @module apps/tui/tui-manager
 * TUI singleton lifecycle.
 */

import type { BrowserPort } from "@runwield/resources/browser";
import { writeSync } from "node:fs";
import { env, stdout } from "node:process";
import type { TuiStopOptions } from "@earendil-works/pi-tui";
import { getMergedCustomSetting } from "@runwield/pi-ai/settings";
import { createProgramStatusReporter, type ProgramStatusReporter } from "./program-status.ts";

import {
    type FocusReportingTerminal,
    installTerminalFocusState,
    type TerminalFocusStateOwner,
} from "./terminal-focus-state.ts";

interface ManagedTui {
    start?(): void;
    stop?(options?: TuiStopOptions): void;
    requestRender?(force?: boolean): void;
}

type TerminalConstructor<TTerminal extends FocusReportingTerminal> = new () => TTerminal;
type TuiConstructor<TTerminal extends FocusReportingTerminal, TTui extends ManagedTui> = new (
    terminal: TTerminal,
    browser?: BrowserPort,
) => TTui;

interface TuiManagerDeps<TTerminal extends FocusReportingTerminal, TTui extends ManagedTui> {
    TerminalCtor: TerminalConstructor<TTerminal>;
    TuiCtor: TuiConstructor<TTerminal, TTui>;
    installCrashGuards(): void;
    uninstallCrashGuards(): void;
    reportTerminalState?(active: boolean): void;
    restoreTitle?: () => void;
}

interface TuiPair<TTerminal extends FocusReportingTerminal, TTui extends ManagedTui> {
    terminal: TTerminal;
    tui: TTui;
}

/**
 * Restore the terminal window/tab title to its default by writing an empty
 * OSC 0 sequence (`\x1b]0;\x07`). Most terminal emulators interpret this as
 * "reset to default title".
 */
function defaultRestoreTitle(): void {
    try {
        writeSync(1, new TextEncoder().encode("\x1b]0;\x07"));
    } catch {
        // Terminal title restoration is cosmetic — never crash on it.
    }
}

export function createTuiManager<TTerminal extends FocusReportingTerminal, TTui extends ManagedTui>(
    deps: TuiManagerDeps<TTerminal, TTui>,
) {
    const {
        TerminalCtor,
        TuiCtor,
        installCrashGuards,
        uninstallCrashGuards,
        reportTerminalState,
        restoreTitle = defaultRestoreTitle,
    } = deps;
    let tuiInstance: TTui | null = null;
    let terminalInstance: TTerminal | null = null;
    let programStatus: ProgramStatusReporter | null = null;
    let started = false;
    let crashGuardsInstalled = false;
    let focusStateOwner: TerminalFocusStateOwner | null = null;

    function startPair(pair: TuiPair<TTerminal, TTui>, writeStatus: (sequence: string) => void): TTui {
        terminalInstance = pair.terminal;
        tuiInstance = pair.tui;
        try {
            programStatus = createProgramStatusReporter({
                enabled: getMergedCustomSetting("terminalStatus") !== false,
                write: writeStatus,
            });
            reportTerminalState?.(true);
            tuiInstance.start?.();
            focusStateOwner?.activate();
            started = true;
            installCrashGuards();
            crashGuardsInstalled = true;
            return tuiInstance;
        } catch (error) {
            if (crashGuardsInstalled) {
                try {
                    uninstallCrashGuards();
                } catch {
                    // Preserve the original construction/start failure.
                }
            }
            try {
                focusStateOwner?.dispose();
            } catch {
                // Preserve the original construction/start failure.
            }
            try {
                tuiInstance?.stop?.({ preserveScreen: true });
                reportTerminalState?.(false);
            } catch {
                // Preserve the original construction/start failure.
            }
            focusStateOwner = null;
            tuiInstance = null;
            terminalInstance = null;
            programStatus = null;
            started = false;
            crashGuardsInstalled = false;
            throw error;
        }
    }

    function initTUI(browser?: BrowserPort): TTui {
        if (tuiInstance) return tuiInstance;
        const terminal = new TerminalCtor();
        if (!env.WLD_GOLDEN_TUI && !env.WLD_GOLDEN_TUI_CHILD) {
            focusStateOwner = installTerminalFocusState(terminal, () => tuiInstance?.requestRender?.(true), false);
        }
        try {
            const tui = new TuiCtor(terminal, browser);
            // A signal handler can exit as soon as stopTUI returns.
            return startPair({ terminal, tui }, (sequence) => writeSync(stdout.fd, sequence));
        } catch (error) {
            focusStateOwner?.dispose();
            focusStateOwner = null;
            throw error;
        }
    }

    /** Install an explicit Terminal/TUI pair, primarily for deterministic tests. */
    function initTUIWithPair(pair: TuiPair<TTerminal, TTui>): TTui {
        if (tuiInstance) return tuiInstance;
        return startPair(pair, (sequence) => pair.terminal.write(sequence));
    }

    function getTUI(): TuiPair<TTerminal, TTui> {
        if (!tuiInstance || !terminalInstance) {
            throw new Error("TUI not initialized. Call initTUI() first.");
        }
        return { tui: tuiInstance, terminal: terminalInstance };
    }

    function getProgramStatus() {
        return programStatus;
    }

    function stopTUI(): void {
        if (crashGuardsInstalled) {
            try {
                uninstallCrashGuards();
            } catch {
                // Crash guard cleanup must not prevent terminal restoration.
            } finally {
                crashGuardsInstalled = false;
            }
        }
        const tui = tuiInstance;
        const focusState = focusStateOwner;
        const status = programStatus;
        tuiInstance = null;
        terminalInstance = null;
        focusStateOwner = null;
        programStatus = null;
        const wasStarted = started;
        started = false;
        try {
            focusState?.dispose();
        } catch {
            // Focus reporting cleanup is best effort.
        }
        if (tui && wasStarted) {
            try {
                // Restore the shell without copying the fullscreen input into its history.
                tui.stop?.({ preserveScreen: true });
                reportTerminalState?.(false);
            } finally {
                try {
                    restoreTitle();
                } catch {
                    // Terminal title restoration is best effort.
                }
                status?.clear();
            }
        }
    }

    return { initTUI, initTUIWithPair, getTUI, getProgramStatus, stopTUI };
}

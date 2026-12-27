import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { env } from "node:process";

/** Append a debug entry when a path is set. Logging errors never interrupt a Session. */
export function appendDebugLog(debugLogPath: string | undefined, text: string) {
    if (!debugLogPath) return;
    try {
        mkdirSync(dirname(debugLogPath), { recursive: true });
        writeFileSync(debugLogPath, text.endsWith("\n") ? text : `${text}\n`, { flag: "a" });
    } catch (_e) {
        // Debug logging must never affect agent execution.
    }
}

/** Check whether the host enabled Session debug logging. */
export function shouldWriteDebugLog(debugLogPath: string | undefined): boolean {
    return Boolean(debugLogPath) || env.DEBUG === "1";
}

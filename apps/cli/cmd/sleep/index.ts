import { captureForegroundProcess } from "@runwield/resources/process";
import { getCwd } from "../../../../src/constants.ts";
import { mkdir as fsMkdir, readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
/**
 * @module cmd/sleep
 * Sleep command: back up and conservatively optimize project memory.
 */

import { parseArgs } from "../../../../src/shared/cli-args.ts";
import { dirname, join, resolve } from "node:path";
import { agentRegistry } from "@runwield/agents";
import { RUNWIELD_ROOT } from "../../../../runtime-root.ts";
import { remotePersonalResourcesActive } from "../../../../src/shared/remote/personal-resources.ts";
import { resolveMemoryCollection } from "@runwield/project-runtime/memory-collection";
import { requireRuntimeBinary } from "@runwield/resources/runtime-binaries";
import { printCommandHelp } from "../help/index.ts";
import { COMMAND_NAMES } from "../registry.ts";
import type { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";

const SLEEP_PROMPT_PATH = join(RUNWIELD_ROOT, "apps", "cli", "cmd", "sleep", "prompt.md");

interface MnemotecaCommandResult {
    success: boolean;
    code: number;
    stdout: Uint8Array;
    stderr: Uint8Array;
}

export interface MnemotecaPort {
    ensureAvailable(): Promise<void>;
    run(args: string[]): Promise<MnemotecaCommandResult>;
}

export interface InteractiveSessionPort {
    startInteractiveSession(
        initialRequest: string | null,
        options: { initialAgentName?: string },
    ): Promise<import("../../../tui/api.ts").UiAPI | void>;
}

export interface SleepCommandOptions {
    uiAPI?: Pick<import("../../../tui/api.ts").UiAPI, "appendSystemMessage">;
    sessionId?: string;
    sessionRuntime?: SessionRuntime;
    mnemotecaPort: MnemotecaPort;
    sessionPort: InteractiveSessionPort;
}

export const SYSTEM_SLEEP_MNEMOTECA_PORT: MnemotecaPort = {
    ensureAvailable: () => requireRuntimeBinary("mnemoteca"),
    run: (args) => captureForegroundProcess("mnemoteca", { args, cwd: getCwd() }),
};

/**
 * Export one Mnemoteca collection to an explicit recovery path and verify the file exists.
 */
export async function exportMnemotecaCollection(
    collectionName: string,
    outputPath: string,
    port: Pick<MnemotecaPort, "run">,
): Promise<void> {
    await fsMkdir(dirname(outputPath), { recursive: true });
    const result = await port.run(["export", "--name", collectionName, "--no-embeddings", "--output", outputPath]);
    if (!result.success) {
        const stderr = new TextDecoder().decode(result.stderr).trim();
        throw new Error(stderr || `mnemoteca export failed with exit code ${result.code}`);
    }

    let outputInfo;
    try {
        outputInfo = await fsStat(outputPath);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Mnemoteca reported success but did not create the backup: ${message}`);
    }
    if (!outputInfo.isFile()) {
        throw new Error(`Mnemoteca backup output is not a file: ${outputPath}`);
    }
}

/**
 * Handle `sleep` command.
 */
export async function runSleepCommand(argv: string[], options: SleepCommandOptions): Promise<void> {
    const parsed = parseArgs(argv, {
        boolean: ["help"],
        alias: { h: "help" },
        stopEarly: true,
    });

    if (parsed.help) {
        printCommandHelp(COMMAND_NAMES.SLEEP);
        return;
    }

    if (remotePersonalResourcesActive()) {
        const message = "[RunWield] /sleep is not available in remote Sessions yet.";
        if (options.uiAPI) options.uiAPI.appendSystemMessage(message);
        else console.log(message);
        return;
    }

    if (!options.uiAPI) {
        await options.sessionPort.startInteractiveSession("/sleep", {
            initialAgentName: agentRegistry.ids.primary.ENGINEER,
        });
        return;
    }

    const sessionRuntime = options.sessionRuntime;
    const runtimeSessionId = options.sessionId;
    if (!sessionRuntime || !runtimeSessionId) {
        throw new Error("Sleep mode requires an active runtime session.");
    }
    let snapshot = sessionRuntime.getSessionSnapshot(runtimeSessionId);
    if (!snapshot) throw new Error("Sleep mode requires an active runtime session.");
    if (!snapshot.sessionManagerId) {
        snapshot = await sessionRuntime.materializePromptReadySession(runtimeSessionId);
    }

    const sleepPrompt = await fsReadFile(SLEEP_PROMPT_PATH, "utf8");
    const mnemoteca = options.mnemotecaPort;
    await mnemoteca.ensureAvailable();

    const cwd = snapshot.cwd;
    const collectionName = await resolveMemoryCollection({ cwd });
    const artifactDir = resolve(sessionRuntime.getSessionMemoryBackupDir(runtimeSessionId));
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backupPath = join(artifactDir, `${collectionName}.sleep-backup-${timestamp}-${crypto.randomUUID()}.jsonl`);

    await exportMnemotecaCollection(collectionName, backupPath, mnemoteca);
    options.uiAPI.appendSystemMessage(`[RunWield] Memory backup created before sleep mode: ${backupPath}`);

    await sessionRuntime.switchAgent(runtimeSessionId, { agentName: agentRegistry.ids.primary.ENGINEER });

    const runContext = [
        sleepPrompt,
        "",
        "## Run-specific artifact context",
        "",
        `- Memory collection: ${collectionName}. Use --name ${JSON.stringify(
            collectionName,
        )} for every mnemoteca command.`,
        `- Immutable pre-maintenance backup: ${backupPath}`,
        `- Session artifact directory: ${artifactDir}`,
        "- Do not modify or overwrite the pre-maintenance backup.",
        "- Keep the deletion manifest, post-maintenance export, and reports in the session artifact directory.",
    ].join("\n");

    await sessionRuntime.promptSession(runtimeSessionId, {
        initialRequest: runContext,
    });
}

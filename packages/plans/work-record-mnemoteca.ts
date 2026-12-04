import { captureForegroundProcess } from "@runwield/resources/process";

/** Captured output from one Mnemoteca command. */
export interface MnemotecaCommandResult {
    success: boolean;
    code: number;
    stdout: Uint8Array;
    stderr: Uint8Array;
}

/** Execution checkout and optional owner-specific database for one command. */
export interface WorkRecordMnemotecaCommandOptions {
    cwd: string;
    env?: Record<string, string>;
}

/** External process boundary for the Work Record index. */
export interface WorkRecordMnemotecaPort {
    /** Run one Mnemoteca CLI command with the supplied owner environment. */
    run(args: string[], options: WorkRecordMnemotecaCommandOptions): Promise<MnemotecaCommandResult>;
}

/** Execute Mnemoteca through the host process runner. */
export const SYSTEM_WORK_RECORD_MNEMOTECA_PORT: WorkRecordMnemotecaPort = {
    run: (args, { cwd, env }) => captureForegroundProcess("mnemoteca", { args, cwd, env }),
};

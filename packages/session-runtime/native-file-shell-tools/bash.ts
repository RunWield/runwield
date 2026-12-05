import { platform } from "node:process";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import {
    checkBashCommand,
    describeBashAllowedCommands,
    type BashAllowedCommands,
} from "@runwield/parsing/bash-command-policy";
import { findWindowsBashPath } from "@runwield/resources/windows-bash";

export interface BashShellOptions {
    shellPath?: string;
    commandPrefix?: string;
}

/** Preserve Pi's shell execution contract and reject restricted commands before execution. */
export function createRunWieldBashToolDefinition(
    cwd: string,
    allowedCommands?: BashAllowedCommands,
    shellOptions?: BashShellOptions,
) {
    const shellPath = shellOptions?.shellPath || (platform === "win32" ? findWindowsBashPath() : undefined);
    const base = createBashToolDefinition(cwd, { ...shellOptions, shellPath });
    if (allowedCommands === undefined) return base;
    return {
        ...base,
        description: `${base.description}\n${describeBashAllowedCommands(allowedCommands)}`,
        promptSnippet: `${base.promptSnippet || base.description} ${describeBashAllowedCommands(allowedCommands)}`,
        execute: async (...args: Parameters<typeof base.execute>) => {
            checkBashCommand(args[1].command, allowedCommands);
            return await base.execute(...args);
        },
    };
}

import {
    getCustomSetting,
    getExactProjectCustomSetting,
    setExactProjectCustomSetting,
    updateCustomSetting,
} from "@runwield/pi-ai/settings";
import { processOutput, spawnForegroundShell } from "@runwield/resources/process";
import {
    captureValidationSettingsWrite,
    recordValidationSettingsWrite,
} from "@runwield/project-runtime/worktree-project-context";
import type { ValidationLocalCIResult } from "./host-contract.ts";
import { classifyValidationOperationalError } from "./validation-operational-errors.ts";
import { openValidationLog, formatValidationOutput, VALIDATION_OUTPUT_LIMIT_BYTES } from "./validation-log.ts";

export type ValidationCommandSettingsPolicy = "ordinary-project" | "exact-project";

/** Resolve the command, seeding a missing exact checkout setting from the project preference. */
async function resolveValidationCommand(
    projectRoot: string,
    settingsPolicy: ValidationCommandSettingsPolicy = "ordinary-project",
): Promise<string> {
    const existingCommand =
        settingsPolicy === "exact-project"
            ? getExactProjectCustomSetting("verification_command", projectRoot)
            : getCustomSetting("verification_command", "project", projectRoot);
    if (typeof existingCommand === "string" && existingCommand.trim()) {
        return existingCommand;
    }

    // Init and ordinary settings writes belong to the primary checkout. A fresh
    // execution worktree may predate that write (or the settings are uncommitted).
    // Seed only the command, keeping checkout-local repairs authoritative.
    if (settingsPolicy === "exact-project") {
        const projectCommand = getCustomSetting("verification_command", "project", projectRoot);
        if (typeof projectCommand === "string" && projectCommand.trim()) {
            const settingsWrite = await captureValidationSettingsWrite(projectRoot);
            setExactProjectCustomSetting("verification_command", projectCommand, projectRoot);
            await recordValidationSettingsWrite(settingsWrite, projectCommand);
            return projectCommand;
        }
    }
    return "";
}

/** Save a user answer as a project preference and, when required, in the execution checkout. */
async function saveValidationCommand(
    projectRoot: string,
    command: string,
    settingsPolicy: ValidationCommandSettingsPolicy = "ordinary-project",
): Promise<void> {
    const newCommand = command.trim();
    const settingsWrite = await captureValidationSettingsWrite(projectRoot);
    // Save it in both places so repair/resume retains it and the repair Agent can
    // inspect or correct the exact command that failed in its own checkout.
    await updateCustomSetting({ kind: "set", key: "verification_command", value: newCommand }, "project", projectRoot);
    if (settingsPolicy === "exact-project") {
        setExactProjectCustomSetting("verification_command", newCommand, projectRoot);
    }
    await recordValidationSettingsWrite(settingsWrite, newCommand);
}

export type ValidationCommandResult = ValidationLocalCIResult | { kind: "command_missing" };

export interface ValidationCommandOptions {
    cwd: string;
    settingsPolicy?: ValidationCommandSettingsPolicy;
    signal?: AbortSignal;
    /** Observe the selected command before it starts; this does not replace execution. */
    onCommandStart?: (command: string) => void | Promise<void>;
}

/** Run configured validation without a Session, prompt, or runtime events. */
async function runValidationCommand({
    cwd,
    settingsPolicy = "ordinary-project",
    signal,
    onCommandStart,
}: ValidationCommandOptions): Promise<ValidationCommandResult> {
    if (!cwd) throw new Error("runValidationCommand: cwd is required");
    const command = await resolveValidationCommand(cwd, settingsPolicy);
    if (signal?.aborted) return { kind: "canceled", output: "Validation canceled." };
    if (!command) return { kind: "command_missing" };

    await onCommandStart?.(command);
    if (signal?.aborted) return { kind: "canceled", output: "Validation canceled." };
    try {
        // The foreground-process module owns the wrapper shell's process group,
        // so cancellation terminates the whole CI tree and settles its pipes.
        const shell = spawnForegroundShell({ command, cwd, signal });
        // Open only after spawning succeeds: a process-start failure has no log.
        const log = await openValidationLog(cwd);
        const [outcome, captured] = await Promise.all([
            shell.done,
            processOutput.capture(shell.stdout, shell.stderr, {
                // Reserve one byte for the separator before the notices.
                tailBytes: VALIDATION_OUTPUT_LIMIT_BYTES - 1,
                sink: log.append,
            }),
        ]).finally(() => log.close());
        const canceled = outcome.terminatedBy !== null;
        const output = `${canceled ? "Validation canceled.\n" : ""}${formatValidationOutput(captured, log)}`;
        if (canceled) return { kind: "canceled", output };
        return { kind: "completed", exitCode: outcome.exitCode ?? 1, output };
    } catch (error) {
        const canceled = signal?.aborted;
        const reason = error instanceof Error ? error.message : String(error);
        const output = canceled ? "Validation canceled." : `Failed to spawn validation process: ${reason}`;
        if (canceled) return { kind: "canceled", output };
        return {
            kind: "operational_failure",
            output,
            failure: classifyValidationOperationalError({
                source: "local_process",
                kind: "process_start_failed",
                operation: "local_ci",
                message: output,
            }),
        };
    }
}

/** Resolve and save a checkout's validation command, or run it without a Session. */
export const workflowValidationCommand = {
    /** Read the selected settings and seed missing exact checkout settings when needed. */
    resolve: resolveValidationCommand,
    /** Save a validation command and track the checkout settings write for publication. */
    save: saveValidationCommand,
    /** Run the selected command with cancellation, complete logs and a bounded output tail. */
    run: runValidationCommand,
} as const;

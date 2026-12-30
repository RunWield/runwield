import {
    getCustomSetting,
    getExactProjectCustomSetting,
    setExactProjectCustomSetting,
    updateCustomSetting,
} from "@runwield/pi-ai/settings";
import { processOutput, spawnForegroundShell } from "@runwield/resources/process";
import { projects } from "@runwield/projects";
import type { ValidationCheck, ValidationLocalCIOptions, ValidationLocalCIResult } from "./host-contract.ts";
import { workflowExecutionPreferences } from "./execution-preferences.ts";
import { selectAffectedTests } from "./affected-tests.ts";
import { validationRecovery } from "./validation-recovery.ts";
import { openValidationLog, formatValidationOutput, VALIDATION_OUTPUT_LIMIT_BYTES } from "./validation-log.ts";

export type ValidationCommandSettingsPolicy = "ordinary-project" | "exact-project";

/** Resolve the command with the Project preference as a fallback. */
function resolveValidationCommand(
    projectRoot: string,
    settingsPolicy: ValidationCommandSettingsPolicy = "ordinary-project",
    key = "verification_command",
): string {
    const existingCommand =
        settingsPolicy === "exact-project"
            ? getExactProjectCustomSetting(key, projectRoot)
            : getCustomSetting(key, "project", projectRoot);
    if (typeof existingCommand === "string" && existingCommand.trim()) {
        return existingCommand;
    }

    // Init and ordinary settings writes belong to the primary checkout. A fresh
    // execution worktree may predate that write (or the settings are uncommitted).
    // Seed only the command, keeping checkout-local repairs authoritative.
    if (settingsPolicy === "exact-project") {
        const projectCommand = getCustomSetting(key, "project", projects.primaryRoot(projectRoot));
        if (typeof projectCommand === "string" && projectCommand.trim()) {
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
    // Save it in both places so repair/resume retains it and the repair Agent can
    // inspect or correct the exact command that failed in its own checkout.
    await updateCustomSetting(
        { kind: "set", key: "verification_command", value: newCommand },
        "project",
        projects.primaryRoot(projectRoot),
    );
    if (settingsPolicy === "exact-project") {
        setExactProjectCustomSetting("verification_command", newCommand, projectRoot);
    }
}

export type ValidationCommandResult = ValidationLocalCIResult | { kind: "command_missing" };

export interface ValidationCommandOptions extends Pick<
    ValidationLocalCIOptions,
    "cwd" | "affectedSince" | "scenarioTests" | "onCommandStart"
> {
    settingsPolicy?: ValidationCommandSettingsPolicy;
    signal?: AbortSignal;
}

/** Run configured validation without a Session, prompt, or runtime events. */
async function runValidationCommand({
    cwd,
    settingsPolicy = "ordinary-project",
    signal,
    onCommandStart,
    affectedSince,
    scenarioTests,
}: ValidationCommandOptions): Promise<ValidationCommandResult> {
    if (!cwd) throw new Error("runValidationCommand: cwd is required");
    if (signal?.aborted) return { kind: "canceled", output: "Validation canceled." };
    const { mechanicalValidation } = workflowExecutionPreferences.read(projects.primaryRoot(cwd));
    if (mechanicalValidation === "off") return { kind: "skipped" };
    let command = resolveValidationCommand(cwd, settingsPolicy);
    if (!command) return { kind: "command_missing" };

    let check: ValidationCheck = { coverage: "full" };
    if (mechanicalValidation === "auto" && affectedSince) {
        const selection = await selectAffectedTests({
            cwd,
            base: affectedSince,
            template: resolveValidationCommand(cwd, settingsPolicy, "affected_tests_command"),
            scenarioTests,
            signal,
        });
        if (selection.kind === "canceled") return { kind: "canceled", output: "Validation canceled." };
        if (selection.kind === "selected") {
            command = selection.command;
            check = { coverage: "affected", tests: selection.tests };
        } else {
            check = { coverage: "full", fallbackReason: selection.reason };
        }
    }
    if (signal?.aborted) return { kind: "canceled", output: "Validation canceled." };
    await onCommandStart?.(command, check);
    if (signal?.aborted) return { kind: "canceled", output: "Validation canceled." };
    try {
        // The foreground-process module owns the wrapper shell's process group,
        // so cancellation terminates the whole CI tree and settles its pipes.
        const runStartedAt = Date.now();
        const shell = spawnForegroundShell({ command, cwd, signal });
        // Open only after spawning succeeds: a process-start failure has no log.
        const log = await openValidationLog(cwd);
        await log.append(new TextEncoder().encode(`$ ${command}\n`));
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
        return {
            kind: "completed",
            check,
            exitCode: outcome.exitCode ?? 1,
            output,
            logPath: log.failureReason ? undefined : log.path,
            runStartedAt,
        };
    } catch (error) {
        const canceled = signal?.aborted;
        const reason = error instanceof Error ? error.message : String(error);
        const output = canceled ? "Validation canceled." : `Failed to spawn validation process: ${reason}`;
        if (canceled) return { kind: "canceled", output };
        return {
            kind: "operational_failure",
            output,
            failure: validationRecovery.classify({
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
    /** Read the selected checkout and Project settings. */
    resolve: resolveValidationCommand,
    /** Read the report path only from the checkout that produced the reports. */
    resultsPath(cwd: string): string | undefined {
        const path = getExactProjectCustomSetting("test_results_path", cwd);
        return typeof path === "string" ? path.trim() || undefined : undefined;
    },
    /** Save a validation command for the Project. */
    save: saveValidationCommand,
    /** Run the selected command with cancellation, complete logs and a bounded output tail. */
    run: runValidationCommand,
} as const;

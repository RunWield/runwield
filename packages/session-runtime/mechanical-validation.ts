import type {
    ValidationLocalCIOptions,
    ValidationLocalCIPort,
    ValidationLocalCIResult,
} from "@runwield/workflow/host-contract";
import { buildValidationUserMessage } from "@runwield/workflow/decisions";
import { validationRecovery } from "@runwield/workflow/validation-recovery";
import {
    workflowValidationCommand,
    type ValidationCommandOptions,
    type ValidationCommandSettingsPolicy,
} from "@runwield/workflow/validation-command";
import { normalizeToolResult } from "@runwield/pi-ai/turn";
import type { HostedSession } from "./hosted-session.ts";
import { emitHostedSessionRuntimeEvent, emitSystemStatus } from "./event-publication.ts";
import { requestHostedSessionInteraction } from "./interaction-broker.ts";
import { describeRuntimeTool, RuntimeEventTypes } from "./events.ts";
import { RuntimeInteractionTypes } from "./interactions.ts";

export interface LocalCIOptions extends ValidationLocalCIOptions {
    hostedSession: HostedSession;
    settingsPolicy?: ValidationCommandSettingsPolicy;
}

export type LocalCIPort = ValidationLocalCIPort<LocalCIOptions>;

async function askForValidationCommand(
    hostedSession: HostedSession,
    projectRoot: string,
    settingsPolicy: ValidationCommandSettingsPolicy,
): Promise<string> {
    emitSystemStatus(hostedSession, buildValidationUserMessage({ kind: "validation_command_missing" }));
    const response = await requestHostedSessionInteraction(
        hostedSession,
        {
            type: RuntimeInteractionTypes.TEXT,
            prompt: buildValidationUserMessage({ kind: "validation_command_prompt" }),
            allowEmpty: false,
        },
        undefined,
        hostedSession.getManagedOperationCapability?.() || null,
    );
    const userInput = response.outcome === "text" ? String(response.value || "") : "";

    if (!userInput) {
        return "";
    }

    const newCommand = userInput.trim();
    await workflowValidationCommand.save(projectRoot, newCommand, settingsPolicy);

    emitSystemStatus(
        hostedSession,
        buildValidationUserMessage({ kind: "validation_command_saved", command: newCommand }),
    );
    return newCommand;
}

async function runLocalCI({
    hostedSession,
    cwd,
    afterCommandSaved,
    affectedSince,
    scenarioTests,
    onCommandStart,
    settingsPolicy = "ordinary-project",
}: LocalCIOptions): Promise<ValidationLocalCIResult> {
    if (!cwd) throw new Error("runLocalCI: cwd is required");
    if (!hostedSession) throw new Error("runLocalCI: hostedSession is required");
    const toolCallId = `validation-ci-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const interactionId = `validation-ci:${toolCallId}`;
    const abortController = new AbortController();
    hostedSession.addActiveInteraction(interactionId, { abortController });
    try {
        let runtimeTool: ReturnType<typeof describeRuntimeTool> | undefined;
        let startTime = 0;
        const commandOptions: ValidationCommandOptions = {
            cwd,
            settingsPolicy,
            affectedSince,
            scenarioTests,
            signal: abortController.signal,
            async onCommandStart(command, check) {
                if (onCommandStart) await onCommandStart(command, check);
                else emitSystemStatus(hostedSession, buildValidationUserMessage({ kind: "ci_running", check }));
                runtimeTool = describeRuntimeTool("bash", { command });
                emitHostedSessionRuntimeEvent(hostedSession, {
                    type: RuntimeEventTypes.TOOL_START,
                    toolCallId,
                    ...runtimeTool,
                    args: { command },
                });
                startTime = Date.now();
            },
        };
        let result = await workflowValidationCommand.run(commandOptions);
        if (result.kind === "command_missing") {
            const command = await askForValidationCommand(hostedSession, cwd, settingsPolicy);
            if (abortController.signal.aborted) return { kind: "canceled", output: "Validation canceled." };
            if (command) {
                await afterCommandSaved?.();
                result = await workflowValidationCommand.run(commandOptions);
            }
        }
        if (result.kind === "command_missing") {
            const output =
                "RunWield could not auto-detect a build or test command for this repository. Set a validation command and retry.";
            return {
                kind: "operational_failure",
                output,
                failure: validationRecovery.classify({
                    source: "local_process",
                    kind: "command_missing",
                    operation: "local_ci",
                    message: output,
                }),
            };
        }
        if (runtimeTool && result.kind !== "skipped") {
            const output =
                result.kind === "operational_failure" ||
                (result.kind === "canceled" && result.output === "Validation canceled.")
                    ? `${result.output}\n`
                    : result.output.trim()
                      ? result.output
                      : "(no output)\n";
            emitHostedSessionRuntimeEvent(hostedSession, {
                type: RuntimeEventTypes.TOOL_END,
                toolCallId,
                ...runtimeTool,
                ...normalizeToolResult(output),
                isError: result.kind !== "completed" || result.exitCode !== 0,
                durationMs: Date.now() - startTime,
            });
        }
        return result;
    } finally {
        // Covers command setup as well as the process tree and output streams.
        // Reached only after the process tree and both streams have settled, so
        // Escape cannot unregister the interaction while a descendant still runs.
        hostedSession.removeActiveInteraction(interactionId);
    }
}

/** Run native Mechanical Validation with Session prompts, tool events and cancellation. */
export const sessionMechanicalValidation: LocalCIPort = { run: runLocalCI };

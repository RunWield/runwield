/**
 * @module apps/tui/slash-dispatch
 * Routes built-in slash commands, prompt templates, and skill macros.
 */

import { workflowMetrics, type SlashCommandOutcome } from "@runwield/workflow/metrics";
import { projects } from "@runwield/projects";
import { isProjectInitComplete } from "../cli/cmd/init/init-completion.ts";
import type { EditorAPI, TuiAPI, UiAPI } from "./api.ts";
import type { ImageAttachment } from "@runwield/session-runtime/events";
import type { InteractiveSessionRuntime as SessionRuntime } from "@runwield/session-runtime/services";
import type { GenerationGuard } from "./generation-guard.ts";
import { setTerminalTitleForName } from "./terminal-title.ts";
import { notifyRunWieldEventQuietly } from "./system-notifications.ts";

const IMMEDIATE_BUILTIN_SLASH_COMMANDS_WHILE_STREAMING = new Set([
    "context",
    "copy",
    "exit",
    "export",
    "help",
    "name",
    "plan-review",
    "quit",
    "session",
    "share",
    "version",
]);

interface NotificationOptions {
    sessionName?: string;
    agentName?: string;
}

type NotificationEventName = "agentStopped" | "planWritten" | "userInterview" | "compactionFinished";

export interface SlashContext {
    userRequest: string;
    savedImages: ImageAttachment[];
    sessionId: string;
    sessionRuntime: SessionRuntime;
    uiAPI: UiAPI;
    editor: EditorAPI;
    tui: TuiAPI;
    sessionStartedAt: string;
    originalHandleInput(data: string): void;
    replaceRuntimeSession?(nextSessionId: string): void;
    notifyRunWieldEvent?(eventName: string, options?: NotificationOptions): Promise<void> | void;
    dispatchExpandedUserRequest?(text: string, images: ImageAttachment[]): Promise<void>;
    beginOnboarding?(): Promise<void>;
    generationGuard: GenerationGuard;
}

type CommandRegistry = typeof import("../cli/cmd/registry.ts").commandRegistry;

function isNotificationEventName(eventName: string): eventName is NotificationEventName {
    return (
        eventName === "agentStopped" ||
        eventName === "planWritten" ||
        eventName === "userInterview" ||
        eventName === "compactionFinished"
    );
}

export function isImmediateBuiltinSlashCommandWhileStreaming(userRequest: string): boolean {
    if (!userRequest.startsWith("/")) return false;
    const [rawCommand] = userRequest.slice(1).split(" ");
    return IMMEDIATE_BUILTIN_SLASH_COMMANDS_WHILE_STREAMING.has(rawCommand.trim());
}

function maybeUpdateTitleForSlashCommand(runtime: SessionRuntime, sessionId: string): void {
    const snapshot = runtime.getSessionSnapshot(sessionId);
    if (snapshot && !snapshot.name) setTerminalTitleForName(undefined);
}

function isSessionProjectInitialized(runtime: SessionRuntime, sessionId: string): Promise<boolean> {
    const snapshot = runtime.getSessionSnapshot(sessionId);
    if (!snapshot) throw new Error("Active runtime session is missing.");
    const { cwd, managed } = snapshot;
    if (managed?.projectId) return isProjectInitComplete(managed.projectId, projects.primaryRoot(cwd));
    const { id, root } = projects.identify(cwd);
    return isProjectInitComplete(id, root);
}

export async function handleSlashCommand(ctx: SlashContext): Promise<boolean> {
    const { userRequest } = ctx;
    if (!userRequest.startsWith("/")) return false;

    const [rawCommand, ...args] = userRequest.slice(1).split(" ");
    const command = rawCommand.trim();
    const thisGen = ctx.generationGuard.bump();
    const registryModule = await import("../cli/cmd/registry.ts");
    const builtinCommand = registryModule.getSlashCommandDefinition(command);

    if (builtinCommand?.name === "init" && (await isSessionProjectInitialized(ctx.sessionRuntime, ctx.sessionId))) {
        await recordRejectedBuiltin(ctx, "init", "unavailable");
        ctx.uiAPI.appendSystemMessage(
            "The /init command is unavailable because RunWield is already initialized for this project.",
        );
        return true;
    }

    if (builtinCommand) {
        maybeUpdateTitleForSlashCommand(ctx.sessionRuntime, ctx.sessionId);
        await dispatchBuiltin(
            ctx,
            builtinCommand.name,
            args,
            registryModule.commandRegistry,
            thisGen,
            command === builtinCommand.name ? undefined : command,
        );
        return true;
    }

    if (registryModule.getCommandDefinition(command)) {
        await recordRejectedBuiltin(ctx, command, "unavailable");
        ctx.uiAPI.appendSystemMessage(`Command /${command} is not available in this surface.`);
        return true;
    }

    const skillName = command.startsWith("skill:") ? command.slice(6) : null;
    const named =
        skillName === null
            ? (await ctx.sessionRuntime.listSessionPromptTemplates(ctx.sessionId)).some(({ name }) => name === command)
            : (await ctx.sessionRuntime.listSessionSkills(ctx.sessionId)).some(
                  ({ name, directoryName }) => name === skillName || directoryName === skillName,
              );
    if (named && ctx.generationGuard.isCurrent(thisGen)) {
        maybeUpdateTitleForSlashCommand(ctx.sessionRuntime, ctx.sessionId);
        if (!ctx.dispatchExpandedUserRequest)
            throw new Error("Expanded commands require the runtime submission surface.");
        await ctx.dispatchExpandedUserRequest(ctx.userRequest, ctx.savedImages);
        return true;
    }
    if (!ctx.generationGuard.isCurrent(thisGen)) return true;

    await recordRejectedBuiltin(ctx);
    ctx.uiAPI.appendSystemMessage(`Unknown command: /${command}`);
    return true;
}

async function recordRejectedBuiltin(
    ctx: SlashContext,
    command = "unknown",
    reason = "unknown_command",
): Promise<void> {
    const root = ctx.sessionRuntime.getSessionSnapshot(ctx.sessionId)?.cwd;
    if (!root) return;
    const tracker = workflowMetrics.commands.track({
        command,
        kind: "builtin",
        surface: "tui",
        projectRoot: root,
        sessionId: ctx.sessionId,
    });
    await tracker.recordStart();
    await tracker.recordFinish({ outcome: "rejected", errorReason: reason });
}

async function dispatchBuiltin(
    ctx: SlashContext,
    command: string,
    args: string[],
    commandRegistry: CommandRegistry,
    thisGen: number,
    alias?: string,
): Promise<void> {
    const projectRoot = ctx.sessionRuntime.getSessionSnapshot?.(ctx.sessionId)?.cwd;
    const tracker = projectRoot
        ? workflowMetrics.commands.track({
              command,
              alias,
              kind: "builtin",
              surface: "tui",
              projectRoot,
              sessionId: ctx.sessionId,
          })
        : null;
    const picker = (command === "agent" || command === "model") && args.length === 0;
    await tracker?.recordStart(picker ? "opened" : "start");
    if (!picker) await tracker?.recordDispatched();
    const commandUiAPI: SlashContext["uiAPI"] = picker
        ? {
              ...ctx.uiAPI,
              async promptSelect(...selectionArgs) {
                  const selection = await ctx.uiAPI.promptSelect(...selectionArgs);
                  if (selection) await tracker?.recordDispatched();
                  return selection;
              },
          }
        : ctx.uiAPI;
    let outcome: SlashCommandOutcome = "succeeded";
    let errorReason: string | null = null;
    try {
        const notifyRunWieldEvent =
            ctx.notifyRunWieldEvent ||
            ((eventName: string, options?: NotificationOptions) => {
                if (!isNotificationEventName(eventName)) return;
                return notifyRunWieldEventQuietly(eventName, options);
            });
        const result = await commandRegistry[command].execute(args, {
            uiAPI: commandUiAPI,
            editor: ctx.editor,
            sessionId: ctx.sessionId,
            sessionRuntime: ctx.sessionRuntime,
            sessionStartedAt: ctx.sessionStartedAt,
            commandInvocationId: tracker?.invocationId,
            tui: ctx.tui,
            originalHandleInput: ctx.originalHandleInput,
            replaceRuntimeSession: ctx.replaceRuntimeSession,
            notifyRunWieldEvent,
            beginOnboarding: ctx.beginOnboarding,
            slashSurface: "tui",
        });
        if (result === "failed" || result === "canceled" || result === "rejected") outcome = result;
    } catch (error) {
        outcome = "failed";
        errorReason = error instanceof Error ? error.message : String(error);
        if (ctx.generationGuard.isCurrent(thisGen)) {
            ctx.uiAPI.appendSystemMessage(`Error: ${errorReason}`);
        }
    } finally {
        await tracker?.recordFinish({
            outcome,
            errorReason: outcome === "failed" ? "failed" : outcome === "rejected" ? "rejected" : null,
        });
    }
}

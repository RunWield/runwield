import type { AcpServerConnection, AcpTransport } from "@runwield/acp";
import { connectAcpServer, WorkspaceCodeReviewConnection, WorkspacePlanConnection, WorkspaceProjectConnection, WorkspaceSessionConnection, WorkspaceWorkflowConnection } from "@runwield/acp";
import { createInteractiveSessionRuntime, type InteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { getCommandDefinition, getSlashCommandDefinition, getSlashCommandDefinitions } from "../registry.ts";
import { ProjectChoiceRequiredError } from "@runwield/projects";
import { VERSION } from "@runwield/resources/version";
import { startBrowserQuestionServer } from "../../session-interactions/browser-question.ts";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import type { LocalFileSessionStore as FileSessionStore } from "@runwield/session-runtime/persistence";
import { requestLocalReviewInteraction } from "../../session-interactions/local-review-interactions.ts";
import { getSelectedDefaultModelAvailability } from "@runwield/pi-ai/model-readiness";
import { applyUserModelSelection, listUserModelOptions } from "@runwield/session-runtime/user-selection";
import { createAcpCommandHost } from "./commands.ts";
import { executeSessionCommand, supportedSessionCommands, parseSessionCommand } from "./workspace-commands.ts";
import { projects as savedProjects } from "@runwield/projects";
import { readSessionName } from "@runwield/owner-coordination/session-continuation";
import { resolve } from "node:path";

interface LocalAcpServerOptions {
    diagnostic?: (message: string) => void | Promise<void>;
}

async function closeLocalResources(runtime: InteractiveSessionRuntime, store: FileSessionStore): Promise<void> {
    try {
        await runtime.closeAllSessionsWhenIdle();
    } finally {
        store.close();
    }
}

/** Start ACP with the CLI's local Session Runtime, commands, and Session store. */
export function startRunWieldAcpServer(
    transport: AcpTransport,
    options: LocalAcpServerOptions = {},
): AcpServerConnection {
    const sessionStore = openLocalFileSessionStore();
    let runtime: InteractiveSessionRuntime;
    try {
        runtime = createInteractiveSessionRuntime({ sessionStore, ownerProcessKind: "acp" });
    } catch (error) {
        sessionStore.close();
        throw error;
    }

    let connection: AcpServerConnection;
    try {
        const projects = new WorkspaceProjectConnection();
        const sessions = new WorkspaceSessionConnection(projects, {
            list: supportedSessionCommands,
            isReserved: (name) => Boolean(getCommandDefinition(name)),
            usesContext: (text) =>
                getSlashCommandDefinition(parseSessionCommand(text).name, "workspace")?.sessionAction === "context",
            execute: (text, runtime, sessionId) => executeSessionCommand(text, { runtime, sessionId }),
        });
        connection = connectAcpServer({
            workspace: {
                projects, sessions,
                plans: new WorkspacePlanConnection(projects, sessions),
                workflow: new WorkspaceWorkflowConnection(projects, sessions),
                codeReview: new WorkspaceCodeReviewConnection(projects, sessions),
            },
            transport,
            runtime,
            async listSavedSessions(cwd) {
                const requestedCwd = cwd ? resolve(cwd) : undefined;
                const root = requestedCwd ? savedProjects.primaryRoot(requestedCwd) : undefined;
                const visibleProjects = sessionStore
                    .listSessionProjects()
                    .filter((project) => project.lifecycle === "enabled" && (!root || root === project.currentRoot));
                return (
                    await Promise.all(
                        visibleProjects.map(async (project) => {
                            const { sessions } = await sessionStore.listProjectSessions(project.projectId, {
                                all: true,
                                catalog: false,
                            });
                            const rows = [];
                            for (const session of sessions) {
                                rows.push({
                                    sessionId: session.runwieldSessionId,
                                    cwd: requestedCwd ?? project.currentRoot,
                                    title: session.displayName || (await readSessionName(session.transcriptPath)) || null,
                                    updatedAt: session.headerTimestamp ?? session.lastCatalogedAt,
                                    _meta: { runwield: { kind: "saved", persistedSessionId: session.runwieldSessionId } },
                                });
                            }
                            return rows;
                        }),
                    )
                ).flat();
            },
            agentInfo: { name: "RunWield", version: VERSION },
            terminalAuth: {
                id: "runwield-terminal-login",
                name: "RunWield Login",
                description: "Open a terminal to configure RunWield credentials and choose a default model.",
                type: "terminal",
                args: ["login"],
            },
            commandCatalog: {
                listBuiltins: () => getSlashCommandDefinitions("acp"),
                isReserved: (name) => Boolean(getCommandDefinition(name)),
            },
            commands: createAcpCommandHost(runtime),
            models: {
                isReady: (cwd) => getSelectedDefaultModelAvailability(cwd).available,
                list: listUserModelOptions,
                select: (sessionId, model, provider) => applyUserModelSelection(runtime, sessionId, model, provider),
            },
            review: { startBrowserQuestionServer, requestLocalReviewInteraction },
            describeProjectRefusal(error) {
                if (!(error instanceof ProjectChoiceRequiredError)) return undefined;
                return { reason: "project_choice_required", paths: error.candidates.map((project) => project.root) };
            },
        });
    } catch (error) {
        void closeLocalResources(runtime, sessionStore).catch(() => {});
        throw error;
    }
    // A detached interaction may have no other process handle keeping the host alive.
    const closed = connection.detached.then(async () => {
        const keepAlive = setInterval(() => {}, 2 ** 31 - 1);
        try {
            await runtime.closeAllSessionsAfterDrain(connection.closed);
        } finally {
            clearInterval(keepAlive);
            sessionStore.close();
        }
    });
    let stopping = false;
    function close(error?: Error) {
        if (stopping) return;
        stopping = true;
        connection.close(error);
        // Explicit signals also stop work that continued or replaced its Session after EOF.
        for (const session of runtime.listSessions()) runtime.cancelSession(session.id);
    }
    try {
        const diagnostic = options.diagnostic?.("RunWield ACP stdio server started");
        if (diagnostic) void diagnostic.catch((error) => close(error));
    } catch (error) {
        close(error instanceof Error ? error : new Error(String(error)));
        void closed.catch(() => {});
        throw error;
    }
    return { ...connection, close, closed };
}

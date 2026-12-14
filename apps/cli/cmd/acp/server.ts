import type { AcpTransport } from "@runwield/acp";
import {
    connectAcpServer,
    listSessionPage,
    WorkspaceProjectConnection,
    WorkspaceSessionConnection,
} from "@runwield/acp";
import type { AgentConnection } from "@agentclientprotocol/sdk/unstable";
import { createInteractiveSessionRuntime, type InteractiveSessionRuntime } from "@runwield/session-runtime/services";
import { getCommandDefinition, getSlashCommandDefinition, getSlashCommandDefinitions } from "../registry.ts";
import { ProjectRuntimeEntryRefusedError } from "@runwield/project-runtime/layout";
import { VERSION } from "@runwield/resources/version";
import { startBrowserQuestionServer } from "../../session-interactions/browser-question.ts";
import { openLocalFileSessionStore } from "@runwield/session-runtime/persistence";
import type { LocalFileSessionStore as FileSessionStore } from "@runwield/session-runtime/persistence";
import { requestLocalReviewInteraction } from "../../session-interactions/local-review-interactions.ts";
import { getSelectedDefaultModelAvailability } from "@runwield/pi-ai/model-readiness";
import { applyUserModelSelection, listUserModelOptions } from "@runwield/session-runtime/user-selection";
import { createAcpCommandHost } from "./commands.ts";
import { executeSessionCommand, supportedSessionCommands, parseSessionCommand } from "./workspace-commands.ts";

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
export function startRunWieldAcpServer(transport: AcpTransport, options: LocalAcpServerOptions = {}): AgentConnection {
    const sessionStore = openLocalFileSessionStore();
    let runtime: InteractiveSessionRuntime;
    try {
        runtime = createInteractiveSessionRuntime({ sessionStore, ownerProcessKind: "acp" });
    } catch (error) {
        sessionStore.close();
        throw error;
    }

    let connection: AgentConnection;
    try {
        const projects = new WorkspaceProjectConnection();
        connection = connectAcpServer({
            workspace: {
                projects,
                sessions: new WorkspaceSessionConnection(projects, {
                    list: supportedSessionCommands,
                    isReserved: (name) => Boolean(getCommandDefinition(name)),
                    usesContext: (text) =>
                        getSlashCommandDefinition(parseSessionCommand(text).name, "workspace")?.sessionAction ===
                        "context",
                    execute: (text, runtime, sessionId) => executeSessionCommand(text, { runtime, sessionId }),
                }),
            },
            transport,
            runtime,
            listSessions(cwd, cursor) {
                const project = sessionStore.ensureRuntimeProject({ root: cwd });
                return listSessionPage(sessionStore, project.projectId, cwd, { cursor });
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
                if (!(error instanceof ProjectRuntimeEntryRefusedError)) return undefined;
                return {
                    reason: error.reason,
                    paths: error.paths,
                    ...(error.securityAction ? { securityAction: { ...error.securityAction } } : {}),
                };
            },
        });
    } catch (error) {
        void closeLocalResources(runtime, sessionStore).catch(() => {});
        throw error;
    }
    const closed = connection.closed.finally(() => closeLocalResources(runtime, sessionStore));
    try {
        const diagnostic = options.diagnostic?.("RunWield ACP stdio server started");
        if (diagnostic) void diagnostic.catch((error) => connection.close(error));
    } catch (error) {
        connection.close(error);
        void closed.catch(() => {});
        throw error;
    }
    return { ...connection, closed };
}

import { projects } from "@runwield/projects";
import process from "node:process";
import type { RemoteConnectionViewConfig } from "../cli/cmd/remote/supervisor.ts";
import { readPrivateHeader } from "../cli/cmd/remote/private-header.ts";

export interface RemoteInteractiveConfig {
    view: RemoteConnectionViewConfig;
    connection: import("@runwield/session-runtime/remote").RemoteSessionControlConnection;
    resources: import("../cli/cmd/remote/personal-resources.ts").RemotePersonalResources;
    cwd: string;
    memoryCollection: string;
    review: import("@runwield/browser-review/server/review-host").RemoteReviewHostConfig;
}

/** Admit private bootstrap data before importing the ordinary TUI composition. */
export async function parseRemoteInteractiveConfig(header: string): Promise<RemoteInteractiveConfig> {
    const config: RemoteInteractiveConfig = JSON.parse(header);
    const { parseRemoteConnectionViewConfig } = await import("./remote-connection-view.ts");
    parseRemoteConnectionViewConfig(JSON.stringify(config.view ?? config));
    if (
        typeof config.memoryCollection !== "string" ||
        !config.memoryCollection ||
        config.memoryCollection.includes("\0") ||
        !config.connection ||
        !Number.isInteger(config.connection.port) ||
        config.connection.port < 1 ||
        config.connection.port > 65535 ||
        !/^[a-f0-9]{64}$/.test(config.connection.credential) ||
        typeof config.cwd !== "string" ||
        !config.cwd.startsWith("/") ||
        config.cwd.includes("\0") ||
        config.cwd !== config.view.cwd ||
        !config.resources ||
        typeof config.resources.globalRoot !== "string" ||
        !config.resources.globalRoot.startsWith("/") ||
        config.resources.personalOwner?.kind !== "managed-remote" ||
        typeof config.resources.personalOwner.identity !== "string" ||
        !config.resources.personalOwner.identity ||
        config.resources.personalOwner.identity.includes("\0")
    )
        throw new Error("Invalid remote interactive configuration");
    const { validateRemoteReviewHostConfig } = await import("@runwield/browser-review/server/review-host");
    validateRemoteReviewHostConfig(config.review);
    return config;
}

/** Start the normal remote TUI, then stay alive until its process lifetime ends. */
export async function runRemoteView(): Promise<void> {
    const config = await parseRemoteInteractiveConfig(await readPrivateHeader());
    const { configureRemotePersonalResources, PERSONAL_PLAN_STORE_ROOT_ENV, PERSONAL_PLAN_STORE_OWNER_ENV } =
        await import("@runwield/resources/personal");
    configureRemotePersonalResources(config.resources);
    process.env[PERSONAL_PLAN_STORE_ROOT_ENV] = config.resources.globalRoot;
    process.env[PERSONAL_PLAN_STORE_OWNER_ENV] = config.resources.personalOwner!.identity;
    const { configureRemoteSettingsConnection } = await import("@runwield/pi-ai/settings/remote");
    configureRemoteSettingsConnection(config.connection);
    const { configureRemoteMcpConnection } = await import("@runwield/session-runtime/mcp/host");
    const clearMcp = configureRemoteMcpConnection(config.connection);
    const { configureRemoteMemoryConnection } = await import("@runwield/session-runtime/remote/memory");
    const clearMemory = configureRemoteMemoryConnection({ ...config.connection, collection: config.memoryCollection });
    const { configureRemoteClipboardConnection } = await import("./clipboard.ts");
    const clearClipboard = configureRemoteClipboardConnection(config.connection);
    const { configureRemoteReviewHost } = await import("@runwield/browser-review/server/review-host");
    const clearReviewHost = configureRemoteReviewHost(config.review);
    let clearWorkRecordSearch: (() => void) | undefined;
    let clearGuideRunner: (() => void) | undefined;
    let clearModels: (() => void) | undefined;
    let stopTUI: (() => void) | undefined;
    let lifecycle: import("./chat-session.ts").InteractiveLifecycleHandle | undefined;
    const lifetime = Promise.withResolvers<void>();
    function end() {
        lifetime.resolve();
    }
    const signals = ["SIGTERM", "SIGHUP"] as const;
    try {
        const { configureRemoteWorkRecordSearch } = await import("@runwield/plan-store");
        clearWorkRecordSearch = configureRemoteWorkRecordSearch(config.connection);
        const { configureRemoteModelConnection } = await import("@runwield/pi-ai/models");
        clearModels = await configureRemoteModelConnection(config.connection);
        const { configureGuideRunner } = await import("@runwield/browser-review/routes/api/review-agent-handlers");
        const { runRemoteGuideCommand } = await import("../cli/cmd/remote/guide-runner.ts");
        clearGuideRunner = configureGuideRunner(runRemoteGuideCommand);
        const tuiModule = await import("./tui.ts");
        stopTUI = tuiModule.stopTUI;
        for (const signal of signals) process.on(signal, end);
        process.chdir(config.cwd);
        const { RemoteSessionControl } = await import("@runwield/session-runtime/remote");
        const { createRemoteBrowserPort } = await import("../cli/cmd/remote/browser-bridge.ts");
        const { startInteractiveSession } = await import("./chat-session.ts");
        const browser = createRemoteBrowserPort(config.connection);
        // The supervisor pipes terminal input. Open the TUI before directory consent needs it.
        if (projects.directory.inspect(config.cwd).classified) tuiModule.initTUI(browser);
        const { formatRemoteConnectionDetails } = await import("./remote-connection-view.ts");
        await startInteractiveSession(null, {
            remoteSessionControl: new RemoteSessionControl(config.connection),
            startupNotice: formatRemoteConnectionDetails(config.view),
            browser,
            onLifecycleReady: (handle) => (lifecycle = handle),
        });
        // entry dispatch exits after return. Startup completion is not TUI exit.
        await lifetime.promise;
    } finally {
        for (const signal of signals) process.off(signal, end);
        clearWorkRecordSearch?.();
        try {
            await lifecycle?.dispose();
        } finally {
            try {
                await clearMcp();
                clearClipboard();
                clearGuideRunner?.();
                clearReviewHost();
                clearMemory();
                clearModels?.();
                stopTUI?.();
            } finally {
                const { disposeRemoteBackgroundTaskLogs } = await import("@runwield/session-runtime/background-tasks");
                disposeRemoteBackgroundTaskLogs();
            }
        }
    }
}

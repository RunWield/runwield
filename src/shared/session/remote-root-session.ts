import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import {
    parseRemoteSessionTranscript,
    serializeSessionManagerTranscript,
} from "@runwield/session-runtime/persistence/jsonl";
import type { RemoteSessionConnection } from "@runwield/session-runtime/remote";
import type { RemoteSessionSaveBridge } from "../remote/session-save-bridge.ts";

const remoteSessionBridges = new WeakMap<SessionManager, RemoteSessionSaveBridge>();

export function getRemoteSessionSaveBridge(manager: SessionManager | undefined) {
    return manager ? remoteSessionBridges.get(manager) : undefined;
}

/**
 * Hydrate only from the laptop owner. No Session file or remote transcript directory is created.
 * The caller owns the remote project identity and must discard this manager after any bridge fault.
 */
export async function createRemoteRootSessionManager(
    cwd: string,
    connection: RemoteSessionConnection,
): Promise<SessionManager> {
    const { RemoteSessionSaveBridge } = await import("../remote/session-save-bridge.ts");
    const bridge = new RemoteSessionSaveBridge(connection);
    try {
        const { CURRENT_SESSION_VERSION, SessionManager } = await import("@earendil-works/pi-coding-agent");
        if (CURRENT_SESSION_VERSION !== 3) bridge.fail(new Error("Incompatible Pi remote Session format"));
        const snapshot = bridge.request("hydrate");
        const entries = parseRemoteSessionTranscript(snapshot.contents);
        const manager = SessionManager.inMemory(cwd, undefined, entries);
        if (
            manager.getSessionFile() !== undefined ||
            manager.isPersisted() ||
            JSON.stringify([manager.getHeader(), ...manager.getEntries()]) !== JSON.stringify(entries) ||
            typeof Reflect.get(manager, "_persist") !== "function" ||
            typeof Reflect.get(manager, "_rewriteFile") !== "function"
        )
            bridge.fail(new Error("Incompatible Pi remote Session persistence contract"));
        const guarded = installRemoteSessionPersistence(manager, bridge);
        remoteSessionBridges.set(guarded, bridge);
        return guarded;
    } catch (error) {
        bridge.close();
        throw error;
    }
}

function installRemoteSessionPersistence(
    sessionManager: SessionManager,
    bridge: RemoteSessionSaveBridge,
): SessionManager {
    function rewriteFile() {
        bridge.assertHealthy();
        const contents = serializeSessionManagerTranscript(sessionManager);
        if (contents === null) return bridge.fail(new Error("Remote Session contents unavailable"));
        bridge.request("rewrite", contents);
    }

    function persist(entry: SessionEntry) {
        bridge.assertHealthy();
        bridge.append(entry);
    }

    const sessionId = sessionManager.getSessionId();
    const uncaptured = new Set([
        "newSession",
        "setSessionFile",
        "_setSessionFile",
        "_loadEntries",
        "createBranchedSession",
        "constructor",
        "forkFrom",
    ]);
    return new Proxy(sessionManager, {
        get(target, property, receiver) {
            // Pi disposal needs immutable identity, not access to the failed tree.
            if (property === "getSessionId") return () => sessionId;
            bridge.assertHealthy();
            if (uncaptured.has(String(property))) {
                return () =>
                    bridge.fail(new Error(`Remote Session lifecycle path is not captured: ${String(property)}`));
            }
            const value: SessionManager[keyof SessionManager] | typeof rewriteFile | typeof persist =
                property === "_rewriteFile"
                    ? rewriteFile
                    : property === "_persist"
                      ? persist
                      : Reflect.get(target, property, receiver);
            if (typeof value !== "function") return value;
            // Pi methods come through a reflective boundary with arbitrary arguments and return values.
            // Retained method references must also fail after a swallowed persistence error.
            const guarded = (...args: never[]) => {
                bridge.assertHealthy();
                try {
                    return Reflect.apply(value, receiver, args);
                } catch (error) {
                    return bridge.fail(error instanceof Error ? error : new Error(String(error)));
                }
            };
            return guarded;
        },
        set(target, property, value, receiver) {
            bridge.assertHealthy();
            return Reflect.set(target, property, value, receiver);
        },
        getPrototypeOf() {
            bridge.assertHealthy();
            // Do not expose SessionManager's static file/fork constructors through the remote manager.
            return null;
        },
    });
}

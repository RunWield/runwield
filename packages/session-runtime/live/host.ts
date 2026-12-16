/** Same-account connections to running operations and reads of saved Sessions. */
import { openLiveSessionConnection } from "./connection.ts";
import {
    attachLiveSession,
    commandLiveSession,
    discoverLiveSessions,
    readLiveSessionConnection,
    subscribeLiveSessionAttention,
    waitForLiveSessionSettlement,
} from "./client.ts";
import { listRecentResumableSessions } from "./resume-list.ts";

export { targetKey as liveSessionTargetKey } from "./descriptor.ts";
export type { LiveSessionDiscovery, LiveSessionTarget } from "./descriptor.ts";
export type { LiveSessionConnection } from "./connection.ts";
export type { LiveSessionAttachment } from "./client.ts";
export type {
    LiveSessionCommand,
    LiveSessionCommandResult,
    LiveSessionInteraction,
    LiveSessionOutcome,
    LiveSessionSnapshot,
    LiveSessionUpdate,
} from "./wire.ts";
export { LiveSessionUnavailableError } from "./wire.ts";

export const liveSession = {
    open: openLiveSessionConnection,
    discover: discoverLiveSessions,
    attach: attachLiveSession,
    command: commandLiveSession,
    read: readLiveSessionConnection,
    subscribeAttention: subscribeLiveSessionAttention,
    waitForSettlement: waitForLiveSessionSettlement,
    listResumable: listRecentResumableSessions,
};

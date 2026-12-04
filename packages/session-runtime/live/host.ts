/** Same-account Session control and resumable Session reads for native hosts. */
import {
    openLiveSessionConnection,
    readLiveSessionConnection,
    subscribeLiveSessionAttention,
    waitForSessionActivationSettlement,
} from "./connection.ts";
import { listRecentResumableSessions } from "./resume-list.ts";

export const liveSession = {
    open: openLiveSessionConnection,
    read: readLiveSessionConnection,
    subscribeAttention: subscribeLiveSessionAttention,
    waitForSettlement: waitForSessionActivationSettlement,
    listResumable: listRecentResumableSessions,
};

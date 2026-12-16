import { remotePersonalResourcesActive } from "@runwield/resources/personal";

/** Remote executions save through the laptop channel, never directly to Session files. */
export function requireLocalSessionStorage(): void {
    if (remotePersonalResourcesActive()) {
        throw new Error("Remote managed Sessions must use laptop Session storage");
    }
}

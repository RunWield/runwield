/** Exercise synchronous remote persistence inside the production executable, not a source launcher. */
import { readFileSync } from "node:fs";
import { RemoteSessionSaveBridge } from "@runwield/session-runtime/remote/save";
import type { RemoteSessionConnection } from "@runwield/session-runtime/remote";

interface SaveCheckInput {
    connection: RemoteSessionConnection;
    contents: string;
}

export function checkPackagedRemoteSessionSave(): void {
    // Credentials travel through stdin, never command arguments or qualification output.
    const input: SaveCheckInput = JSON.parse(readFileSync(0, "utf8"));
    const bridge = new RemoteSessionSaveBridge(input.connection);
    try {
        const before = bridge.request("hydrate").contents;
        bridge.request("append", input.contents);
        if (bridge.request("inspect").contents !== before + input.contents) {
            throw new Error("Packaged Session save did not retain the exact append");
        }
    } finally {
        bridge.close();
    }
}

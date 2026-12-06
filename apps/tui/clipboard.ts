import { systemClipboard, type ClipboardImage, type ClipboardReader } from "../../src/shared/clipboard.ts";
import {
    createRemoteClipboardReader,
    type RemoteClipboardConnection,
} from "../../src/shared/remote/clipboard-bridge.ts";

let selectedClipboard: ClipboardReader = systemClipboard;
let remoteConfigured = false;

/** Select before TUI startup. Cleanup leaves the closed remote reader selected, fail-closed. */
export function configureRemoteClipboardConnection(connection: RemoteClipboardConnection): () => void {
    if (remoteConfigured) throw new Error("Remote clipboard connection is already configured");
    const reader = createRemoteClipboardReader(connection);
    selectedClipboard = reader;
    remoteConfigured = true;
    return () => reader.close();
}

export function hasClipboardImage(): Promise<boolean> {
    return selectedClipboard.hasClipboardImage();
}

export function readClipboardImage(): Promise<ClipboardImage | null> {
    return selectedClipboard.readClipboardImage();
}

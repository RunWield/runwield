import process from "node:process";
import { readStreamInto } from "../../../../src/shared/socket-listener.ts";

const MAX_VIEW_HEADER_BYTES = 16 * 1024;

export async function readPrivateHeader(): Promise<string> {
    const byte = new Uint8Array(1);
    const parts: number[] = [];
    while (parts.length < MAX_VIEW_HEADER_BYTES) {
        const count = await readStreamInto(process.stdin, byte);
        if (count === null) throw new Error("Remote view configuration is missing or incomplete");
        if (byte[0] === 10) return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(parts));
        parts.push(byte[0]);
    }
    throw new Error("Remote view configuration is too large");
}

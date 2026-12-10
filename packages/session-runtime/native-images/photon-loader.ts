/** Photon is a CommonJS/WASM boundary, kept out of Deno's ESM compile graph. */
import { createRequire } from "node:module";
import type { PhotonImage } from "@silvia-odwyer/photon-node";

interface PhotonModule {
    PhotonImage: typeof PhotonImage;
}

// The Bun compiler substitutes this boundary with the same real npm module as
// an ESM import, allowing its bundler to embed Photon and its WASM together.
export function loadPhoton(): PhotonModule {
    return createRequire(import.meta.url)("@silvia-odwyer/photon-node") as PhotonModule;
}

import { extname } from "node:path";

const MIME_TO_EXT = new Map([
    ["image/png", ".png"],
    ["image/jpeg", ".jpg"],
    ["image/jpg", ".jpg"],
    ["image/gif", ".gif"],
    ["image/webp", ".webp"],
]);

const EXT_TO_MIME = new Map([
    [".png", "image/png"],
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".gif", "image/gif"],
    [".webp", "image/webp"],
]);

/** Return the preferred filename extension for a supported image. */
export function extensionForMimeType(mimeType: string): string {
    const ext = MIME_TO_EXT.get(String(mimeType || "").toLowerCase());
    if (!ext) throw new Error(`Unsupported image MIME type: ${mimeType}`);
    return ext;
}

/** Resolve the MIME type from a supported image filename. */
export function mimeTypeForImagePath(filePath: string): string {
    const mimeType = EXT_TO_MIME.get(extname(filePath).toLowerCase());
    if (!mimeType) throw new Error(`Unsupported image file type: ${filePath}`);
    return mimeType;
}

/** Enumerate extensions used to locate a saved image attachment. */
export function supportedImageExtensions() {
    return EXT_TO_MIME.keys();
}

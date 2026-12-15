import type { JsonValue } from "@runwield/parsing/jsonc";

export function normalizeServerUrl(value: string): string {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error("Expected an HTTP or HTTPS Plan Server URL without credentials, query or fragment.");
    }
    return url.href.replace(/\/+$/, "");
}

export function normalizePlanServerUrl(value: JsonValue | undefined): string {
    if (typeof value !== "string") throw new Error("Expected a Plan Server URL.");
    return normalizeServerUrl(value);
}
